import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "vitest";
import {
  expectedReleaseAssets,
  mergeChecksums,
  PLATFORM_FILES,
} from "../scripts/publish-client-release-assets.mjs";

function workflow(name: string) {
  return readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8").replace(
    /\r\n/g,
    "\n",
  );
}

function job(yaml: string, id: string) {
  const block = yaml.split(`\n  ${id}:\n`)[1]?.split(/\n  [\w-]+:\n/, 1)[0];
  assert.ok(block, `Missing job ${id}`);
  return block;
}

type Need = { result: string; outputs?: Record<string, string> };

// Evaluate only the primary selectors and folded AND / grouped OR guards used here.
function eligible(block: string, needs: Record<string, Need>) {
  function requireNeed(id: string | undefined) {
    assert.ok(id, "Missing dependency ID");
    const dependency = needs[id];
    assert.ok(dependency, `Missing dependency: ${id}`);
    return dependency;
  }

  function compare(term: string) {
    const match = /^needs\.([\w-]+)\.(result|outputs\.(\w+)) (==|!=) '([\w-]+)'$/.exec(term);
    assert.ok(match, `Unexpected condition: ${term}`);
    const [, id, , output, op, expected] = match;
    const dependency = requireNeed(id);
    const value = output ? (dependency.outputs?.[output] ?? "") : dependency.result;
    return op === "==" ? value === expected : value !== expected;
  }

  // Primary jobs have an inline platform selector and implicit success() on their needs.
  const inline = block.match(/^    if: (needs\..+)$/m)?.[1];
  if (inline) {
    return (
      dependencies(block).every((id) => requireNeed(id).result === "success") &&
      inline.split(/\s+\|\|\s+/).some(compare)
    );
  }

  const expression = block.match(/^    if: >-\n((?:      .+\n)+)/m)?.[1];
  assert.ok(expression, "Missing job condition");
  const clauses = expression.trim().split(/\s+&&\s+/);
  assert.equal(clauses.shift(), "always()");
  return clauses.every((clause) => {
    if (!clause.startsWith("(")) return compare(clause);
    assert.ok(clause.endsWith(")"));
    return clause
      .slice(1, -1)
      .trim()
      .split(/\s+\|\|\s+/)
      .some(compare);
  });
}

function dependencies(block: string) {
  const list = block.match(/^    needs:\s*\[([^\]]+)\]/m)?.[1];
  assert.ok(list, "Missing direct dependencies");
  return list
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

function checkGates(block: string, needs: Record<string, Need>) {
  assert.ok(eligible(block, needs));
  for (const gate of ["prepare", "gates"]) {
    const dependency = needs[gate];
    assert.ok(dependency, `Missing gate: ${gate}`);
    const failed = { ...dependency, result: "failure" };
    assert.ok(!eligible(block, { ...needs, [gate]: failed }), gate);
  }
}

function buildStep(os: string) {
  const step = job(apple, "build").split(`      - id: build-${os}\n`)[1]?.split("\n      - ")[0];
  assert.ok(step, `Missing ${os} build`);
  assert.ok(step.includes(`if: inputs.target_os == '${os}'`), `Missing ${os} build condition`);
  return step;
}

const release = workflow("client-v3-release");
const apple = workflow("_client-v3-apple-build");

describe("Apple release workflows", () => {
  it("checks the selected source and keeps the dispatch publisher for tag backfills", () => {
    const prepare = job(release, "prepare");
    for (const file of [
      "package.json",
      "Cargo.toml",
      "Cargo.lock",
      "tauri.conf.json",
      "gen/android/app/build.gradle.kts",
      "src/ports/client-port.ts",
      "mobile-releases",
    ]) {
      assert.ok(prepare.includes(file), file);
    }
    assert.ok(prepare.includes("CURRENT_APP_VERSION"));
    assert.ok(prepare.includes("versionCode"));
    const gates = job(release, "gates");
    assert.ok(gates.includes("ref: ${{ needs.prepare.outputs.source_sha }}"));
    assert.ok(gates.includes("cargo test --locked --workspace"));
    assert.equal(release.match(/- [*&]backfill-publisher/g)?.length, 5);
    assert.ok(
      release.includes(
        'git restore --source="$GITHUB_SHA" --worktree -- scripts/publish-client-release-assets.mjs',
      ),
    );
  });

  it("preserves manual platform, runner and publish choices through prepare", () => {
    const manifest = new URL("../apps/client/package.json", import.meta.url);
    const { version } = JSON.parse(readFileSync(manifest, "utf8"));
    const versionInput = release.match(/^      version:\n((?:        .+\n)+)/m)?.[1];
    assert.ok(versionInput, "Missing version input");
    assert.equal(versionInput.match(/^        default: "([^"]+)"$/m)?.[1], version);

    const prepare = job(release, "prepare");
    for (const binding of [
      "INPUT_PLATFORM: ${{ github.event.inputs.platform }}",
      "INPUT_MACOS_RUNNER: ${{ github.event.inputs.macos_runner }}",
      "INPUT_PUBLISH_RELEASE: ${{ github.event.inputs.publish_release }}",
      'PLATFORM="${INPUT_PLATFORM:-all}"',
      'MACOS_RUNNER="${INPUT_MACOS_RUNNER:-auto}"',
      'SHOULD_RELEASE="${INPUT_PUBLISH_RELEASE:-true}"',
      'echo "platform=${PLATFORM}" >> "$GITHUB_OUTPUT"',
      'echo "macos_runner=${MACOS_RUNNER}" >> "$GITHUB_OUTPUT"',
      'echo "should_release=${SHOULD_RELEASE}" >> "$GITHUB_OUTPUT"',
    ]) {
      assert.ok(prepare.includes(binding), binding);
    }
    assert.match(
      prepare,
      /if \[\[ "\$GITHUB_EVENT_NAME" == "push" \]\]; then\s+PLATFORM="all"\s+MACOS_RUNNER="auto"/,
    );
  });

  const pools = ["macos-26-intel", "macos-26", "macos-15", "macos-15-intel"];
  for (const os of ["macos", "ios"]) {
    const primary = `build-${os}`;
    const attempts = [primary, ...[1, 2, 3].map((n) => `${primary}-fallback-${n}`)];
    const ready = {
      prepare: {
        result: "success",
        outputs: { platform: "all", macos_runner: "auto", should_release: "true" },
      },
      gates: { result: "success" },
    };

    it(`routes ${os} through four pools with all prior attempts as direct dependencies`, () => {
      for (const [index, id] of attempts.entries()) {
        const call = job(release, id);
        const prior = attempts.slice(0, index);
        const deps = ["prepare", "gates", ...prior];
        assert.deepEqual(dependencies(call), deps);
        assert.ok(call.includes("uses: ./.github/workflows/_client-v3-apple-build.yml"));
        assert.ok(call.includes(`target_os: ${os}\n`));
        assert.ok(call.includes("source_sha: ${{ needs.prepare.outputs.source_sha }}"));
        const suffix = index ? `-fb${index}` : "";
        assert.ok(call.includes(`artifact_name: powlshaw-v3-${os}${suffix}\n`));
        if (!index) continue;
        const pool = pools[index];
        assert.ok(pool, `Missing runner pool for ${id}`);
        assert.ok(call.includes(`runner: ${pool}\n`));
        for (const previous of prior) {
          assert.ok(call.includes(`needs.${previous}.outputs.acquired != 'true'`));
          assert.ok(call.includes(`needs.${previous}.result != 'success'`));
        }
      }
    });

    function dispatch(overrides: Record<string, string>): Record<string, Need> {
      const outputs = { ...ready.prepare.outputs, ...overrides };
      return { ...ready, prepare: { ...ready.prepare, outputs } };
    }

    it(`isolates ${os} builds, fallbacks and publishing by dispatch platform`, () => {
      const publish = job(release, `publish-${os}`);
      for (const platform of ["all", "apple", "android", "windows", "linux", "macos", "ios"]) {
        const selected = ["all", "apple", os].includes(platform);
        const needs = dispatch({ platform });
        assert.equal(eligible(job(release, primary), needs), selected, platform);
        needs[primary] = { result: selected ? "cancelled" : "skipped" };
        for (const id of attempts.slice(1)) {
          assert.equal(eligible(job(release, id), needs), selected, `${platform}: ${id}`);
          needs[id] = { result: "skipped" };
        }
        assert.ok(!eligible(publish, needs));
        // Require the publisher to check the platform even with a successful dependency.
        for (const id of attempts) {
          const success = { ...needs, [id]: { result: "success" } };
          assert.equal(eligible(publish, success), selected, `${platform}: ${id}`);
        }
      }
    });

    it(`honors every explicit ${os} runner without falling back after a queue timeout`, () => {
      const call = job(release, primary);
      assert.ok(
        call.includes(
          "runner: ${{ needs.prepare.outputs.macos_runner == 'auto' && 'macos-26-intel' || " +
            "needs.prepare.outputs.macos_runner }}",
        ),
      );
      for (const runner of [...pools, "macos-latest"]) {
        const needs = dispatch({ platform: os, macos_runner: runner });
        assert.ok(eligible(call, needs));
        needs[primary] = { result: "cancelled" };
        for (const id of attempts.slice(1)) {
          assert.ok(!eligible(job(release, id), needs), `${runner}: ${id}`);
          needs[id] = { result: "skipped" };
        }
        needs[primary] = { result: "success" };
        assert.ok(eligible(job(release, `publish-${os}`), needs));
      }
    });

    it(`retries ${os} only when no earlier attempt started or succeeded`, () => {
      const needs: Record<string, Need> = { ...ready, [primary]: { result: "cancelled" } };
      for (const [index, id] of attempts.slice(1).entries()) {
        const fallback = job(release, id);
        checkGates(fallback, needs);
        for (const previous of attempts.slice(0, index + 1)) {
          for (const result of ["cancelled", "failure", "skipped", "success"]) {
            for (const acquired of ["", "false", "true"]) {
              const build = { result, outputs: { acquired } };
              assert.equal(
                eligible(fallback, { ...needs, [previous]: build }),
                result !== "success" && acquired !== "true",
                `${id} after ${previous}: ${result}, acquired=${acquired}`,
              );
            }
          }
        }
        needs[id] = { result: "skipped" };
      }
    });

    it(`publishes ${os} after any successful attempt only when release and gates allow it`, () => {
      const publish = job(release, `publish-${os}`);
      assert.deepEqual(dependencies(publish), ["prepare", "gates", ...attempts]);
      const needs: Record<string, Need> = { ...ready };
      for (const id of attempts) needs[id] = { result: "skipped" };
      needs[primary] = { result: "cancelled" };
      assert.ok(!eligible(publish, needs));
      for (const id of attempts) {
        const success = { ...needs, [id]: { result: "success" } };
        checkGates(publish, success);
        for (const should_release of ["false", ""]) {
          const { prepare } = dispatch({ should_release });
          assert.ok(prepare, "Missing prepare dependency");
          assert.ok(!eligible(publish, { ...success, prepare }));
        }
      }
      assert.ok(publish.includes(`pattern: powlshaw-v3-${os}*`));
      assert.ok(publish.includes("merge-multiple: true"));
    });
  }

  it("uses a single marked job with normalized acquisition and disk reporting", () => {
    const build = job(apple, "build");
    const jobs = apple.split("\njobs:\n")[1];
    assert.ok(jobs, "Missing Apple workflow jobs");
    assert.deepEqual(jobs.match(/^  [\w-]+:$/gm), ["  build:"]);
    assert.ok(apple.includes("jobs.build.outputs.acquired == 'true' && 'true' || 'false'"));
    assert.ok(build.includes("steps.mark.outputs.acquired == 'true' && 'true' || 'false'"));
    assert.match(build, /steps:\s+- id: mark\s+run: echo "acquired=true"/);
    for (const setting of [
      "runs-on: ${{ inputs.runner }}",
      "timeout-minutes: 110",
      'CARGO_INCREMENTAL: "0"',
      'CARGO_TERM_COLOR: "always"',
      "apps/client/src-tauri/target/debug",
    ]) {
      assert.ok(build.includes(setting), setting);
    }
    assert.match(build, /df -h[\s\S]+if: always\(\)\s+run: df -h/);
  });

  it("installs and checks both Rust targets on either host architecture", () => {
    const build = job(apple, "build");
    assert.ok(
      build
        .replace(/\s+/g, " ")
        .includes(
          "RUST_TARGETS: >- ${{ inputs.target_os == 'macos' && " +
            "'aarch64-apple-darwin,x86_64-apple-darwin' || " +
            "'aarch64-apple-ios,aarch64-apple-ios-sim' }}",
        ),
    );
    const steps = build.split("\n      - ");
    const installs = steps.filter((step) => step.includes("uses: dtolnay/rust-toolchain@stable"));
    assert.equal(installs.length, 2);
    for (const step of installs) assert.ok(step.includes("targets: ${{ env.RUST_TARGETS }}"));

    const verify = steps.find((step) => step.includes("rustup target list --installed"));
    assert.ok(verify);
    assert.doesNotMatch(verify, /^ +if:/m);
    assert.ok(verify.includes('IFS=, read -r -a targets <<< "$RUST_TARGETS"'));
    assert.ok(verify.includes('for target in "${targets[@]}"; do'));
    assert.match(verify, /grep -Fxq "\$target" <<< "\$installed" \|\| .*exit 1/);
  });

  it("isolates Rust caches by target OS, runner pool and host architecture", () => {
    const build = job(apple, "build");
    const cache = build.split("\n      - ").find((step) => step.includes("Swatinem/rust-cache@v2"));
    assert.ok(cache);
    assert.ok(
      cache.includes(
        "prefix-key: client-v3-${{ inputs.target_os }}-${{ inputs.runner }}-${{ runner.arch }}",
      ),
    );
    assert.ok(cache.includes("shared-key: ${{ hashFiles('apps/client/src-tauri/Cargo.lock') }}"));
    assert.ok(cache.includes('workspaces: "apps/client/src-tauri -> target"'));
    assert.ok(cache.includes("cache-on-failure: true"));
  });

  it("retries Rust and frozen dependency installation once", () => {
    const build = job(apple, "build");
    assert.match(
      build,
      /- id: rust\s+uses: dtolnay\/rust-toolchain@stable\s+continue-on-error: true/,
    );
    assert.match(
      build,
      /if: steps\.rust\.outcome == 'failure'\s+uses: dtolnay\/rust-toolchain@stable/,
    );
    assert.match(build, /if ! (pnpm install --frozen-lockfile); then[\s\S]*?\n +\1\s+fi/);
  });

  it("checks each macOS executable and version before zipping", () => {
    const mac = buildStep("macos");
    assert.ok(mac.includes("node scripts/verify-v3-zero-demo.mjs apps/client/dist"));
    assert.match(mac, /if ! (pnpm .* tauri build .* --bundles app); then[\s\S]*?\n +\1\s+fi/);
    assert.match(mac, /aarch64-apple-darwin; lipo_arch=arm64/);
    assert.match(mac, /x86_64-apple-darwin; lipo_arch=x86_64/);
    const loop = mac.split("for arch in arm64 x64; do")[1]?.split("ditto -c")[0] ?? "";
    assert.ok(loop.length > 0, "Missing macOS arch build loop");
    assert.match(loop, /CFBundleShortVersionString[\s\S]*"\$version" != "\$VERSION"/);
    assert.ok(loop.includes("Contents/MacOS/$executable"));
    assert.ok(loop.includes('xcrun lipo "$bin" -verify_arch "$lipo_arch"'));
    assert.ok(loop.includes('node scripts/verify-v3-zero-demo.mjs "$bin"'));
  });

  it("frees the packaged app between architectures and preserves release dependencies", () => {
    const mac = buildStep("macos");
    const loop = mac.split("for arch in arm64 x64; do")[1]?.split("\n          done")[0];
    assert.ok(loop);
    assert.match(loop, /ditto -c .*"\$archive"\s+test -s "\$archive"/);
    assert.match(loop, /test -s "\$archive"[\s\S]*rm -rf -- "\$\{apps\[0\]\}"\s+df -h/);
    assert.ok(loop.includes('du -sh "apps/client/src-tauri/target/$target"'));
    assert.doesNotMatch(loop, /rm .*\/(?:deps|release|target)\b/);
  });

  it("initializes a clean iOS project and verifies the extracted app", () => {
    const ios = buildStep("ios");
    assert.ok(apple.includes('pnpm_config_enable_global_virtual_store: "false"'));
    assert.ok(apple.includes('pnpm_config_verify_deps_before_run: "false"'));
    assert.ok(ios.includes("node scripts/verify-v3-zero-demo.mjs apps/client/dist"));
    assert.match(ios, /for attempt in 1 2; do[\s\S]+tauri ios init --ci/);
    assert.match(ios, /run_logged .* xcodebuild -version/);
    assert.match(ios, /run_logged .* tauri ios build --ci --no-sign --target aarch64/);
    assert.match(ios, /pipefail[\s\S]+tee "\$log"[\s\S]+tail -n \d+ "\$log"[\s\S]+exit/);
    assert.match(ios, /XCODE_XCCONFIG_FILE/);
    assert.match(ios, /trap .*pnpm-workspace.yaml' EXIT/);
    assert.match(ios, /rm -rf apps\/client\/src-tauri\/gen\/apple[\s\S]+tauri ios init --ci/);
    assert.ok(ios.includes("xcrun --sdk iphoneos --show-sdk-path"));
    assert.ok(ios.includes('python3 - "$unpack" "$VERSION" "$ipa"'));
    assert.ok(ios.includes('Path("apps/client/src-tauri/gen/apple/build")'));
    assert.ok(ios.includes('build.rglob("*.ipa")'));
    assert.ok(ios.includes("if len(ipas) != 1:"));
    assert.ok(ios.includes("if not ipas[0].stat().st_size:"));
    assert.ok(ios.includes("shutil.copyfile(ipas[0], sys.argv[3])"));
    assert.ok(ios.includes('["unzip", "-q", sys.argv[3], "-d", sys.argv[1]]'));
    assert.ok(ios.includes('info.get("CFBundleShortVersionString") != sys.argv[2]'));
    assert.ok(ios.includes('"com.powlshaw.app" not in schemes'));
    assert.ok(ios.includes('"xcrun", "lipo", str(binary), "-verify_arch", "arm64"'));
    assert.ok(ios.includes('node scripts/verify-v3-zero-demo.mjs "$unpack"/Payload/*.app'));
  });
});

describe("Release checksums", () => {
  const prefix = "PowlShaw-v3.3.0-";
  const mac = prefix + "macos-arm64.zip";
  const ios = prefix + "ios-unsigned.ipa";
  const linux = prefix + "linux-amd64.deb";
  const sums = "SHA256SUMS.txt";
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  const c = "c".repeat(64);
  const uploaded = (name: string, digest?: string) => ({
    name,
    state: "uploaded",
    size: 1,
    digest,
  });
  const local = new Map([[mac, { sha256: a }]]);
  const unexpected = () => assert.fail("Unexpected installer download");

  it("requires all eight installers and the checksum manifest for five platforms", () => {
    const platforms = {
      android: ["android-arm64-release.apk", "android-release.apk", "android-release.aab"],
      windows: ["windows-x64-setup.exe"],
      linux: ["linux-amd64.deb"],
      macos: ["macos-arm64.zip", "macos-x64.zip"],
      ios: ["ios-unsigned.ipa"],
    };
    assert.deepEqual(PLATFORM_FILES, platforms);
    assert.deepEqual(expectedReleaseAssets("3.3.0"), [
      ...Object.values(platforms)
        .flat()
        .map((suffix) => prefix + suffix),
      sums,
    ]);
  });

  it("keeps digestless platforms, replaces old rows and converges in any order", () => {
    const assets = [uploaded(mac), uploaded(linux), uploaded(ios, "sha256:" + c), uploaded(sums)];
    const previous = `${b.toUpperCase()}  ${linux}\r\n${b}  ${mac}\n${a}  ${ios}\n`;
    const merged = mergeChecksums(assets, local, previous, unexpected);
    assert.equal(merged, `${c}  ${ios}\n${b}  ${linux}\n${a}  ${mac}\n`);
    assert.equal(mergeChecksums(assets.reverse(), local, merged, unexpected), merged);
  });

  it("recovers a missing sibling checksum and ignores incomplete uploads", () => {
    const assets = [uploaded(mac), uploaded(ios, "sha256:bad"), { ...uploaded(linux), size: 0 }];
    const text = mergeChecksums(assets, local, "", (name: string) => {
      assert.equal(name, ios);
      return b;
    });
    assert.equal(text, `${b}  ${ios}\n${a}  ${mac}\n`);
  });

  it("rehashes digestless replacements even with same-second timestamps", () => {
    const updatedAt = "2026-01-01T00:00:00Z";
    const assets = [
      uploaded(mac),
      { ...uploaded(ios), updatedAt },
      { ...uploaded(sums), updatedAt },
    ];
    const merged = mergeChecksums(assets, local, `${b}  ${ios}\n`, () => c);
    assert.equal(merged, `${c}  ${ios}\n${a}  ${mac}\n`);
  });

  it("refuses a truncated backfill or conflicting local digest", () => {
    assert.throws(
      () => mergeChecksums([uploaded(mac)], local, `${b}  ${ios}\n`, unexpected),
      /Waiting/,
    );
    const conflict = [uploaded(mac, "sha256:" + b)];
    assert.throws(() => mergeChecksums(conflict, local, "", unexpected), /digest differs/);
  });
});

describe("Publish-from-run workflow", () => {
  const publishFromRun = workflow("client-v3-publish-from-run");

  it("validates source run, guards tag drift strictly to CI/tests, and reuses the release publisher", () => {
    const publish = job(publishFromRun, "publish");
    for (const check of [
      "workflow_dispatch:",
      "contents: write",
      "actions: read",
      '[[ ! "$SOURCE_RUN_ID" =~ ^[0-9]+$ ]]',
      '[[ "$RUN_PATH" != ".github/workflows/client-v3-release.yml" ]]',
      'if [[ "$ALLOW_CI_ONLY_DRIFT" != "true" ]]',
      'for pair in "${LS_REMOTE}...${RUN_SHA}" "${RUN_SHA}...${LS_REMOTE}"; do',
      'test("^(\\\\.github/workflows/|tests/)") | not',
      'if [[ "$FILE_COUNT" -ge 300 ]]',
      "(.expired == false)",
      "^powlshaw-v3-macos(-fb[1-3])?$",
      "^powlshaw-v3-ios(-fb[1-3])?$",
      "gh run download",
      "node scripts/publish-client-release-assets.mjs",
      '--sha "$TARGET_SHA"',
    ]) {
      assert.ok(publishFromRun.includes(check), `Missing guard: ${check}`);
    }
    assert.ok(publish.includes("timeout-minutes: 15"));
    assert.doesNotMatch(publishFromRun, /tauri (?:ios )?build|cargo build/);
  });
});
