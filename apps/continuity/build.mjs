import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const dir = fileURLToPath(new URL(".", import.meta.url));
const read = (name) => readFileSync(join(dir, name), "utf8");
const repo = "Tzimtzum414/PowlShaw";

export function buildStaticAssets(root = join(dir, "../web/public")) {
  const paths = new Set(["/manifest.webmanifest"]);
  function visit(folder, prefix) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "sw.js") continue;
      const path = prefix + encodeURIComponent(entry.name);
      if (entry.isDirectory()) visit(join(folder, entry.name), path + "/");
      else if (entry.isFile()) paths.add(path);
    }
  }
  visit(root, "/");
  return Object.fromEntries(
    [...paths].sort().map((path) => {
      if (/\.[a-f0-9]{6,}\.(?:woff2|mp3|avif|webp|png|svg|js|css)$/.test(path))
        return [
          path,
          {
            ttl: 31536000,
            immutable: true,
            ...(path.startsWith("/audio/") ? { rangeSafe: true } : {}),
          },
        ];
      return [path, { ttl: /^\/offline-shell\.(?:html|js)$/.test(path) ? 3600 : 604800 }];
    }),
  );
}

if (import.meta.main) {
  const info = JSON.parse(
    execFileSync(
      "gh",
      [
        "release",
        "view",
        "--repo",
        repo,
        "--json",
        "tagName,publishedAt,assets,isDraft,isPrerelease",
      ],
      { encoding: "utf8" },
    ),
  );
  if (info.isDraft || info.isPrerelease || !/^app-v\d+\.\d+\.\d+$/.test(info.tagName))
    throw Error("Expected public stable app release");
  const tagName = info.tagName,
    latestVersion = tagName.slice(5);
  const copy = JSON.parse(
    read("../../apps/web/src/config/mobile-releases/" + latestVersion + ".json"),
  );
  const platformAssets = {};
  for (const [platform, suffix] of Object.entries({
    android: "android-arm64-release.apk",
    ios: "ios-unsigned.ipa",
    windows: "windows-x64-setup.exe",
    "macos-arm64": "macos-arm64.zip",
    "macos-x64": "macos-x64.zip",
    linux: "linux-amd64.deb",
  })) {
    const fileName = "PowlShaw-v" + latestVersion + "-" + suffix;
    const a = info.assets.find((x) => x.name === fileName);
    if (!a) continue;
    if (
      !/^sha256:[a-f0-9]{64}$/.test(a.digest) ||
      !Number.isSafeInteger(a.size) ||
      a.size < 1 ||
      a.size > 96 * 1024 * 1024
    )
      throw Error("Invalid package metadata");
    platformAssets[platform] = {
      fileName,
      url: "https://github.com/" + repo + "/releases/download/" + tagName + "/" + fileName,
      directUrl: "/api/app/download/" + tagName + "/" + platform,
      byteSize: a.size,
      sha256: a.digest.slice(7),
    };
  }
  if (!platformAssets.android || !platformAssets.windows) throw Error("Missing core installers");
  const { android, ios } = platformAssets;
  const manifest = {
    tagName,
    latestVersion,
    publishedAt: info.publishedAt,
    title: "破晓 PowlShaw App v" + latestVersion,
    releaseUrl: "https://github.com/" + repo + "/releases/tag/" + tagName,
    source: "github",
    notesSummary: copy.highlights,
    platformAssets,
    androidApkUrl: android.url,
    iosIpaUrl: ios?.url ?? null,
    directAndroidApkUrl: android.directUrl,
    directIosIpaUrl: ios?.directUrl ?? null,
    androidApkSizeBytes: android.byteSize,
    iosIpaSizeBytes: ios?.byteSize ?? null,
  };
  const files = Object.fromEntries(
    ["offline-shell.html", "offline-shell.js", "brand-mark.svg"].map((name) => [
      "/" + name,
      read("../../apps/web/public/" + name),
    ]),
  );
  const data = { manifest, files, html: read("index.html"), staticAssets: buildStaticAssets() };
  process.stdout.write(
    "globalThis.POWLSHAW_SNAPSHOT=" + JSON.stringify(data) + ";\n" + read("worker.mjs"),
  );
}
