#!/usr/bin/env node
/**
 * Publish one or more platform build artifacts to a GitHub Release (`app-v<version>`),
 * safely merging `SHA256SUMS.txt` and release notes across concurrent per-platform jobs,
 * and promoting the release to `Latest` only once all five platforms (9 assets) exist.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

const PLATFORM_FILES = {
  android: ["android-arm64-release.apk", "android-release.apk", "android-release.aab"],
  windows: ["windows-x64-setup.exe"],
  linux: ["linux-amd64.deb"],
  macos: ["macos-arm64.zip", "macos-x64.zip"],
  ios: ["ios-unsigned.ipa"],
};

const INSTALL_NOTE_SPECS = [
  [
    "android-arm64-release.apk",
    "Android ARM64",
    "现代手机优先选择此正式签名包，支持 16 KiB 页对齐和覆盖升级。",
  ],
  [
    "android-release.apk",
    "Android 通用包",
    "架构不确定时选择此正式签名包，支持 16 KiB 页对齐和覆盖升级。",
  ],
  ["android-release.aab", "Android 应用商店", "仅供商店分发。"],
  ["windows-x64-setup.exe", "Windows x64", "运行 NSIS 安装程序。"],
  ["linux-amd64.deb", "Linux amd64", "使用系统软件包管理器安装。"],
  ["macos-arm64.zip", "macOS Apple Silicon", "解压后将应用移入「应用程序」。"],
  ["macos-x64.zip", "macOS Intel", "解压后将应用移入「应用程序」。"],
  [
    "ios-unsigned.ipa",
    "iOS / iPadOS",
    "未签名 IPA，需使用 AltStore、SideStore 或 Sideloadly 签名侧载。",
  ],
];

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function sha256File(filePath) {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

function parseSemver(tag) {
  const match = /^(?:app-)?v?(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  if (!match) throw new Error(`Cannot compare release version tag safely: ${tag}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isGreaterSemver(candidate, current) {
  for (let i = 0; i < 3; i++) {
    if (candidate[i] !== current[i]) return candidate[i] > current[i];
  }
  return false;
}

function runGh(args, { repo, allowFailure = false } = {}) {
  const fullArgs = repo ? [...args, "--repo", repo] : args;
  try {
    return {
      ok: true,
      stdout: execFileSync("gh", fullArgs, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
      stderr: "",
    };
  } catch (error) {
    const stdout = String(error?.stdout ?? "");
    const stderr = String(error?.stderr ?? error?.message ?? "");
    if (!allowFailure) {
      throw new Error(`gh ${fullArgs.join(" ")} failed:\n${stderr || stdout}`);
    }
    return { ok: false, stdout, stderr };
  }
}

function readReleaseView(tag, repo) {
  const res = runGh(["release", "view", tag, "--json", "assets,isDraft,isPrerelease,tagName"], {
    repo,
    allowFailure: true,
  });
  if (!res.ok) return null;
  return JSON.parse(res.stdout);
}

function parseChecksums(text) {
  const map = new Map();
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})  (.+)$/i.exec(line.trim());
    if (match) map.set(match[2], match[1].toLowerCase());
  }
  return map;
}

function buildInstallNotes(version, filenames) {
  const lines = [];
  for (const [suffix, platform, instructions] of INSTALL_NOTE_SPECS) {
    const filename = `PowlShaw-v${version}-${suffix}`;
    if (filenames.has(filename)) {
      lines.push(`- **${platform}** \`${filename}\` ${instructions}`);
    }
  }
  return lines.join("\n");
}

function buildReleaseNotes({ version, tag, repo, checksumsText, presentFiles }) {
  const releaseConfigPath = join(
    REPO_ROOT,
    "apps",
    "web",
    "src",
    "config",
    "mobile-releases",
    `${version}.json`,
  );
  const config = JSON.parse(readFileSync(releaseConfigPath, "utf8"));
  const highlights = (config.highlights ?? []).map((line) => `- ${line}`).join("\n");
  const installNotes = buildInstallNotes(version, presentFiles);
  return [
    `## 破晓 PowlShaw 全平台阅读器 v${version}（Tauri v2）`,
    "",
    "- **线上站点**：`https://powlshaw.com`",
    "- **应用包名**：`com.powlshaw.app`",
    installNotes,
    "",
    `### 核心更新亮点（v${version}）`,
    highlights,
    "",
    `[完整更新日志](https://github.com/${repo}/blob/${tag}/CHANGELOG.md)`,
    "",
    "### 文件校验（SHA-256）",
    "```",
    checksumsText.trimEnd(),
    "```",
    "",
  ].join("\n");
}

function resolvePlatforms(platformArg) {
  const tokens = platformArg
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const out = new Set();
  for (const token of tokens) {
    if (token === "all") {
      for (const p of Object.keys(PLATFORM_FILES)) out.add(p);
    } else if (token === "apple") {
      out.add("macos");
      out.add("ios");
    } else if (Object.hasOwn(PLATFORM_FILES, token)) {
      out.add(token);
    } else {
      throw new Error(`Unsupported platform selector: ${token}`);
    }
  }
  if (out.size === 0) throw new Error("At least one platform must be specified");
  return [...out];
}

function findArtifactFile(artifactsDir, platform, filename) {
  const candidates = [
    join(artifactsDir, `powlshaw-v3-${platform}`, filename),
    join(artifactsDir, platform, filename),
    join(artifactsDir, filename),
  ];
  return candidates.find((p) => existsSync(p) && statSync(p).isFile() && statSync(p).size > 0);
}

function assetSnapshotKey(release) {
  return (release.assets ?? [])
    .filter(
      (a) => a.name !== "SHA256SUMS.txt" && a.size > 0 && a.state?.toLowerCase() === "uploaded",
    )
    .map((a) => `${a.name}:${a.size}:${a.digest ?? ""}`)
    .sort()
    .join("|");
}

async function main() {
  const { values } = parseArgs({
    options: {
      version: { type: "string" },
      tag: { type: "string" },
      platform: { type: "string" },
      "artifacts-dir": { type: "string" },
      repo: { type: "string" },
      sha: { type: "string" },
    },
  });

  const version = (values.version ?? process.env.VERSION ?? "").replace(/^v/, "");
  const tag = values.tag ?? process.env.TAG ?? (version ? `app-v${version}` : "");
  const platformArg = values.platform ?? process.env.PLATFORM ?? "";
  const artifactsDir = resolve(
    values["artifacts-dir"] ?? process.env.ARTIFACTS_DIR ?? "downloaded-artifacts",
  );
  const repo = values.repo ?? process.env.GITHUB_REPOSITORY ?? "Tzimtzum414/PowlShaw";
  const expectedSha = values.sha ?? process.env.GITHUB_SHA ?? "";

  if (!version || !tag || !platformArg) {
    throw new Error("Required arguments: --version, --tag, --platform, --artifacts-dir");
  }

  const selectedPlatforms = resolvePlatforms(platformArg);
  const workDir = mkdtempSync(join(tmpdir(), "powlshaw-release-"));
  const stagingDir = join(workDir, "release-assets");

  try {
    // Verify tag SHA consistency when SHA is provided (e.g. inside GitHub Actions).
    if (expectedSha) {
      const lsRemote = execFileSync("git", ["ls-remote", "--refs", "origin", `refs/tags/${tag}`], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      }).trim();
      if (lsRemote) {
        execFileSync("git", ["fetch", "--no-tags", "--depth=1", "origin", `refs/tags/${tag}`], {
          cwd: REPO_ROOT,
          stdio: "ignore",
        });
        const tagSha = execFileSync("git", ["rev-parse", "--verify", "FETCH_HEAD^{commit}"], {
          cwd: REPO_ROOT,
          encoding: "utf8",
        }).trim();
        if (tagSha !== expectedSha) {
          throw new Error(`${tag} points to ${tagSha}, but this build is ${expectedSha}`);
        }
      }
    }

    const expectedAllAssets = new Set(["SHA256SUMS.txt"]);
    for (const suffixes of Object.values(PLATFORM_FILES)) {
      for (const suffix of suffixes) {
        expectedAllAssets.add(`PowlShaw-v${version}-${suffix}`);
      }
    }

    const localFiles = new Map(); // filename -> { path, sha256 }
    execFileSync("node", [
      "-e",
      `require("node:fs").mkdirSync(${JSON.stringify(stagingDir)}, { recursive: true })`,
    ]);

    for (const platform of selectedPlatforms) {
      for (const suffix of PLATFORM_FILES[platform]) {
        const filename = `PowlShaw-v${version}-${suffix}`;
        if (/debug/i.test(filename)) {
          throw new Error(`Refusing to publish debug artifact: ${filename}`);
        }
        const found = findArtifactFile(artifactsDir, platform, filename);
        if (!found) {
          throw new Error(`Missing or empty release asset for ${platform}: ${filename}`);
        }
        const stagedPath = join(stagingDir, filename);
        copyFileSync(found, stagedPath);
        localFiles.set(filename, { path: stagedPath, sha256: sha256File(stagedPath) });
      }
    }

    const localPaths = [...localFiles.values()].map((entry) => entry.path);
    console.log(
      `[publish-release] Staging ${localFiles.size} asset(s) for [${selectedPlatforms.join(", ")}] -> ${tag}`,
    );

    // Ensure the release exists; handle concurrent creation gracefully.
    let existing = readReleaseView(tag, repo);
    if (!existing) {
      const createArgs = [
        "release",
        "create",
        tag,
        ...localPaths,
        "--title",
        `破晓 PowlShaw App v${version}`,
        "--notes",
        `正在发布破晓 PowlShaw v${version} 平台产物…`,
        "--latest=false",
      ];
      if (expectedSha) createArgs.push("--target", expectedSha);
      const created = runGh(createArgs, { repo, allowFailure: true });
      if (!created.ok) {
        // Another platform job may have created the release in the same instant.
        existing = readReleaseView(tag, repo);
        if (!existing) {
          throw new Error(`Failed to create release ${tag}:\n${created.stderr || created.stdout}`);
        }
        runGh(["release", "upload", tag, ...localPaths, "--clobber"], { repo });
      }
    } else {
      runGh(["release", "upload", tag, ...localPaths, "--clobber"], { repo });
    }

    // Converge merged SHA256SUMS.txt & release notes even if sibling platforms upload concurrently.
    let published = null;
    for (let attempt = 1; attempt <= 6; attempt++) {
      const before = readReleaseView(tag, repo);
      if (!before) throw new Error(`Release ${tag} disappeared during publish`);
      const beforeKey = assetSnapshotKey(before);

      const merged = new Map();
      for (const [name, info] of localFiles.entries()) {
        merged.set(name, info.sha256);
      }

      let previousSums = null;
      for (const asset of before.assets ?? []) {
        if (asset.name === "SHA256SUMS.txt") continue;
        if (asset.size <= 0 || asset.state?.toLowerCase() !== "uploaded") continue;
        if (merged.has(asset.name)) continue;
        if (typeof asset.digest === "string" && asset.digest.startsWith("sha256:")) {
          merged.set(asset.name, asset.digest.slice("sha256:".length).toLowerCase());
          continue;
        }
        if (previousSums === null) {
          const prevFile = join(workDir, `previous-sums-${attempt}.txt`);
          const dl = runGh(
            [
              "release",
              "download",
              tag,
              "--pattern",
              "SHA256SUMS.txt",
              "--output",
              prevFile,
              "--clobber",
            ],
            { repo, allowFailure: true },
          );
          previousSums =
            dl.ok && existsSync(prevFile)
              ? parseChecksums(readFileSync(prevFile, "utf8"))
              : new Map();
        }
        const hash = previousSums.get(asset.name);
        if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) {
          throw new Error(`Missing or invalid SHA-256 for retained asset ${asset.name}`);
        }
        merged.set(asset.name, hash);
      }

      const sortedNames = [...merged.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const checksumsText =
        sortedNames.map((name) => `${merged.get(name)}  ${name}`).join("\n") + "\n";
      const checksumsPath = join(stagingDir, "SHA256SUMS.txt");
      writeFileSync(checksumsPath, checksumsText, "utf8");

      const notesPath = join(workDir, "release-notes.md");
      writeFileSync(
        notesPath,
        buildReleaseNotes({
          version,
          tag,
          repo,
          checksumsText,
          presentFiles: new Set(sortedNames),
        }),
        "utf8",
      );

      const upSum = runGh(["release", "upload", tag, checksumsPath, "--clobber"], {
        repo,
        allowFailure: true,
      });
      const editNotes = runGh(
        [
          "release",
          "edit",
          tag,
          "--title",
          `破晓 PowlShaw App v${version}`,
          "--notes-file",
          notesPath,
        ],
        { repo, allowFailure: true },
      );

      if (!upSum.ok || !editNotes.ok) {
        if (attempt === 6) {
          throw new Error(
            `Failed to publish SHA256SUMS/notes:\n${upSum.stderr}\n${editNotes.stderr}`,
          );
        }
        await sleep(1500 + Math.floor(Math.random() * 2500));
        continue;
      }

      const after = readReleaseView(tag, repo);
      if (after && assetSnapshotKey(after) === beforeKey) {
        published = after;
        break;
      }
      console.log(
        `[publish-release] Concurrent platform upload detected on attempt ${attempt}; re-converging SHA256SUMS.txt`,
      );
      await sleep(1500 + Math.floor(Math.random() * 2500));
    }

    if (!published) {
      throw new Error(`Could not converge SHA256SUMS.txt for ${tag} after 6 attempts`);
    }

    const uploaded = new Set(
      (published.assets ?? [])
        .filter((a) => a.size > 0 && a.state?.toLowerCase() === "uploaded")
        .map((a) => a.name),
    );
    for (const name of [...localFiles.keys(), "SHA256SUMS.txt"]) {
      if (!uploaded.has(name)) {
        throw new Error(`Uploaded asset verification failed for ${name}`);
      }
    }

    const missing = [...expectedAllAssets].filter((name) => !uploaded.has(name)).sort();
    console.log(
      `[publish-release] ${tag} now has ${uploaded.size}/${expectedAllAssets.size} assets.` +
        (missing.length ? ` Pending: ${missing.join(", ")}` : " Complete!"),
    );

    if (missing.length === 0 && !published.isDraft && !published.isPrerelease) {
      const listRes = runGh(["release", "list", "--limit", "100", "--json", "tagName,isLatest"], {
        repo,
      });
      const releases = JSON.parse(listRes.stdout);
      const currentLatest = releases.find((entry) => entry.isLatest)?.tagName ?? null;
      if (!currentLatest && releases.length === 100) {
        throw new Error("Cannot determine latest release from truncated release list");
      }
      const candidate = parseSemver(tag);
      if (!currentLatest || isGreaterSemver(candidate, parseSemver(currentLatest))) {
        runGh(["release", "edit", tag, "--latest"], { repo });
        console.log(`[publish-release] Promoted ${tag} to Latest.`);
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
