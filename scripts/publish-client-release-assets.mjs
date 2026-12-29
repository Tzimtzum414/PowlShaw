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
  mkdirSync,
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

export const PLATFORM_FILES = {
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

class PublishRace extends Error {}

async function retry(operation) {
  for (let attempt = 1; ; attempt++) {
    try {
      return operation();
    } catch (error) {
      if (!(error instanceof PublishRace) || attempt === 6) throw error;
      console.warn(`[publish-release] Retrying after attempt ${attempt}: ${error.message}`);
      await sleep(1000 * 2 ** (attempt - 1) + Math.floor(Math.random() * 1000));
    }
  }
}

function runGh(args, repo) {
  try {
    return execFileSync("gh", [...args, "--repo", repo], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const detail = String(error.stderr || error.stdout || error.message);
    const status = /\bHTTP\s+(\d{3})\b/i.exec(detail)?.[1];
    if (
      args[1] === "view" &&
      (status === "404" || (!status && /release not found/i.test(detail)))
    ) {
      return null;
    }
    const message = `gh release ${args[1]} failed${status ? ` (HTTP ${status})` : ""}`;
    if (
      /^(404|409|422|429|5\d\d)$/.test(status) ||
      /already exists|already_exists|no assets|timed? ?out|connection reset/i.test(detail)
    ) {
      throw new PublishRace(message);
    }
    throw new Error(message);
  }
}

function readReleaseView(tag, repo) {
  const view = runGh(["release", "view", tag, "--json", "assets,body,isDraft,isPrerelease"], repo);
  if (view === null) return null;
  const release = JSON.parse(view);
  release.assets ??= [];
  release.body = release.body?.replace(/\r\n/g, "\n").trimEnd();
  return release;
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

export function expectedReleaseAssets(version) {
  return [
    ...Object.values(PLATFORM_FILES)
      .flat()
      .map((suffix) => `PowlShaw-v${version}-${suffix}`),
    "SHA256SUMS.txt",
  ];
}

function isUploaded(asset) {
  return asset?.size > 0 && asset.state?.toLowerCase() === "uploaded";
}

function digestOf(asset) {
  return /^sha256:([a-f0-9]{64})$/i.exec(asset?.digest)?.[1].toLowerCase();
}

function assetSnapshotKey(release) {
  return release.assets
    .filter((a) => a.name !== "SHA256SUMS.txt" && isUploaded(a))
    .map((a) => [a.name, a.id, a.updatedAt, a.size, a.digest].join(":"))
    .sort()
    .join("|");
}

export function mergeChecksums(assets, localFiles, previousText, hashRemote) {
  const previous = parseChecksums(previousText);
  const merged = new Map();
  const sums = assets.find((a) => a.name === "SHA256SUMS.txt");
  for (const asset of assets) {
    const { name } = asset;
    if (name === "SHA256SUMS.txt" || !isUploaded(asset)) continue;
    const local = localFiles.get(name)?.sha256;
    const remote = digestOf(asset);
    if (local && remote && local !== remote) {
      throw new PublishRace(`Uploaded digest differs for ${name}`);
    }
    // A replaced installer may be newer than the last manifest on older GitHub servers.
    const replaced = asset.updatedAt && sums?.updatedAt && asset.updatedAt >= sums.updatedAt;
    const prior = replaced ? undefined : previous.get(name);
    const hash = remote ?? local ?? prior ?? hashRemote(name);
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error(`Invalid SHA-256 for ${name}`);
    merged.set(name, hash);
  }
  // A sibling's --clobber can briefly remove a file. Never publish a truncated manifest.
  for (const name of [...previous.keys(), ...localFiles.keys()]) {
    if (!merged.has(name)) throw new PublishRace(`Waiting for uploaded asset ${name}`);
  }
  return [...merged.keys()]
    .sort()
    .map((name) => `${merged.get(name)}  ${name}\n`)
    .join("");
}

function promoteIfNewer(tag, repo) {
  const args = ["release", "list", "--limit", "100", "--json", "tagName,isLatest"];
  const releases = JSON.parse(runGh(args, repo));
  const currentLatest = releases.find((entry) => entry.isLatest)?.tagName ?? null;
  if (!currentLatest && releases.length === 100) {
    throw new Error("Cannot determine latest release from truncated release list");
  }
  if (currentLatest && !isGreaterSemver(parseSemver(tag), parseSemver(currentLatest))) return;
  runGh(["release", "edit", tag, "--latest"], repo);
  console.log(`[publish-release] Promoted ${tag} to Latest.`);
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

  if (!/^3\.\d+\.\d+$/.test(version) || tag !== `app-v${version}`) {
    throw new Error("Expected matching Client V3 version and release tag");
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

    const expectedAllAssets = expectedReleaseAssets(version);
    const localFiles = new Map(); // filename -> { path, sha256 }
    mkdirSync(stagingDir);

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

    console.log(
      `[publish-release] Staging ${localFiles.size} asset(s) for [${selectedPlatforms.join(", ")}] -> ${tag}`,
    );

    // Re-read after a competing create (422) or a partially successful batch upload.
    await retry(() => {
      const existing = readReleaseView(tag, repo);
      if (!existing) {
        const createArgs = [
          "release",
          "create",
          tag,
          "--title",
          `破晓 PowlShaw App v${version}`,
          "--notes",
          `正在发布破晓 PowlShaw v${version} 平台产物…`,
          "--latest=false",
        ];
        if (expectedSha) createArgs.push("--target", expectedSha);
        runGh(createArgs, repo);
      }

      // --clobber deletes first, so leave already verified installers in place.
      const pending = [];
      for (const [name, file] of localFiles) {
        const remote = existing?.assets.find((a) => a.name === name && isUploaded(a));
        if (digestOf(remote) !== file.sha256) pending.push(file.path);
      }
      if (pending.length) runGh(["release", "upload", tag, ...pending, "--clobber"], repo);
    });

    const checksumsPath = join(stagingDir, "SHA256SUMS.txt");
    const notesPath = join(workDir, "release-notes.md");
    function download(name) {
      const file = join(workDir, "remote-asset");
      runGh(["release", "download", tag, "--pattern", name, "--output", file, "--clobber"], repo);
      return file;
    }

    // Retry the whole read/merge/write cycle, never just a stale manifest upload.
    await retry(() => {
      const before = readReleaseView(tag, repo);
      if (!before) throw new PublishRace("Waiting for release");
      const sums = before.assets.find((a) => a.name === "SHA256SUMS.txt");
      const previousText = isUploaded(sums) ? readFileSync(download(sums.name), "utf8") : "";
      const checksumsText = mergeChecksums(before.assets, localFiles, previousText, (name) =>
        sha256File(download(name)),
      );
      const notes = buildReleaseNotes({
        version,
        tag,
        repo,
        checksumsText,
        presentFiles: new Set(before.assets.filter(isUploaded).map((a) => a.name)),
      });
      if (checksumsText !== previousText) {
        writeFileSync(checksumsPath, checksumsText, "utf8");
        runGh(["release", "upload", tag, checksumsPath, "--clobber"], repo);
      }
      if (before.body !== notes.trimEnd()) {
        writeFileSync(notesPath, notes, "utf8");
        runGh(
          [
            "release",
            "edit",
            tag,
            "--title",
            `破晓 PowlShaw App v${version}`,
            "--notes-file",
            notesPath,
          ],
          repo,
        );
      }

      const after = readReleaseView(tag, repo);
      if (!after || assetSnapshotKey(after) !== assetSnapshotKey(before)) {
        throw new PublishRace("Platform assets changed during publication");
      }
      const uploadedSums = after.assets.find((a) => a.name === "SHA256SUMS.txt");
      if (
        !isUploaded(uploadedSums) ||
        readFileSync(download(uploadedSums.name), "utf8") !== checksumsText ||
        after.body !== notes.trimEnd()
      ) {
        throw new PublishRace("Checksums or release notes changed during publication");
      }
      const uploaded = new Set(after.assets.filter(isUploaded).map((a) => a.name));
      const missing = expectedAllAssets.filter((name) => !uploaded.has(name)).sort();
      const count = expectedAllAssets.length - missing.length;
      console.log(
        `[publish-release] ${tag} now has ${count}/${expectedAllAssets.length} assets.` +
          (missing.length ? ` Pending: ${missing.join(", ")}` : " Complete!"),
      );

      if (missing.length === 0 && !after.isDraft && !after.isPrerelease) {
        promoteIfNewer(tag, repo);
      }
    });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
