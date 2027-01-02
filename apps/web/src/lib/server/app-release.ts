import release from "../../config/mobile-releases/3.10.0.json";

export const REPO_SLUG = "Tzimtzum414/PowlShaw";
export const GITHUB_RELEASES_API = `https://api.github.com/repos/${REPO_SLUG}/releases?per_page=10`;
export const GITHUB_RELEASES_ATOM = `https://github.com/${REPO_SLUG}/releases.atom`;
export const LATEST_RELEASE_PAGE_URL = `https://github.com/${REPO_SLUG}/releases/latest`;
const DOWNLOAD_ROOT = `https://github.com/${REPO_SLUG}/releases/download`;
const RELEASE_CDN_ORIGINS = new Set([
  "https://release-assets.githubusercontent.com",
  "https://objects.githubusercontent.com",
]);
const CACHE_TTL_MS = 5 * 60 * 1000;
const PUBLIC_REFRESH_COOLDOWN_MS = 60_000;
const MAX_CHECKSUM_BYTES = 64 * 1024;
const CHECKSUM_FILE = "SHA256SUMS.txt";
const CHECKSUM_LINE_RE = /^([a-f0-9]{64})  ([A-Za-z0-9._-]+)$/;
const MISSING_TAG_CACHE_TTL_MS = 60 * 1000;
const MAX_MISSING_TAG_CACHE_ENTRIES = 128;

export const APP_TAG_RE = /^app-v(\d+\.\d+\.\d+)$/;
export const SAFE_ASSET_FILENAME_RE = /^[A-Za-z0-9._-]+\.(?:apk|ipa|exe|zip|deb)$/;

const ANDROID_ARM64_SUFFIX = "-android-arm64-release.apk";
const PLATFORM_SUFFIXES = {
  android: "-android-release.apk",
  ios: "-ios-unsigned.ipa",
  windows: "-windows-x64-setup.exe",
  "macos-arm64": "-macos-arm64.zip",
  "macos-x64": "-macos-x64.zip",
  linux: "-linux-amd64.deb",
} as const;

export type AppDownloadPlatform = keyof typeof PLATFORM_SUFFIXES;
export const APP_DOWNLOAD_PLATFORMS = Object.keys(
  PLATFORM_SUFFIXES,
) as readonly AppDownloadPlatform[];

export interface AppPlatformAssetInfo {
  readonly fileName: string;
  readonly url: string;
  readonly directUrl: string;
  readonly byteSize: number | null;
  readonly sha256: string | null;
}

export interface AppDownloadResolution extends AppPlatformAssetInfo {
  readonly relayUrl: string;
  readonly delivery: "github-direct" | "relay" | "r2";
}

export interface AppVersionPayload {
  readonly latestVersion: string;
  readonly tagName: string;
  readonly title: string;
  readonly notesSummary: readonly string[];
  readonly releaseUrl: string;
  readonly androidApkUrl: string | null;
  readonly iosIpaUrl: string | null;
  readonly directAndroidApkUrl: string | null;
  readonly directIosIpaUrl: string | null;
  readonly androidApkSizeBytes?: number | null;
  readonly iosIpaSizeBytes?: number | null;
  readonly platformAssets?: Partial<Record<AppDownloadPlatform, AppPlatformAssetInfo>>;
  readonly publishedAt: string | null;
  readonly source: "github" | "atom" | "fallback";
}

export interface TaggedAssetTarget {
  readonly url: string;
  readonly fileName: string;
  readonly byteSize: number | null;
  readonly fingerprint: string | null;
  readonly sha256: string | null;
}

interface GitHubReleaseAsset {
  readonly id?: number;
  readonly state?: string;
  readonly name?: string;
  readonly size?: number;
  readonly updated_at?: string;
  readonly browser_download_url?: string;
}

interface GitHubReleaseItem {
  readonly tag_name?: string;
  readonly name?: string;
  readonly body?: string;
  readonly html_url?: string;
  readonly draft?: boolean;
  readonly prerelease?: boolean;
  readonly published_at?: string;
  readonly assets?: readonly GitHubReleaseAsset[];
}

export function buildDirectDownloadPath(tagName: string, platform: AppDownloadPlatform): string {
  return `/api/app/download/${encodeURIComponent(tagName)}/${platform}`;
}

export function resolveCanonicalDirectOrigin(requestUrl: string): string {
  let reqOrigin: URL;
  try {
    reqOrigin = new URL(requestUrl);
  } catch {
    return "https://powlshaw.com";
  }
  if (!reqOrigin.hostname.toLowerCase().endsWith(".vercel.app")) {
    return reqOrigin.origin;
  }
  const configured = process.env["NEXT_PUBLIC_SITE_URL"]?.trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === "https:" && !parsed.hostname.toLowerCase().endsWith(".vercel.app")) {
        return parsed.origin;
      }
    } catch {
      // Fall back to request origin when NEXT_PUBLIC_SITE_URL is malformed.
    }
  }
  return reqOrigin.origin;
}

export function sanitizeFingerprint(raw: string): string | null {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]+/g, "").slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

function buildGithubAssetFingerprint(asset: GitHubReleaseAsset | undefined): string | null {
  if (!asset) return null;
  const parts: string[] = [];
  if (typeof asset.id === "number" && Number.isSafeInteger(asset.id) && asset.id > 0) {
    parts.push(`gh${asset.id}`);
  }
  if (typeof asset.size === "number" && Number.isSafeInteger(asset.size) && asset.size > 0) {
    parts.push(`s${asset.size}`);
  }
  if (typeof asset.updated_at === "string" && asset.updated_at.trim().length > 0) {
    const epoch = Date.parse(asset.updated_at);
    if (Number.isFinite(epoch) && epoch > 0) {
      parts.push(`t${Math.floor(epoch / 1000)}`);
    }
  }
  return parts.length > 0 ? sanitizeFingerprint(parts.join("-")) : null;
}

function validAssetByteSize(asset: GitHubReleaseAsset | undefined): number | null {
  if (!asset || typeof asset.size !== "number") return null;
  return Number.isSafeInteger(asset.size) && asset.size > 0 ? asset.size : null;
}

export function canonicalAssetFileName(
  tagName: string,
  platform: AppDownloadPlatform,
): string | null {
  const match = APP_TAG_RE.exec(tagName);
  if (!match?.[1]) return null;
  return `PowlShaw-v${match[1]}${PLATFORM_SUFFIXES[platform]}`;
}

export function safeGithubReleaseUrl(url: string | undefined): string | null {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  const base = `https://github.com/${REPO_SLUG}/releases`;
  if (trimmed === base || trimmed === LATEST_RELEASE_PAGE_URL) return trimmed;
  const prefix = `${base}/tag/`;
  return trimmed.startsWith(prefix) && APP_TAG_RE.test(trimmed.slice(prefix.length))
    ? trimmed
    : null;
}

export function safeTaggedAssetDownloadUrl(
  tagName: string,
  url: string | undefined,
): string | null {
  if (!APP_TAG_RE.test(tagName) || typeof url !== "string") return null;
  const prefix = `${DOWNLOAD_ROOT}/${tagName}/`;
  if (!url.startsWith(prefix) || !SAFE_ASSET_FILENAME_RE.test(url.slice(prefix.length))) {
    return null;
  }
  return url;
}

/** Start at the pinned repository. Only GitHub's release CDN may receive a second request. */
export async function fetchReleaseFile(
  tagName: string,
  fileName: string,
  init: Pick<RequestInit, "headers" | "method" | "signal">,
): Promise<Response> {
  const url = `${DOWNLOAD_ROOT}/${tagName}/${fileName}`;
  const valid =
    fileName === CHECKSUM_FILE
      ? APP_TAG_RE.test(tagName)
      : safeTaggedAssetDownloadUrl(tagName, url) !== null;
  if (!valid) throw new Error("invalid_release_file");

  const options: RequestInit = { ...init, cache: "no-store", credentials: "omit" };
  const first = await fetch(url, { ...options, redirect: "manual" });
  if (![301, 302, 303, 307, 308].includes(first.status)) return first;

  void first.body?.cancel().catch(() => undefined);
  const location = first.headers.get("location");
  if (!location) throw new Error("missing_release_redirect");
  const cdn = new URL(location);
  if (
    cdn.protocol !== "https:" ||
    !RELEASE_CDN_ORIGINS.has(cdn.origin) ||
    cdn.username ||
    cdn.password
  ) {
    throw new Error("invalid_release_redirect");
  }
  return fetch(cdn.href, { ...options, redirect: "error" });
}

const FALLBACK_PAYLOAD: AppVersionPayload = {
  latestVersion: release.version,
  tagName: `app-v${release.version}`,
  title: `破晓 PowlShaw App v${release.version}`,
  notesSummary: release.highlights,
  releaseUrl: LATEST_RELEASE_PAGE_URL,
  androidApkUrl: null,
  iosIpaUrl: null,
  directAndroidApkUrl: null,
  directIosIpaUrl: null,
  androidApkSizeBytes: null,
  iosIpaSizeBytes: null,
  publishedAt: null,
  source: "fallback",
};

const METADATA_BULLET_RE = /^(?:线上站点|应用包名|Android\s*签名状态|iOS\s*构建状态)[：:]/i;
const HIGHLIGHTS_HEADING_RE =
  /^#{2,4}\s*(?:核心更新亮点|更新亮点|更新内容|更新日志|主要更新|What's Changed)/i;

// Native update_info parses three canonical unsigned 64-bit components.
function isUpdateTag(tag: string): boolean {
  const version = APP_TAG_RE.exec(tag)?.[1];
  return (
    !!version &&
    version
      .split(".")
      .every(
        (part) =>
          part.length <= 20 &&
          (part === "0" || !part.startsWith("0")) &&
          BigInt(part) <= 18446744073709551615n,
      )
  );
}

function compareAppTagSemver(aTag: string, bTag: string): number {
  const a = aTag.slice(5).split(".").map(BigInt);
  const b = bTag.slice(5).split(".").map(BigInt);
  for (let i = 0; i < 3; i += 1) {
    const left = a[i] ?? 0n;
    const right = b[i] ?? 0n;
    if (left !== right) return left > right ? 1 : -1;
  }
  return 0;
}

function cleanBulletText(raw: string): string {
  return raw
    .replace(/^[-*]\s+/, "")
    .replace(/\*\*/g, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

function extractSummaryLines(body: string): readonly string[] {
  const rawLines = body.split(/\r?\n/).map((line) => line.trim());

  // Prefer the dedicated changelog so metadata bullets don't crowd out real updates.
  const sectionIdx = rawLines.findIndex((line) => HIGHLIGHTS_HEADING_RE.test(line));
  if (sectionIdx >= 0) {
    const sectionBullets: string[] = [];
    for (let i = sectionIdx + 1; i < rawLines.length; i += 1) {
      const line = rawLines[i] ?? "";
      if (/^#{1,4}\s+/.test(line)) break;
      if (!/^[-*]\s+/.test(line)) continue;
      const cleaned = cleanBulletText(line);
      if (cleaned && !METADATA_BULLET_RE.test(cleaned)) {
        sectionBullets.push(cleaned);
      }
      if (sectionBullets.length >= 8) break;
    }
    if (sectionBullets.length > 0) return sectionBullets;
  }

  return rawLines
    .filter((line) => /^[-*]\s+/.test(line))
    .map(cleanBulletText)
    .filter((line) => line.length > 0 && !METADATA_BULLET_RE.test(line))
    .slice(0, 8);
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function stripHtmlTags(html: string): string {
  return decodeHtmlEntities(
    html.replace(/<\/?(?:strong|b|em|i|code|a|span)\b[^>]*>/gi, "").replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function extractSummaryLinesFromAtomHtml(rawContent: string): readonly string[] {
  const html = decodeHtmlEntities(rawContent);
  // Scope to highlights section if present in rendered GitHub release HTML.
  const headingMatch =
    /<h[2-4][^>]*>[^<]*(?:核心更新亮点|更新亮点|更新内容|更新日志|主要更新|What's Changed)[^<]*<\/h[2-4]>([\s\S]*?)(?:<h[2-4]\b|$)/i.exec(
      html,
    );
  const scope = headingMatch?.[1] ?? html;
  const bullets: string[] = [];
  const liRe = /<li[^>]*>([\s\S]*?)<\/li>/gi;
  let m: RegExpExecArray | null;
  while ((m = liRe.exec(scope)) !== null) {
    const text = stripHtmlTags(m[1] ?? "").slice(0, 240);
    if (!text || METADATA_BULLET_RE.test(text)) continue;
    bullets.push(text);
    if (bullets.length >= 8) break;
  }
  return bullets;
}

async function fetchLatestFromAtomFeed(): Promise<AppVersionPayload | null> {
  try {
    const res = await fetch(GITHUB_RELEASES_ATOM, {
      redirect: "error",
      headers: {
        accept: "application/atom+xml, application/xml, text/xml",
        "user-agent": "PowlShaw-App-Version-Check",
      },
      signal: AbortSignal.timeout(5000),
      cache: "no-store",
    });
    if (!res.ok) return null;
    const xml = await res.text();
    const entryRe = /<entry>([\s\S]*?)<\/entry>/gi;
    const candidates: Array<{
      tagName: string;
      title: string;
      releaseUrl: string;
      publishedAt: string | null;
      notesSummary: readonly string[];
    }> = [];
    let match: RegExpExecArray | null;
    while ((match = entryRe.exec(xml)) !== null) {
      const entry = match[1] ?? "";
      const linkMatch = /<link[^>]+href="([^"]*\/releases\/tag\/(app-v\d+\.\d+\.\d+))"/i.exec(
        entry,
      );
      const tagName = linkMatch?.[2];
      const href = safeGithubReleaseUrl(linkMatch?.[1]);
      if (!tagName || !isUpdateTag(tagName) || !href) continue;
      const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(entry);
      const updatedMatch = /<updated[^>]*>([\s\S]*?)<\/updated>/i.exec(entry);
      const contentMatch = /<content[^>]*>([\s\S]*?)<\/content>/i.exec(entry);
      candidates.push({
        tagName,
        title: titleMatch?.[1] ? stripHtmlTags(titleMatch[1]) : `破晓 PowlShaw App ${tagName}`,
        releaseUrl: href,
        publishedAt: updatedMatch?.[1]?.trim() || null,
        notesSummary: contentMatch?.[1] ? extractSummaryLinesFromAtomHtml(contentMatch[1]) : [],
      });
    }
    candidates.sort((a, b) => compareAppTagSemver(b.tagName, a.tagName));
    const [best] = candidates;
    if (!best) return null;
    const latestVersion = best.tagName.replace(/^app-v/, "");
    return {
      latestVersion,
      tagName: best.tagName,
      title: best.title,
      notesSummary: best.notesSummary,
      releaseUrl: best.releaseUrl,
      androidApkUrl: null,
      iosIpaUrl: null,
      // Atom describes the release, but does not confirm installer availability.
      directAndroidApkUrl: null,
      directIosIpaUrl: null,
      androidApkSizeBytes: null,
      iosIpaSizeBytes: null,
      publishedAt: best.publishedAt,
      source: "atom",
    };
  } catch {
    return null;
  }
}

type PlatformTargets = Partial<Record<AppDownloadPlatform, Omit<TaggedAssetTarget, "sha256">>>;
type ReleaseChecksums = ReadonlyMap<string, string | null>;

interface CachedTargets {
  readonly release: GitHubReleaseItem;
  readonly at: number;
  readonly assets: PlatformTargets;
  readonly tagName: string;
  readonly hasChecksums: boolean;
  checksums?: Promise<ReleaseChecksums>;
}
interface ReleaseSnapshot {
  readonly releaseOrder?: readonly string[];
  readonly at: number;
  readonly payload: AppVersionPayload;
  readonly targets: Map<string, CachedTargets>;
}

let snapshot: ReleaseSnapshot = { at: 0, payload: FALLBACK_PAYLOAD, targets: new Map() };
let inFlight: Promise<AppVersionPayload> | null = null;
const pendingTags = new Map<string, Promise<CachedTargets | null | undefined>>();
const missingTagCache = new Map<string, number>();
let lastPublicRefreshAt: number | null = null;

export function resetAppReleaseCacheForTests(): void {
  snapshot = { at: 0, payload: FALLBACK_PAYLOAD, targets: new Map() };
  inFlight = null;
  pendingTags.clear();
  missingTagCache.clear();
  lastPublicRefreshAt = null;
}

export async function fetchLatestAppRelease(
  bypassCache: boolean,
  options: { readonly publicRefresh?: boolean } = {},
): Promise<AppVersionPayload> {
  if (bypassCache && options.publicRefresh) {
    if (inFlight) return inFlight;
    const now = Date.now();
    if (lastPublicRefreshAt !== null && now - lastPublicRefreshAt < PUBLIC_REFRESH_COOLDOWN_MS) {
      return snapshot.payload;
    }
    lastPublicRefreshAt = now;
  }
  if (
    !bypassCache &&
    snapshot.payload.source !== "fallback" &&
    Date.now() - snapshot.at < CACHE_TTL_MS
  ) {
    return snapshot.payload;
  }
  if (inFlight) return inFlight;
  const lookup: Promise<AppVersionPayload> = lookupRelease().then((next) => {
    // Publish the manifest and its complete asset set together, only on success.
    if (next && inFlight === lookup) {
      snapshot = next;
      pendingTags.clear();
      for (const tagName of snapshot.targets.keys()) missingTagCache.delete(tagName);
    }
    return next?.payload ?? FALLBACK_PAYLOAD;
  });
  inFlight = lookup;
  try {
    return await lookup;
  } finally {
    if (inFlight === lookup) inFlight = null;
  }
}

function githubApiHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "PowlShaw-App-Version-Check",
  };
  const githubToken = process.env["GITHUB_TOKEN"]?.trim();
  if (githubToken) {
    headers["Authorization"] = `Bearer ${githubToken}`;
  }
  return headers;
}

/** Bound the actual body even when Content-Length is absent or incorrect. */
export async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (!response.body) return null;
  if (Number(response.headers.get("content-length")) > maxBytes) {
    void response.body.cancel().catch(() => undefined);
    return null;
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let offset = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return bytes.subarray(0, offset);
    if (value.byteLength > maxBytes - offset) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    bytes.set(value, offset);
    offset += value.byteLength;
  }
}

async function fetchChecksums(entry: CachedTargets): Promise<ReleaseChecksums> {
  const hashes = new Map<string, string | null>();
  if (!entry.hasChecksums) return hashes;
  try {
    const response = await fetchReleaseFile(entry.tagName, CHECKSUM_FILE, {
      signal: AbortSignal.timeout(4000),
    });
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      return hashes;
    }
    const bytes = await readBoundedBody(response, MAX_CHECKSUM_BYTES);
    if (!bytes) return hashes;
    for (const line of new TextDecoder().decode(bytes).split(/\r?\n/)) {
      const match = CHECKSUM_LINE_RE.exec(line);
      const digest = match?.[1];
      const fileName = match?.[2];
      if (!digest || !fileName) continue;
      const previous = hashes.get(fileName);
      // Conflicting entries cannot identify a single digest for this installer.
      hashes.set(fileName, previous === undefined || previous === digest ? digest : null);
    }
  } catch {
    // Publishing the checksum file can lag the installers. Keep the release usable.
  }
  return hashes;
}

function checksumsFor(entry: CachedTargets): Promise<ReleaseChecksums> {
  // Resolve only the selected tag, sharing one download across its platforms.
  entry.checksums ??= fetchChecksums(entry);
  return entry.checksums;
}

function platformTargets(tag: string, item: GitHubReleaseItem): CachedTargets {
  const assets: PlatformTargets = {};
  let hasChecksums = false;
  const files: readonly GitHubReleaseAsset[] =
    item && !item.draft && !item.prerelease && Array.isArray(item.assets) ? item.assets : [];
  for (const asset of files) {
    if (!asset || (asset.state !== undefined && asset.state !== "uploaded")) continue;
    const byteSize = validAssetByteSize(asset);
    if (asset.size !== undefined && byteSize === null) continue;
    if (asset.name === CHECKSUM_FILE) {
      const expected = `${DOWNLOAD_ROOT}/${tag}/${CHECKSUM_FILE}`;
      if (asset.browser_download_url === expected && (byteSize ?? 0) <= MAX_CHECKSUM_BYTES) {
        hasChecksums = true;
      }
      continue;
    }
    const url = safeTaggedAssetDownloadUrl(tag, asset.browser_download_url);
    if (!url) continue;
    const fileName = url.slice(url.lastIndexOf("/") + 1);
    if (asset.name !== fileName) continue;
    const arm64 = fileName.endsWith(ANDROID_ARM64_SUFFIX);
    const canonicalAndroid = fileName.endsWith(PLATFORM_SUFFIXES.android);
    const platform = arm64
      ? "android"
      : (APP_DOWNLOAD_PLATFORMS.find((key) => fileName.endsWith(PLATFORM_SUFFIXES[key])) ??
        (fileName.endsWith(".apk") ? "android" : fileName.endsWith(".ipa") ? "ios" : undefined));
    if (!platform) continue;
    const existing = assets[platform];
    if (existing) {
      const upgradeAndroid =
        platform === "android" &&
        (arm64 || (canonicalAndroid && !existing.fileName.endsWith(ANDROID_ARM64_SUFFIX)));
      if (!upgradeAndroid) continue;
    }
    assets[platform] = {
      url,
      fileName,
      byteSize,
      fingerprint: buildGithubAssetFingerprint(asset),
    };
  }
  return { at: Date.now(), assets, tagName: tag, hasChecksums, release: item };
}

async function buildPlatformAssets(
  entry: CachedTargets,
): Promise<Partial<Record<AppDownloadPlatform, AppPlatformAssetInfo>>> {
  const hashes = await checksumsFor(entry);
  const result: Partial<Record<AppDownloadPlatform, AppPlatformAssetInfo>> = {};
  for (const platform of APP_DOWNLOAD_PLATFORMS) {
    const asset = entry.assets[platform];
    if (!asset) continue;
    result[platform] = {
      fileName: asset.fileName,
      url: asset.url,
      directUrl: buildDirectDownloadPath(entry.tagName, platform),
      byteSize: asset.byteSize,
      sha256: hashes.get(asset.fileName) ?? null,
    };
  }
  return result;
}

async function manifestFor(entry: CachedTargets): Promise<AppVersionPayload> {
  const match = entry.release;
  const platformAssets = await buildPlatformAssets(entry);
  const { android, ios } = platformAssets;
  return {
    latestVersion: entry.tagName.replace(/^app-v/, ""),
    tagName: entry.tagName,
    title: match.name?.trim() || `破晓 PowlShaw App ${entry.tagName}`,
    notesSummary: typeof match.body === "string" ? extractSummaryLines(match.body) : [],
    releaseUrl: safeGithubReleaseUrl(match.html_url) ?? LATEST_RELEASE_PAGE_URL,
    androidApkUrl: android?.url ?? null,
    iosIpaUrl: ios?.url ?? null,
    directAndroidApkUrl: android?.directUrl ?? null,
    directIosIpaUrl: ios?.directUrl ?? null,
    androidApkSizeBytes: android?.byteSize ?? null,
    iosIpaSizeBytes: ios?.byteSize ?? null,
    platformAssets,
    publishedAt: match.published_at ?? null,
    source: "github",
  };
}

// During a staged release, never advertise a version with another tag's bytes.
// Older clients without a platform parameter need a complete release if available.
export async function fetchInstallableRelease(
  platform: AppDownloadPlatform | undefined,
  fresh = false,
): Promise<AppVersionPayload> {
  const latest = await fetchLatestAppRelease(fresh, { publicRefresh: fresh });
  if (latest.source !== "github" || latest !== snapshot.payload) return latest;
  for (const tag of snapshot.releaseOrder ?? []) {
    const entry = snapshot.targets.get(tag);
    if (!entry) continue;
    const available = platform
      ? entry.assets[platform]
      : APP_DOWNLOAD_PLATFORMS.every((key) => entry.assets[key]);
    if (available) return tag === latest.tagName ? latest : manifestFor(entry);
  }
  return platform ? FALLBACK_PAYLOAD : latest;
}

async function lookupRelease(): Promise<ReleaseSnapshot | null> {
  try {
    const res = await fetch(GITHUB_RELEASES_API, {
      redirect: "error",
      headers: githubApiHeaders(),
      signal: AbortSignal.timeout(5000),
      cache: "no-store",
    });
    if (res.ok) {
      const items = (await res.json()) as unknown;
      if (Array.isArray(items)) {
        const valid = (items as GitHubReleaseItem[]).filter(
          (item): item is GitHubReleaseItem & { readonly tag_name: string } =>
            Boolean(
              item &&
              !item.draft &&
              !item.prerelease &&
              typeof item.tag_name === "string" &&
              isUpdateTag(item.tag_name),
            ),
        );
        valid.sort((a, b) => {
          const semverDiff = compareAppTagSemver(b.tag_name, a.tag_name);
          if (semverDiff !== 0) return semverDiff;
          return (b.published_at ?? "").localeCompare(a.published_at ?? "");
        });
        const at = Date.now();
        const targets = new Map<string, CachedTargets>();
        // Record known absences as well as downloads. A withdrawn platform must
        // not fall through to an older exact-tag fingerprint or a guessed URL.
        for (const item of valid) {
          targets.set(item.tag_name, platformTargets(item.tag_name, item));
        }
        for (const match of valid) {
          const entry = targets.get(match.tag_name);
          if (!entry || Object.keys(entry.assets).length === 0) continue;
          const payload = await manifestFor(entry);
          return { at, payload, targets, releaseOrder: [...targets.keys()] };
        }
        return { at, payload: FALLBACK_PAYLOAD, targets };
      }
    }
  } catch {
    // Fall through to rate-limit-free public Atom feed below
  }

  const payload = await fetchLatestFromAtomFeed();
  return payload ? { at: Date.now(), payload, targets: new Map() } : null;
}

async function targetForPlatform(
  entry: CachedTargets,
  platform: AppDownloadPlatform,
): Promise<TaggedAssetTarget | null> {
  const asset = entry.assets[platform];
  if (!asset) return null;
  const hashes = await checksumsFor(entry);
  return { ...asset, sha256: hashes.get(asset.fileName) ?? null };
}

export async function resolveTaggedAssetTarget(
  tagName: string,
  platform: AppDownloadPlatform,
): Promise<TaggedAssetTarget | null> {
  if (!APP_TAG_RE.test(tagName)) return null;
  const current = snapshot;
  const entry = current.targets.get(tagName);
  if (entry && Date.now() - entry.at < CACHE_TTL_MS) return targetForPlatform(entry, platform);
  const missingAt = missingTagCache.get(tagName);
  if (missingAt !== undefined) {
    if (Date.now() - missingAt < MISSING_TAG_CACHE_TTL_MS) return null;
    missingTagCache.delete(tagName);
  }

  // All platforms belong to the same upstream response. Share the request
  // until a new release snapshot supersedes this one.
  const lookup = pendingTags.get(tagName) ?? lookupTaggedAssets(tagName, current);
  pendingTags.set(tagName, lookup);
  let assets: CachedTargets | null | undefined;
  try {
    assets = await lookup;
  } finally {
    if (pendingTags.get(tagName) === lookup) pendingTags.delete(tagName);
  }
  const newer = snapshot.targets.get(tagName);
  if (newer && newer !== entry && Date.now() - newer.at < CACHE_TTL_MS) {
    return targetForPlatform(newer, platform);
  }
  if (assets === null) return null;
  if (assets) return targetForPlatform(assets, platform);

  const canonical = canonicalAssetFileName(tagName, platform);
  if (!canonical) return null;
  return {
    url: `${DOWNLOAD_ROOT}/${tagName}/${canonical}`,
    fileName: canonical,
    byteSize: null,
    fingerprint: null,
    sha256: null,
  };
}

async function lookupTaggedAssets(
  tagName: string,
  current: ReleaseSnapshot,
): Promise<CachedTargets | null | undefined> {
  // Try exact tag lookup on GitHub Releases API to support custom asset filenames & fingerprinting.
  try {
    const tagApiUrl = `https://api.github.com/repos/${REPO_SLUG}/releases/tags/${encodeURIComponent(tagName)}`;
    const res = await fetch(tagApiUrl, {
      redirect: "error",
      headers: githubApiHeaders(),
      signal: AbortSignal.timeout(4500),
      cache: "no-store",
    });
    if (res.ok) {
      const item = (await res.json()) as GitHubReleaseItem;
      if (item?.tag_name !== undefined && item.tag_name !== tagName) return null;
      const assets = platformTargets(tagName, item);
      if (current === snapshot) {
        missingTagCache.delete(tagName);
        current.targets.set(tagName, assets);
      }
      return assets;
    } else if (res.status === 404) {
      if (current !== snapshot) return null;
      if (missingTagCache.size >= MAX_MISSING_TAG_CACHE_ENTRIES && !missingTagCache.has(tagName)) {
        const oldest = missingTagCache.keys().next().value;
        if (typeof oldest === "string") missingTagCache.delete(oldest);
      }
      missingTagCache.set(tagName, Date.now());
      return null;
    }
  } catch {
    // Fall back to a canonical URL only when the API could not confirm availability.
  }

  return undefined;
}
