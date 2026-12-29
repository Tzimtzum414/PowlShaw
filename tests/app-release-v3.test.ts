import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, HEAD } from "../apps/web/src/app/api/app/download/[tag]/[platform]/route";
import { GET as version } from "../apps/web/src/app/api/app/version/route";
import {
  GITHUB_RELEASES_API,
  GITHUB_RELEASES_ATOM,
  REPO_SLUG,
  buildDirectDownloadPath,
  canonicalAssetFileName,
  fetchLatestAppRelease,
  resetAppReleaseCacheForTests,
  resolveTaggedAssetTarget,
  safeTaggedAssetDownloadUrl,
} from "../apps/web/src/lib/server/app-release";
import type { StorageProvider } from "../apps/web/src/server/storage";

const storage = vi.hoisted(() => vi.fn<() => Partial<StorageProvider>>());
vi.mock("../apps/web/src/server/storage", () => ({ getStorageProvider: storage }));
vi.mock("next/server", () => ({ connection: async () => undefined, NextResponse: Response }));

const upstream = vi.fn<typeof fetch>();
const relayLimit = 96 * 1024 * 1024;
const mirrorLimit = 32 * 1024 * 1024;
const tag = "app-v3.3.0";
const origin = "https://app.example";
const repo = `https://github.com/${REPO_SLUG}`;
const sums = "SHA256SUMS.txt";
const hash = "a".repeat(64);
const universal = "PowlShaw-v3.3.0-android-release.apk";
const windows = "PowlShaw-v3.3.0-windows-x64-setup.exe";
const linux = "PowlShaw-v3.3.0-linux-amd64.deb";
const zip = "PK\x03\x04";
const platforms = [
  ["android", "android-arm64-release.apk", zip, "application/vnd.android.package-archive"],
  ["ios", "ios-unsigned.ipa", zip, "application/octet-stream"],
  ["windows", "windows-x64-setup.exe", "MZ", "application/x-msdownload"],
  ["macos-arm64", "macos-arm64.zip", zip, "application/zip"],
  ["macos-x64", "macos-x64.zip", zip, "application/zip"],
  ["linux", "linux-amd64.deb", "!<arch>\n", "application/vnd.debian.binary-package"],
] as const;

function asset(name: string, size = 100, releaseTag = tag) {
  const browser_download_url = `${repo}/releases/download/${releaseTag}/${name}`;
  return { name, size, state: "uploaded", browser_download_url };
}

function release(assets: ReturnType<typeof asset>[], tagName = tag) {
  return {
    tag_name: tagName,
    html_url: `${repo}/releases/tag/${tagName}`,
    published_at: "2026-01-01T00:00:00Z",
    body: "## What's Changed\n- Release highlights",
    assets,
  };
}

function download(platform: string, query = "", method = "GET", range = "", name = tag) {
  const url = `${origin}/api/app/download/${name}/${platform}${query}`;
  const request = new Request(url, {
    method,
    headers: { "x-real-ip": "192.0.2." + scenario, ...(range ? { range } : {}) },
  });
  return (method === "HEAD" ? HEAD : GET)(request, {
    params: Promise.resolve({ tag: name, platform }),
  });
}

function binary(body: string, mime: string, status = 200, range = "") {
  return new Response(body, {
    status,
    headers: {
      "content-type": mime,
      "content-length": String(body.length),
      "content-range": range,
    },
  });
}

// Independent scenarios must not consume one another's per-IP budget.
let scenario = 0;
beforeEach(() => {
  scenario++;
  vi.stubEnv("PS_TRUST_PROXY_IP", "1");
  resetAppReleaseCacheForTests();
  vi.stubEnv("GITHUB_TOKEN", "");
  vi.stubGlobal("fetch", upstream);
  storage.mockReturnValue({ mode: "local" });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("release discovery", () => {
  it("selects all six installers, prefers ARM64 and preserves legacy fields", async () => {
    const installers = platforms.map(([platform, suffix], i) => ({
      platform,
      file: asset(`PowlShaw-v3.3.0-${suffix}`, i + 1),
    }));
    const files = installers.map(({ file }) => file);
    const checksums = files.map((file, i) => `${String(i).repeat(64)}  ${file.name}`);
    const item = release([asset(universal), ...files, asset(sums)]);
    upstream.mockResolvedValueOnce(Response.json([item]));
    upstream.mockResolvedValueOnce(new Response(checksums.join("\r\n")));

    const result = await fetchLatestAppRelease(false);
    expect(Object.keys(result.platformAssets ?? {})).toHaveLength(6);
    for (const [index, { platform, file }] of installers.entries()) {
      expect(result.platformAssets?.[platform]).toEqual({
        fileName: file.name,
        url: file.browser_download_url,
        directUrl: `/api/app/download/${tag}/${platform}`,
        byteSize: index + 1,
        sha256: String(index).repeat(64),
      });
      expect(canonicalAssetFileName(tag, platform)).toBe(
        platform === "android" ? universal : file.name,
      );
    }
    expect(result).toMatchObject({
      source: "github",
      latestVersion: "3.3.0",
      tagName: tag,
      notesSummary: ["Release highlights"],
      releaseUrl: item.html_url,
      publishedAt: item.published_at,
      androidApkUrl: files[0]?.browser_download_url,
      iosIpaUrl: files[1]?.browser_download_url,
      directAndroidApkUrl: `/api/app/download/${tag}/android`,
      directIosIpaUrl: `/api/app/download/${tag}/ios`,
      androidApkSizeBytes: 1,
      iosIpaSizeBytes: 2,
    });
    expect(upstream.mock.calls.map(([url]) => url)).toEqual([
      GITHUB_RELEASES_API,
      asset(sums).browser_download_url,
    ]);
    expect((await resolveTaggedAssetTarget(tag, "linux"))?.sha256).toBe("5".repeat(64));
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("keeps the two mobile helper calls and direct download paths compatible", async () => {
    const mobile = {
      android: asset(universal),
      ios: asset("PowlShaw-v3.3.0-ios-unsigned.ipa"),
    };
    upstream.mockResolvedValueOnce(Response.json(release(Object.values(mobile))));
    for (const platform of ["android", "ios"] as const) {
      const file = mobile[platform];
      expect(buildDirectDownloadPath(tag, platform)).toBe(`/api/app/download/${tag}/${platform}`);
      expect(await resolveTaggedAssetTarget(tag, platform)).toMatchObject({
        url: file.browser_download_url,
        fileName: file.name,
        byteSize: file.size,
        sha256: null,
      });
    }
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("skips empty newer tags and loads older checksums only on demand", async () => {
    const old = "app-v3.2.0";
    const apk = asset("legacy-android-release.apk", 20, old);
    upstream.mockResolvedValueOnce(
      Response.json([
        release([apk, asset(sums, 100, old)], old),
        release([asset(sums, 100, "app-v3.4.0")], "app-v3.4.0"),
        release([asset(linux)]),
      ]),
    );
    const payload = await fetchLatestAppRelease(false);
    expect(payload.tagName).toBe(tag);
    expect(payload.androidApkUrl).toBe(null);
    expect(payload.iosIpaUrl).toBe(null);
    expect(payload.platformAssets?.linux?.sha256).toBe(null);
    expect(await resolveTaggedAssetTarget(tag, "android")).toBe(null);
    expect(upstream).toHaveBeenCalledTimes(1);
    upstream.mockResolvedValueOnce(new Response(`${hash}  ${apk.name}`));
    expect((await resolveTaggedAssetTarget(old, "android"))?.sha256).toBe(hash);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("rejects unsafe names, wrong tags, mismatched URLs and unrelated binaries", async () => {
    const external = "https://other.example/download/";
    const invalid = [
      asset("../bad-linux-amd64.deb"),
      asset("bad%2f-ios-unsigned.ipa"),
      asset("debug.apk"),
      asset("other.zip"),
      asset(linux, 100, "app-v3.0.0"),
      { ...asset(linux), name: windows },
      { ...asset(windows), browser_download_url: external + windows },
      { ...asset(windows), state: "new" },
      { ...asset(sums), browser_download_url: external + sums },
      asset("other-SHA256SUMS.txt"),
    ];
    upstream.mockResolvedValueOnce(Response.json([release([...invalid, asset(universal)])]));
    const result = await fetchLatestAppRelease(false);
    expect(Object.keys(result.platformAssets ?? {})).toEqual(["android"]);
    expect(result.platformAssets?.android?.fileName).toBe(universal);
    expect(safeTaggedAssetDownloadUrl(tag, asset(sums).browser_download_url)).toBe(null);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("requires the exact checksum name and pinned download path for the selected tag", async () => {
    const good = asset(sums);
    const invalid = [
      { ...good, name: "sha256sums.txt" },
      { ...good, browser_download_url: good.browser_download_url + "?extra" },
      { ...good, browser_download_url: good.browser_download_url + "/other" },
      { ...good, browser_download_url: good.browser_download_url + "#fragment" },
      asset(sums, 50, "app-v3.3.1"),
    ];
    upstream.mockResolvedValueOnce(Response.json([release([asset(linux), ...invalid])]));
    expect((await fetchLatestAppRelease(false)).platformAssets?.linux?.sha256).toBe(null);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("allows a single HTTPS GitHub CDN hop with the original checksum timeout", async () => {
    const cdn = "https://release-assets.githubusercontent.com/test-file";
    upstream.mockResolvedValueOnce(Response.json([release([asset(windows), asset(sums)])]));
    upstream.mockResolvedValueOnce(Response.redirect(cdn, 302));
    upstream.mockResolvedValueOnce(new Response(`${hash}  ${windows}`));
    const result = await fetchLatestAppRelease(false);
    expect(result.platformAssets?.windows?.sha256).toBe(hash);
    expect(upstream.mock.calls[1]?.[0]).toBe(asset(sums).browser_download_url);
    expect(upstream.mock.calls[1]?.[1]?.redirect).toBe("manual");
    expect(upstream.mock.calls[2]?.[0]).toBe(cdn);
    expect(upstream.mock.calls[2]?.[1]?.redirect).toBe("error");
    expect(upstream.mock.calls[2]?.[1]?.signal).toBe(upstream.mock.calls[1]?.[1]?.signal);
  });

  for (const location of [
    "https://objects.githubusercontent.com.other.example/test",
    "http://release-assets.githubusercontent.com/test",
    "https://objects.githubusercontent.com:8443/test",
    "https://other.example/test",
  ]) {
    it(`does not fetch an untrusted checksum redirect to ${location}`, async () => {
      upstream.mockResolvedValueOnce(Response.json([release([asset(windows), asset(sums)])]));
      upstream.mockResolvedValueOnce(Response.redirect(location, 307));
      const payload = await fetchLatestAppRelease(false);
      expect(payload.platformAssets?.windows?.sha256).toBe(null);
      expect(upstream).toHaveBeenCalledTimes(2);
    });
  }

  it("accepts exactly 64 KiB and ignores malformed checksum lines", async () => {
    const contents = [
      `${hash}  ${windows}`,
      `${hash.toUpperCase()}  ${linux}`,
      `${hash} ${linux}`,
      `${hash}  ../${linux}`,
      `${hash}  ${linux} `,
      "",
    ].join("\n");
    const item = release([asset(windows), asset(linux), asset(sums)]);
    upstream.mockResolvedValueOnce(Response.json([item]));
    upstream.mockResolvedValueOnce(new Response(contents.padEnd(64 * 1024, "x")));
    const result = await fetchLatestAppRelease(false);
    expect(result.platformAssets?.windows?.sha256).toBe(hash);
    expect(result.platformAssets?.linux?.sha256).toBe(null);
  });

  it("withholds conflicting hashes without dropping unrelated checksums", async () => {
    const item = release([asset(windows), asset(linux), asset(sums)]);
    upstream.mockResolvedValueOnce(Response.json([item]));
    const lines = [`${hash}  ${linux}`, `${"b".repeat(64)}  ${linux}`, `${hash}  ${windows}`];
    upstream.mockResolvedValueOnce(new Response(lines.join("\n")));
    const payload = await fetchLatestAppRelease(false);
    expect(payload.platformAssets?.linux?.sha256).toBe(null);
    expect(payload.platformAssets?.windows?.sha256).toBe(hash);
  });

  for (const fault of ["metadata", "header", "stream", "missing", "timeout"]) {
    it(`keeps the installer available on checksum failure (${fault})`, async () => {
      const tooLarge = 64 * 1024 + 1;
      const checksum = asset(sums, fault === "metadata" ? tooLarge : 100);
      upstream.mockResolvedValueOnce(Response.json([release([asset(windows), checksum])]));
      const valid = `${hash}  ${windows}\n`;
      if (fault === "timeout") upstream.mockRejectedValueOnce(new Error("timeout"));
      if (fault === "missing") upstream.mockResolvedValueOnce(new Response(null, { status: 404 }));
      if (fault === "header") {
        upstream.mockResolvedValueOnce(
          new Response(valid, { headers: { "content-length": String(tooLarge) } }),
        );
      }
      if (fault === "stream") {
        upstream.mockResolvedValueOnce(
          new Response(valid.padEnd(tooLarge, "x"), { headers: { "content-length": "10" } }),
        );
      }
      const result = await fetchLatestAppRelease(false);
      expect(result.source).toBe("github");
      expect(result.platformAssets?.windows?.sha256).toBe(null);
      expect(upstream).toHaveBeenCalledTimes(fault === "metadata" ? 1 : 2);
    });
  }
});

describe("version caching", () => {
  const url = `${origin}/api/app/version`;
  const manifest = [release([asset(windows)])];

  it("returns a bodyless 304 with identical cache headers and a weak JSON digest", async () => {
    upstream.mockResolvedValueOnce(Response.json(manifest));
    const response = await version(new Request(url));
    const digest = createHash("sha256")
      .update(await response.text())
      .digest("hex")
      .slice(0, 16);
    const etag = `W/"${digest}"`;
    const policy = "public, max-age=120, s-maxage=600, stale-while-revalidate=3600";
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBe(etag);
    expect(response.headers.get("cache-control")).toBe(policy);
    for (const value of [etag, `"other", "${digest}"`, `W/"x,y", ${etag}, "z"`, "*"]) {
      const same = await version(new Request(url, { headers: { "if-none-match": value } }));
      expect(same.status).toBe(304);
      expect(same.body).toBe(null);
      expect(same.headers.get("etag")).toBe(etag);
      expect(same.headers.get("cache-control")).toBe(policy);
    }
    for (const value of ['"other"', 'W/"other,*,token"', '"*"', 'W/"mismatch", "another"']) {
      const changed = await version(new Request(url, { headers: { "if-none-match": value } }));
      expect(changed.status).toBe(200);
    }
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("coalesces refreshes for 60 seconds and caches checks for five minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    for (let i = 0; i < 3; i += 1) upstream.mockResolvedValueOnce(Response.json(manifest));
    const fresh = (key = "fresh") =>
      version(new Request(`${url}?${key}=1`, { headers: { "if-none-match": "*" } }));
    const [first, second] = await Promise.all([fresh(), fresh("refresh")]);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store, max-age=0");
    expect(second.status).toBe(200);
    expect(second.headers.get("cache-control")).toBe("no-store, max-age=0");
    vi.setSystemTime(59_999);
    await fresh();
    expect(upstream).toHaveBeenCalledTimes(1);
    vi.setSystemTime(60_000);
    await fresh();
    vi.setSystemTime(359_999);
    await version();
    expect(upstream).toHaveBeenCalledTimes(2);
    vi.setSystemTime(360_000);
    await version();
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it("uses Atom after a 403 without inventing installer URLs", async () => {
    const href = `${repo}/releases/tag/${tag}`;
    const xml = `<feed>
      <entry><link href="https://other.example/releases/tag/app-v9.0.0"/></entry>
      <entry><link href="${href}"/><title>Desktop &amp; mobile</title>
        <content>&lt;li&gt;First update&lt;/li&gt;</content></entry>
    </feed>`;
    upstream.mockResolvedValueOnce(new Response(null, { status: 403 }));
    upstream.mockResolvedValueOnce(new Response(xml));
    const result = await fetchLatestAppRelease(false);
    expect(result).toMatchObject({
      source: "atom",
      tagName: tag,
      latestVersion: "3.3.0",
      releaseUrl: href,
      title: "Desktop & mobile",
      notesSummary: ["First update"],
      publishedAt: null,
      androidApkUrl: null,
      iosIpaUrl: null,
      directAndroidApkUrl: null,
      directIosIpaUrl: null,
      androidApkSizeBytes: null,
      iosIpaSizeBytes: null,
    });
    expect(result.platformAssets).toBe(undefined);
    expect(upstream.mock.calls[1]?.[0]).toBe(GITHUB_RELEASES_ATOM);
    const response = await version(new Request(url));
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=120, s-maxage=600, stale-while-revalidate=3600",
    );
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("never marks a fallback shared-cacheable even on a conditional 304", async () => {
    upstream.mockResolvedValueOnce(Response.json([]));
    const response = await version(new Request(url, { headers: { "if-none-match": "*" } }));
    expect(response.status).toBe(304);
    expect(response.headers.get("cache-control")).toBe("no-store, max-age=0");
  });

  it("keeps the bundled fallback private when the API and Atom fail", async () => {
    upstream
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"));
    const fallback = await version();
    expect(fallback.headers.get("cache-control")).toBe("no-store, max-age=0");
    expect(await fallback.json()).toMatchObject({ source: "fallback", androidApkUrl: null });
  });
});

describe("download distribution", () => {
  it("rejects filenames and URLs that could escape the repository or corrupt headers", async () => {
    const badNames = ['a"b', "a\rb", "a\nb", "a/b", "a\\b", "a%2fb", "a%0d%0ab", "a?b", "a#b"];
    const file = asset(windows);
    const badAssets = [
      ...badNames.map((name) => asset(`${name}-windows-x64-setup.exe`)),
      { ...file, browser_download_url: file.browser_download_url + "\r\n" },
      { ...file, browser_download_url: file.browser_download_url + "?other" },
      { ...file, browser_download_url: `https://other.example/${windows}` },
    ];
    for (const item of badAssets) {
      expect(safeTaggedAssetDownloadUrl(tag, item.browser_download_url)).toBe(null);
    }
    upstream.mockResolvedValueOnce(Response.json(release(badAssets)));
    for (const query of ["", "?resolve=1", "?relay=1"]) {
      const rejected = await download("windows", query);
      expect(rejected.status).toBe(404);
      expect(rejected.headers.get("location")).toBe(null);
      expect(rejected.headers.get("content-disposition")).toBe(null);
    }
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(storage).toHaveBeenCalledTimes(0);
  });

  it("fails closed on a cross-origin relay redirect", async () => {
    upstream.mockResolvedValueOnce(Response.json(release([asset(linux)])));
    upstream.mockResolvedValueOnce(Response.redirect("https://other.example/download", 302));
    const result = await download("linux", "?relay=1");
    expect(result.status).toBe(502);
    expect(result.headers.get("location")).toBe(null);
    expect(upstream.mock.calls[1]?.[1]?.redirect).toBe("manual");
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  for (const [platform, suffix, magic, mime] of platforms) {
    it(`validates and replays ${platform} relay bytes, rejecting incorrect magic`, async () => {
      const file = asset(`PowlShaw-v3.3.0-${suffix}`, magic.length);
      upstream.mockResolvedValueOnce(Response.json(release([file])));
      upstream.mockResolvedValueOnce(binary(magic, mime));
      upstream.mockResolvedValueOnce(binary("bad-data", mime));
      const response = await download(platform.toUpperCase(), "?relay=1");
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(mime);
      expect(response.headers.get("content-disposition")).toBe(
        `attachment; filename="${file.name}"`,
      );
      expect(await response.text()).toBe(magic);
      expect((await download(platform, "?relay=1")).status).toBe(502);
      expect(upstream).toHaveBeenCalledTimes(3);
      expect(storage).toHaveBeenCalledTimes(0);
    });
  }

  it("stops repeated full relays before opening another upstream body", async () => {
    upstream.mockResolvedValueOnce(Response.json(release([asset(windows, 2)])));
    for (let i = 0; i < 8; i++) {
      upstream.mockResolvedValueOnce(binary("MZ", "application/x-msdownload"));
      expect(await (await download("windows", "?relay=1")).text()).toBe("MZ");
    }
    const response = await download("windows", "?relay=1");
    expect(response.status).toBe(429);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(upstream).toHaveBeenCalledTimes(9);
    for (const range of ["bytes=0-", "bytes=0-1", "bytes=-2"]) {
      expect((await download("windows", "?relay=1", "GET", range)).status).toBe(429);
    }
    expect(upstream).toHaveBeenCalledTimes(9);
    // A real one-byte resume is still cheap. An upstream ignoring Range is not.
    upstream.mockResolvedValueOnce(binary("Z", "application/x-msdownload", 206, "bytes 1-1/2"));
    const resumed = await download("windows", "?relay=1", "GET", "bytes=1-");
    expect(resumed.status).toBe(206);
    expect(await resumed.text()).toBe("Z");
    const full = binary("MZ", "application/x-msdownload");
    const cancel = vi.spyOn(full.body!, "cancel");
    upstream.mockResolvedValueOnce(full);
    expect((await download("windows", "?relay=1", "GET", "bytes=1-")).status).toBe(429);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("charges large open-ended, closed and suffix ranges against the relay budget", async () => {
    upstream.mockResolvedValueOnce(Response.json(release([asset(windows, relayLimit)])));
    for (let i = 0; i < 8; i++) {
      upstream.mockResolvedValueOnce(binary("MZ", "application/x-msdownload"));
      expect(await (await download("windows", "?relay=1")).text()).toBe("MZ");
    }
    for (const range of ["bytes=1-", "bytes=1-1048577", "bytes=-1048577"]) {
      expect((await download("windows", "?relay=1", "GET", range)).status).toBe(429);
    }
    expect(upstream).toHaveBeenCalledTimes(9);
  });

  it("redirects large GET and HEAD requests without contacting R2", async () => {
    const file = asset(windows, mirrorLimit + 1);
    upstream.mockResolvedValueOnce(Response.json(release([file])));
    for (const method of ["GET", "HEAD"]) {
      const response = await download("windows", "", method);
      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(file.browser_download_url);
      expect(response.headers.get("cache-control")).toBe("public, max-age=300, s-maxage=1800");
      expect(response.headers.get("x-powlshaw-download-relay")).toBe("github-direct");
      expect(response.body).toBe(null);
    }
    expect(storage).toHaveBeenCalledTimes(0);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("accepts an R2 HEAD at exactly 32 MiB without populating the mirror", async () => {
    const signed = "https://storage.example/headers";
    const putObject = vi.fn<StorageProvider["putObject"]>();
    storage.mockReturnValue({
      mode: "r2",
      headObject: async () => ({ byteSize: mirrorLimit }),
      signHeadUrl: async () => signed,
      putObject,
    });
    upstream.mockResolvedValueOnce(Response.json(release([asset(linux, mirrorLimit)])));
    const result = await download("linux", "", "HEAD");
    expect(result.status).toBe(307);
    expect(result.headers.get("location")).toBe(signed);
    expect(result.headers.get("x-powlshaw-download-relay")).toBe("r2-presigned");
    expect(putObject).toHaveBeenCalledTimes(0);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("allows the last byte of a 96 MiB desktop package through the explicit relay", async () => {
    const last = relayLimit - 1;
    const range = `bytes ${last}-${last}/${relayLimit}`;
    upstream.mockResolvedValueOnce(Response.json(release([asset(windows, relayLimit)])));
    upstream.mockResolvedValueOnce(binary("x", "application/octet-stream", 206, range));
    const response = await download("windows", "?relay=1", "GET", `bytes=${last}-`);
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(range);
    expect(await response.text()).toBe("x");
  });

  it("lets GitHub handle resumes past the explicit relay limit", async () => {
    const file = asset(windows, relayLimit + 1);
    upstream.mockResolvedValueOnce(Response.json(release([file])));
    const range = `bytes=${relayLimit}-`;
    const direct = await download("windows", "", "GET", range);
    expect(direct.status).toBe(307);
    expect(direct.headers.get("location")).toBe(file.browser_download_url);
    expect((await download("windows", "?relay=1", "GET", range)).status).toBe(416);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid ranges before upstream requests", async () => {
    for (const range of [
      "bytes=-0",
      "bytes=-",
      "bytes=0-1,3-4",
      "bytes=5-3",
      "bytes=1.5-",
      `bytes=0-${relayLimit}`,
      `bytes=-${relayLimit + 1}`,
      `bytes=${Number.MAX_SAFE_INTEGER + 1}-`,
    ]) {
      expect((await download("linux", "?relay=1", "GET", range)).status).toBe(416);
    }
    expect(upstream).toHaveBeenCalledTimes(0);
  });

  it("checks zero-padded signatures and rejects inconsistent suffix ranges", async () => {
    const mime = "application/x-msdownload";
    upstream.mockResolvedValueOnce(Response.json(release([asset(windows, 4)])));
    upstream.mockResolvedValueOnce(binary("ZZ", mime, 206, "bytes 00-1/4"));
    upstream.mockResolvedValueOnce(binary("x", mime, 206, "bytes 3-3/4"));
    upstream.mockResolvedValueOnce(binary("xy", mime, 206, "bytes 2-3/4"));
    const relay = (range: string) => download("windows", "?relay=1", "GET", range);
    expect((await relay("bytes=0-1")).status).toBe(502);
    expect((await relay("bytes=-2")).status).toBe(502);
    expect(await (await relay("bytes=-2")).text()).toBe("xy");
  });

  it("rejects a relay chunk exceeding its declared length", async () => {
    upstream.mockResolvedValueOnce(Response.json(release([asset(windows, 2)])));
    upstream.mockResolvedValueOnce(
      new Response("MZextra", {
        headers: { "content-type": "application/octet-stream", "content-length": "2" },
      }),
    );
    expect((await download("windows", "?relay=1")).status).toBe(502);
  });

  it("resolves direct and relay URLs with the same checksum when R2 is offline", async () => {
    storage.mockImplementation(() => {
      throw new Error("unavailable");
    });
    const file = asset(linux);
    upstream.mockResolvedValueOnce(Response.json(release([file, asset(sums)])));
    upstream.mockResolvedValueOnce(new Response(`${hash}  ${linux}`));
    const directUrl = `${origin}/api/app/download/${tag}/linux`;
    const relayUrl = `${directUrl}?relay=1`;
    const response = await download("linux");
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(file.browser_download_url);
    for (const relay of [false, true]) {
      const resolved = await download("linux", relay ? "?resolve=1&relay=1" : "?resolve=1");
      expect(resolved.headers.get("cache-control")).toBe("private, no-store, max-age=0");
      expect(await resolved.json()).toEqual({
        url: relay ? relayUrl : file.browser_download_url,
        directUrl,
        relayUrl,
        fileName: file.name,
        byteSize: file.size,
        sha256: hash,
        delivery: relay ? "relay" : "github-direct",
      });
    }
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("shares cold R2 probes within each method while only GET populates the mirror", async () => {
    const headObject = vi.fn<StorageProvider["headObject"]>().mockResolvedValue(null);
    const putObject = vi.fn<StorageProvider["putObject"]>();
    storage.mockReturnValue({
      mode: "r2",
      headObject,
      putObject,
      signGetUrl: async () => "https://storage.example/installer",
    });
    const file = asset("concurrent-windows-x64-setup.exe", 2);
    upstream.mockResolvedValueOnce(Response.json(release([file])));
    upstream.mockResolvedValueOnce(binary("MZ", "application/octet-stream"));
    const probes = Array.from({ length: 10 }, () => download("windows", "", "HEAD"));
    const requests = Array.from({ length: 100 }, () => download("windows"));
    const [heads, gets] = await Promise.all([Promise.all(probes), Promise.all(requests)]);
    for (const response of heads) {
      expect(response.headers.get("location")).toBe(file.browser_download_url);
    }
    for (const response of gets) {
      expect(response.headers.get("x-powlshaw-download-relay")).toBe("r2-presigned");
    }
    expect(headObject).toHaveBeenCalledTimes(2);
    expect(putObject).toHaveBeenCalledTimes(1);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("keeps a complete manifest for legacy clients while serving each platform its own published tag", async () => {
    const oldTag = "app-v3.2.0";
    const previous = release(
      platforms.map(([, suffix]) => asset("old-" + suffix, 42, oldTag)),
      oldTag,
    );
    upstream.mockResolvedValueOnce(Response.json([release([asset(linux)]), previous]));
    const latest = (platform: string) =>
      version(new Request(origin + "/api/app/version" + platform)).then((res) => res.json());
    expect((await latest("")).tagName).toBe(oldTag);
    expect((await latest("?platform=linux")).tagName).toBe(tag);
    expect((await latest("?platform=android")).directAndroidApkUrl).toBe(
      "/api/app/download/" + oldTag + "/android",
    );
    const direct = await download("android", "", "GET", "", "latest");
    expect(direct.headers.get("location")).toBe(
      origin + "/api/app/download/" + oldTag + "/android",
    );
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("routes a 35 MB Android ARM64 package to R2 without transferring the body on HEAD", async () => {
    const size = 35_000_846;
    storage.mockReturnValue({
      mode: "r2",
      headObject: async () => ({ byteSize: size }),
      signHeadUrl: async () => "https://storage.example/apk",
    });
    upstream.mockResolvedValueOnce(
      Response.json(release([asset("current-android-arm64-release.apk", size)])),
    );
    const head = await download("android", "", "HEAD");
    expect(head.headers.get("x-powlshaw-download-relay")).toBe("r2-presigned");
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("retains the relay path on a GitHub redirect", async () => {
    const { resolveDirectDownloadTarget } = await import("../apps/web/src/lib/ui/app-download");
    const directUrl = origin + "/api/app/download/" + tag + "/windows";
    upstream.mockResolvedValueOnce(
      Response.json({
        delivery: "github-direct",
        url: asset(windows).browser_download_url,
        directUrl,
        relayUrl: directUrl + "?relay=1",
        fileName: windows,
        byteSize: 42,
      }),
    );
    expect(
      await resolveDirectDownloadTarget("/api/app/download/" + tag + "/windows"),
    ).toMatchObject({ delivery: "github-direct", relayUrl: directUrl + "?relay=1" });
  });

  it("refuses to populate a mirror with a mismatched published hash", async () => {
    const putObject = vi.fn();
    storage.mockReturnValue({ mode: "r2", headObject: async () => null, putObject });
    upstream.mockResolvedValueOnce(
      Response.json(release([asset("wrong-" + windows, 2), asset(sums)])),
    );
    upstream.mockResolvedValueOnce(new Response(hash + "  wrong-" + windows));
    upstream.mockResolvedValueOnce(binary("MZ", "application/octet-stream"));
    expect((await download("windows")).headers.get("x-powlshaw-download-relay")).toBe(
      "github-direct",
    );
    expect(putObject).not.toHaveBeenCalled();
  });

  it("mirrors a small validated installer and returns the checksum with the R2 URL", async () => {
    const hash = createHash("sha256").update("MZ").digest("hex");
    const signed = "https://storage.example/object";
    const putObject = vi.fn<StorageProvider["putObject"]>();
    storage.mockReturnValue({
      mode: "r2",
      headObject: async () => null,
      putObject,
      signGetUrl: async () => signed,
    });
    upstream.mockResolvedValueOnce(Response.json(release([asset(windows, 2), asset(sums)])));
    upstream.mockResolvedValueOnce(new Response(`${hash}  ${windows}`));
    upstream.mockResolvedValueOnce(binary("MZ", "application/vnd.microsoft.portable-executable"));
    const resolved = await download("windows", "?resolve=1");
    expect(await resolved.json()).toMatchObject({
      url: signed,
      sha256: hash,
      delivery: "r2",
      byteSize: 2,
    });
    expect(putObject).toHaveBeenCalledTimes(1);
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it("never stores a Linux package with ZIP magic or starts an implicit relay", async () => {
    const putObject = vi.fn<StorageProvider["putObject"]>();
    storage.mockReturnValue({ mode: "r2", headObject: async () => null, putObject });
    upstream.mockResolvedValueOnce(Response.json(release([asset(linux, 8)])));
    upstream.mockResolvedValueOnce(binary(zip + "test", "application/x-debian-package"));
    const response = await download("linux");
    expect(response.status).toBe(307);
    expect(response.headers.get("x-powlshaw-download-relay")).toBe("github-direct");
    expect(putObject).toHaveBeenCalledTimes(0);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("handles split signatures and validates resumed ranges without a prefix", async () => {
    const split = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode("M"));
        controller.enqueue(encoder.encode("Zdata"));
        controller.close();
      },
    });
    upstream.mockResolvedValueOnce(Response.json(release([asset(windows, 6)])));
    upstream.mockResolvedValueOnce(
      new Response(split, {
        headers: { "content-length": "6", "content-type": "application/x-dosexec" },
      }),
    );
    upstream.mockResolvedValueOnce(binary("data", "application/octet-stream", 206, "bytes 2-5/6"));
    upstream.mockResolvedValueOnce(binary("data", "application/octet-stream", 206, "bytes 1-4/6"));
    expect(await (await download("windows", "?relay=1")).text()).toBe("MZdata");
    const resume = () => download("windows", "?relay=1", "GET", "bytes=2-");
    const partial = await resume();
    expect(partial.status).toBe(206);
    expect(await partial.text()).toBe("data");
    expect((await resume()).status).toBe(502);
  });

  it("rejects invalid routes and coalesces missing tags across platforms", async () => {
    expect((await download("macos")).status).toBe(400);
    expect((await download("linux", "", "GET", "", "bad")).status).toBe(400);
    expect((await download("ios", "", "GET", "bytes=10-9")).status).toBe(416);
    expect(upstream).toHaveBeenCalledTimes(0);
    upstream.mockResolvedValueOnce(new Response(null, { status: 404 }));
    const results = await Promise.all([download("windows"), download("linux")]);
    expect(results.map((response) => response.status)).toEqual([404, 404]);
    expect((await download("android")).status).toBe(404);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("preserves both flags when resolving latest to a concrete tag", async () => {
    upstream.mockResolvedValueOnce(Response.json([release([asset(linux)])]));
    const response = await download("linux", "?relay=1&resolve=1", "GET", "", "latest");
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `${origin}/api/app/download/${tag}/linux?relay=1&resolve=1`,
    );
  });
});
