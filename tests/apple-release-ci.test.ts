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

  for (const os of ["macos", "ios"]) {
    it(`routes ${os} through four pools only on pre-acquisition failures`, () => {
      let previous = `build-${os}`;
      const primary = job(release, previous);
      const publish = job(release, `publish-${os}`);
      assert.ok(
        primary.includes(
          "macos_runner == 'auto' && 'macos-15' || needs.prepare.outputs.macos_runner",
        ),
      );
      assert.ok(publish.includes(`needs.${previous}.result == 'success'`));
      for (const [index, pool] of ["macos-26-intel", "macos-15-intel", "macos-26"].entries()) {
        const id = `build-${os}-fallback-${index + 1}`;
        const fallback = job(release, id).replace(/\s+/g, " ");
        const prev = `needs.${previous}`;
        assert.ok(fallback.includes(`needs: [prepare, gates, ${previous}]`));
        assert.ok(fallback.includes("always() && !cancelled()"));
        assert.ok(fallback.includes("needs.gates.result == 'success'"));
        assert.ok(
          fallback.includes(
            `needs.prepare.outputs.macos_runner == 'auto' && ${prev}.outputs.acquired != 'true' && ` +
              `(${prev}.result == 'cancelled' || ${prev}.result == 'failure')`,
          ),
        );
        assert.ok(fallback.includes(`target_os: ${os} runner: ${pool} `));
        assert.ok(fallback.includes(`artifact_name: powlshaw-v3-${os}-fb${index + 1}`));
        assert.ok(publish.includes(`needs.${id}.result == 'success'`));
        previous = id;
      }
    });

    it(`marks acquisition and caches ${os} cross-compiled dependencies`, () => {
      const build = job(apple, `build-${os}`);
      assert.ok(apple.includes(`jobs.build-${os}.outputs.acquired`));
      assert.match(build, /steps:\s+- id: mark\s+run: echo "acquired=true"/);
      for (const setting of [
        "timeout-minutes: 75",
        'CARGO_INCREMENTAL: "0"',
        'CARGO_TERM_COLOR: "always"',
        "Swatinem/rust-cache@v2",
        'workspaces: "apps/client/src-tauri -> target"',
        "cache-on-failure: true",
        `prefix-key: client-v3-${os}-` + "${{ runner.arch }}",
        "shared-key: ${{ hashFiles('apps/client/src-tauri/Cargo.lock') }}",
        "node scripts/verify-v3-zero-demo.mjs apps/client/dist",
      ]) {
        assert.ok(build.includes(setting), setting);
      }
    });
  }

  it("checks each macOS executable and version before zipping", () => {
    const mac = job(apple, "build-macos");
    assert.match(mac, /rustup target list --installed/);
    assert.match(mac, /aarch64-apple-darwin; lipo_arch=arm64/);
    assert.match(mac, /x86_64-apple-darwin; lipo_arch=x86_64/);
    const loop = mac.split("for arch in arm64 x64; do")[1]?.split("ditto -c")[0] ?? "";
    assert.ok(loop.length > 0, "Missing macOS arch build loop");
    assert.match(loop, /CFBundleShortVersionString[\s\S]*"\$version" != "\$VERSION"/);
    assert.ok(loop.includes("Contents/MacOS/$executable"));
    assert.ok(loop.includes('xcrun lipo "$bin" -verify_arch "$lipo_arch"'));
    assert.ok(loop.includes('node scripts/verify-v3-zero-demo.mjs "$bin"'));
  });

  it("initializes a clean iOS project and verifies the extracted app", () => {
    const ios = job(apple, "build-ios");
    assert.match(ios, /XCODE_XCCONFIG_FILE/);
    assert.match(ios, /trap .*pnpm-workspace.yaml' EXIT/);
    assert.match(ios, /rm -rf apps\/client\/src-tauri\/gen\/apple[\s\S]+tauri ios init --ci/);
    assert.ok(ios.includes('python3 - "$unpack" "$VERSION"'));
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
