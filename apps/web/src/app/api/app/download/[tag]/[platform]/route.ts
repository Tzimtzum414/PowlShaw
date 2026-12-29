import { createHash } from "node:crypto";
import { burstLimit } from "../../../../../../server/http/burst";
import { connection, NextResponse } from "next/server";
import {
  APP_DOWNLOAD_PLATFORMS,
  APP_TAG_RE,
  SAFE_ASSET_FILENAME_RE,
  buildDirectDownloadPath,
  fetchInstallableRelease,
  fetchReleaseFile,
  readBoundedBody,
  resolveCanonicalDirectOrigin,
  resolveTaggedAssetTarget,
  safeTaggedAssetDownloadUrl,
  sanitizeFingerprint,
  type AppDownloadPlatform,
  type AppDownloadResolution,
  type TaggedAssetTarget,
} from "../../../../../../lib/server/app-release";
import { getStorageProvider, type StorageProvider } from "../../../../../../server/storage";

/** Allow slow cellular relays to finish within the function timeout. */
export const maxDuration = 120;

const MAX_BINARY_BYTES = 96 * 1024 * 1024;
/** Larger assets bypass R2 and download directly from GitHub unless relay is requested. */
function mirrorLimit(platform: AppDownloadPlatform) {
  // ARM64 builds exceed 32 MiB. Keep large desktop and universal packages off the function.
  return (platform === "android" ? 48 : 32) * 1024 * 1024;
}
const R2_DOWNLOAD_URL_TTL_SECONDS = 15 * 60;
const RELAY_CONNECT_TIMEOUT_MS = 15_000;
const RELAY_HEAD_TIMEOUT_MS = 10_000;
const MIRROR_TRANSFER_TIMEOUT_MS = 45_000;

const SAFE_RANGE_RE = /^bytes=(?:(\d+)-(\d*)|-(\d+))$/;
const VALID_CONTENT_RANGE_RE = /^bytes (\d+)-(\d+)\/(\d+)$/;
const ALLOWED_BINARY_MIME_TYPES = new Set([
  "application/octet-stream",
  "application/vnd.android.package-archive",
  "application/zip",
  "application/x-ios-app",
  "application/x-msdownload",
  "application/vnd.microsoft.portable-executable",
  "application/x-dosexec",
  "application/vnd.debian.binary-package",
  "application/x-debian-package",
  "binary/octet-stream",
]);

const PLATFORM_CONTENT_TYPES: Record<AppDownloadPlatform, string> = {
  android: "application/vnd.android.package-archive",
  ios: "application/octet-stream",
  windows: "application/x-msdownload",
  "macos-arm64": "application/zip",
  "macos-x64": "application/zip",
  linux: "application/vnd.debian.binary-package",
};

interface ParsedByteRange {
  readonly kind: "explicit" | "suffix";
  readonly start: number;
  readonly end: number | null;
  readonly suffixLength: number;
}

interface MirroredAsset {
  readonly key: string;
  readonly byteSize: number;
}

const mirroredAssets = new Map<string, MirroredAsset & { expires: number }>();
function rememberMirror(asset: MirroredAsset) {
  if (mirroredAssets.size >= 64) {
    const oldest = mirroredAssets.keys().next().value;
    if (oldest) mirroredAssets.delete(oldest);
  }
  mirroredAssets.set(asset.key, { ...asset, expires: Date.now() + 300_000 });
}
const inFlightMirrors = new Map<string, Promise<MirroredAsset | null>>();

function parseRequestedRange(raw: string | undefined, maxBytes: number): ParsedByteRange | null {
  if (!raw) return null;
  const match = SAFE_RANGE_RE.exec(raw);
  if (!match) return null;
  if (match[3] !== undefined) {
    const suffixLength = Number.parseInt(match[3], 10);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0 || suffixLength > maxBytes) {
      return null;
    }
    return { kind: "suffix", start: 0, end: null, suffixLength };
  }
  const start = Number.parseInt(match[1] ?? "", 10);
  const end = match[2] ? Number.parseInt(match[2], 10) : null;
  if (!Number.isSafeInteger(start) || start < 0 || start >= maxBytes) return null;
  if (end !== null && (!Number.isSafeInteger(end) || end < start || end >= maxBytes)) {
    return null;
  }
  return { kind: "explicit", start, end, suffixLength: 0 };
}

function isValidContentRange(
  header: string | null,
  contentLength: number,
  requested: ParsedByteRange | null,
): boolean {
  if (!header || !requested) return false;
  const match = VALID_CONTENT_RANGE_RE.exec(header);
  if (!match) return false;
  const start = Number.parseInt(match[1] ?? "", 10);
  const end = Number.parseInt(match[2] ?? "", 10);
  const total = Number.parseInt(match[3] ?? "", 10);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    total <= 0 ||
    total > MAX_BINARY_BYTES ||
    start < 0 ||
    end < start ||
    end >= total ||
    end - start + 1 !== contentLength
  ) {
    return false;
  }
  if (requested.kind === "explicit") {
    if (start !== requested.start) return false;
    if (requested.end !== null && end > requested.end) return false;
    return true;
  }
  return end === total - 1 && contentLength === Math.min(total, requested.suffixLength);
}

function parsePlatform(raw: string): AppDownloadPlatform | null {
  const lowered = raw.trim().toLowerCase();
  return APP_DOWNLOAD_PLATFORMS.find((platform) => platform === lowered) ?? null;
}

function contentTypeForPlatform(platform: AppDownloadPlatform): string {
  return PLATFORM_CONTENT_TYPES[platform];
}

function contentDispositionForFile(fileName: string): string | null {
  if (!SAFE_ASSET_FILENAME_RE.test(fileName)) return null;
  return `attachment; filename="${fileName}"`;
}

function parsePositiveLength(raw: string | null, maxBytes: number): number | null {
  const trimmed = raw?.trim() ?? "";
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > maxBytes) return null;
  return parsed;
}

function hasAllowedBinaryMime(headers: Headers): boolean {
  const mime = (headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return ALLOWED_BINARY_MIME_TYPES.has(mime);
}

function packageMagic(platform: AppDownloadPlatform): string {
  if (platform === "windows") return "MZ";
  if (platform === "linux") return "!<arch>\n";
  return "PK\x03\x04";
}

function isValidPlatformPackageMagic(platform: AppDownloadPlatform, bytes: Uint8Array): boolean {
  const magic = packageMagic(platform);
  for (let i = 0; i < magic.length; i += 1) {
    if (bytes[i] !== magic.charCodeAt(i)) return false;
  }
  return true;
}

/** Replay the signature bytes and cap the actual stream, including resumed ranges. */
async function validatedRelayStream(
  platform: AppDownloadPlatform,
  body: ReadableStream<Uint8Array>,
  length: number,
  checkMagic: boolean,
): Promise<ReadableStream<Uint8Array> | null> {
  const reader = body.getReader();
  let remaining = length;
  async function readChunk(): Promise<Uint8Array | null> {
    const { done, value } = await reader.read();
    if (done) {
      if (remaining !== 0) throw new Error("truncated_asset");
      return null;
    }
    if (value.byteLength > remaining) {
      void reader.cancel().catch(() => undefined);
      throw new Error("invalid_asset_size");
    }
    remaining -= value.byteLength;
    return value;
  }

  const chunks: Uint8Array[] = [];
  if (checkMagic) {
    const prefix = new Uint8Array(packageMagic(platform).length);
    let offset = 0;
    try {
      while (offset < prefix.length) {
        const chunk = await readChunk();
        if (!chunk) return null;
        if (!chunk.byteLength) continue;
        chunks.push(chunk);
        prefix.set(chunk.subarray(0, prefix.length - offset), offset);
        offset += chunk.byteLength;
      }
    } catch {
      return null;
    }
    if (!isValidPlatformPackageMagic(platform, prefix)) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
    },
    async pull(controller) {
      const chunk = await readChunk();
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
    cancel(reason: unknown) {
      return reader.cancel(reason);
    },
  });
}

function errorJson(status: number, error: string): NextResponse {
  return NextResponse.json(
    { error },
    {
      status,
      headers: {
        "cache-control": "no-store, max-age=0",
        "x-content-type-options": "nosniff",
      },
    },
  );
}

function resolutionJson(data: AppDownloadResolution): NextResponse {
  return NextResponse.json(data, {
    headers: {
      "cache-control": "private, no-store, max-age=0",
      "x-content-type-options": "nosniff",
    },
  });
}

function tryGetR2Storage(): StorageProvider | null {
  try {
    const provider = getStorageProvider();
    return provider.mode === "r2" ? provider : null;
  } catch {
    return null;
  }
}

function binaryHeaders(range?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "user-agent": "PowlShaw-App-Download-Relay",
    accept: "application/octet-stream, application/vnd.android.package-archive, */*",
  };
  if (range) headers["range"] = range;
  return headers;
}

/**
 * Fetch upstream headers with a bounded connect/response timeout that is cleared as soon
 * as headers arrive, preventing Node/undici `AbortSignal.timeout()` from terminating a
 * slow Mainland China download body stream mid-transfer.
 */
async function fetchWithHeaderTimeout(
  tag: string,
  fileName: string,
  method: "GET" | "HEAD",
  timeoutMs: number,
  range?: string,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchReleaseFile(tag, fileName, {
      method,
      headers: binaryHeaders(range),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function resolveMirrorFingerprint(
  platform: AppDownloadPlatform,
  tag: string,
  target: TaggedAssetTarget,
): Promise<string | null> {
  if (target.fingerprint && target.byteSize !== null) return target.fingerprint;
  try {
    const probe = await fetchWithHeaderTimeout(tag, target.fileName, "HEAD", 6_000);
    if (probe.status !== 200 || !hasAllowedBinaryMime(probe.headers)) return null;
    const byteSize = parsePositiveLength(
      probe.headers.get("content-length"),
      mirrorLimit(platform),
    );
    const etag = sanitizeFingerprint(probe.headers.get("etag") ?? "");
    if (!byteSize || !etag) return null;
    return `etag-${etag}-s${byteSize}`;
  } catch {
    return null;
  }
}

async function ensureR2Mirror(input: {
  readonly storage: StorageProvider;
  readonly tag: string;
  readonly platform: AppDownloadPlatform;
  readonly target: TaggedAssetTarget;
  readonly contentDisposition: string;
  readonly allowPopulate: boolean;
}): Promise<MirroredAsset | null> {
  const { storage, tag, platform, target, allowPopulate } = input;
  if (target.byteSize !== null && target.byteSize > mirrorLimit(platform)) {
    return null;
  }
  const fingerprint = await resolveMirrorFingerprint(platform, tag, target);
  if (!fingerprint) return null;

  const mirrorKey = `app-releases/${tag}/${platform}/${fingerprint}/${target.fileName}`;
  const warm = mirroredAssets.get(mirrorKey);
  if (warm && warm.expires > Date.now()) return warm;

  // Share cold metadata probes too. A HEAD miss must never suppress a concurrent GET upload.
  const requestKey = `${allowPopulate ? "GET" : "HEAD"}:${mirrorKey}`;
  const pending = inFlightMirrors.get(requestKey);
  if (pending) return pending;

  const lookup = (async (): Promise<MirroredAsset | null> => {
    try {
      const existing = await storage.headObject("media", mirrorKey);
      if (existing) {
        if (
          !Number.isSafeInteger(existing.byteSize) ||
          existing.byteSize <= 0 ||
          existing.byteSize > mirrorLimit(platform) ||
          (target.byteSize !== null && target.byteSize !== existing.byteSize)
        ) {
          return null;
        }
        const hit: MirroredAsset = { key: mirrorKey, byteSize: existing.byteSize };
        rememberMirror(hit);
        return hit;
      }
      if (!allowPopulate) return null;

      const upstream = await fetchReleaseFile(tag, target.fileName, {
        method: "GET",
        headers: binaryHeaders(),
        signal: AbortSignal.timeout(MIRROR_TRANSFER_TIMEOUT_MS),
      });
      if (upstream.status !== 200 || !hasAllowedBinaryMime(upstream.headers)) {
        await upstream.body?.cancel().catch(() => undefined);
        return null;
      }
      const declaredLength = parsePositiveLength(
        upstream.headers.get("content-length"),
        mirrorLimit(platform),
      );
      if (
        declaredLength === null ||
        (target.byteSize !== null && target.byteSize !== declaredLength)
      ) {
        await upstream.body?.cancel().catch(() => undefined);
        return null;
      }
      const bytes = await readBoundedBody(upstream, declaredLength);
      if (bytes?.byteLength !== declaredLength || !isValidPlatformPackageMagic(platform, bytes)) {
        return null;
      }
      if (target.sha256 && createHash("sha256").update(bytes).digest("hex") !== target.sha256) {
        return null;
      }
      await storage.putObject("media", mirrorKey, bytes, {
        contentType: contentTypeForPlatform(platform),
        contentLength: bytes.byteLength,
        contentDisposition: input.contentDisposition,
        cacheControl: "public, max-age=86400, immutable",
      });
      const stored: MirroredAsset = { key: mirrorKey, byteSize: bytes.byteLength };
      rememberMirror(stored);
      return stored;
    } catch {
      return null;
    }
  })();

  inFlightMirrors.set(requestKey, lookup);
  try {
    return await lookup;
  } finally {
    if (inFlightMirrors.get(requestKey) === lookup) {
      inFlightMirrors.delete(requestKey);
    }
  }
}

function throttled(seconds: number) {
  const response = errorJson(429, "rate_limited");
  response.headers.set("Retry-After", String(seconds));
  return response;
}
// Coalesced lookups, HEAD and small partial transfers keep their own budget.
const limitDownloads = burstLimit(120);
const limitRelay = burstLimit(8);
const SMALL_RANGE_BYTES = 1024 * 1024;

function isSmallResume(range: ParsedByteRange | null, size: number | null) {
  if (!range) return false;
  const total = size ?? MAX_BINARY_BYTES;
  const length =
    range.kind === "suffix" ? range.suffixLength : (range.end ?? total - 1) - range.start + 1;
  return length > 0 && length < total && length <= SMALL_RANGE_BYTES;
}

async function handleDownload(
  request: Request,
  context: { params: Promise<{ tag: string; platform: string }> },
  isHead: boolean,
): Promise<Response> {
  const { tag: rawTag, platform: rawPlatform } = await context.params;
  const platform = parsePlatform(rawPlatform);
  if (!platform) return errorJson(400, "invalid_platform");

  const reqUrl = new URL(request.url);
  const relayMode = reqUrl.searchParams.get("relay") === "1";
  const resolveJson = !isHead && reqUrl.searchParams.get("resolve") === "1";
  const canonicalOrigin = resolveCanonicalDirectOrigin(request.url);

  const tag = rawTag.trim();
  if (tag === "latest") {
    const latest = await fetchInstallableRelease(platform);
    if (
      latest.source !== "github" ||
      !latest.platformAssets?.[platform] ||
      !APP_TAG_RE.test(latest.tagName)
    ) {
      return errorJson(503, "release_unavailable");
    }
    const targetUrl = new URL(buildDirectDownloadPath(latest.tagName, platform), canonicalOrigin);
    if (relayMode) targetUrl.searchParams.set("relay", "1");
    if (resolveJson) targetUrl.searchParams.set("resolve", "1");
    return new NextResponse(null, {
      status: 307,
      headers: {
        location: targetUrl.toString(),
        "cache-control": resolveJson
          ? "private, no-store, max-age=0"
          : "public, max-age=60, s-maxage=60, stale-while-revalidate=300",
        "x-content-type-options": "nosniff",
      },
    });
  }

  if (!APP_TAG_RE.test(tag)) {
    return errorJson(400, "invalid_tag");
  }

  const incomingRange = request.headers.get("range")?.trim();
  // Direct downloads can resume beyond the relay's own transfer limit.
  const parsedRange = parseRequestedRange(
    incomingRange,
    relayMode ? MAX_BINARY_BYTES : Number.MAX_SAFE_INTEGER,
  );
  if (incomingRange !== undefined && !parsedRange) {
    return errorJson(416, "invalid_range");
  }

  const retry = limitDownloads(request.headers);
  if (retry) return throttled(retry);
  const target = await resolveTaggedAssetTarget(tag, platform);
  if (!target) return errorJson(404, "asset_not_found");

  const assetUrl = safeTaggedAssetDownloadUrl(tag, target.url);
  const contentDisposition = contentDispositionForFile(target.fileName);
  if (!assetUrl || !contentDisposition || !assetUrl.endsWith(`/${target.fileName}`)) {
    return errorJson(404, "asset_not_found");
  }

  const canonicalDirectUrl = new URL(
    buildDirectDownloadPath(tag, platform),
    canonicalOrigin,
  ).toString();
  const canonicalRelayUrl = `${canonicalDirectUrl}?relay=1`;
  const contentType = contentTypeForPlatform(platform);
  const info = {
    directUrl: canonicalDirectUrl,
    relayUrl: canonicalRelayUrl,
    fileName: target.fileName,
    sha256: target.sha256,
  };

  // R2 supplies Content-Length and native Range support without a function body stream.
  const r2Storage =
    !relayMode && (target.byteSize ?? 0) <= mirrorLimit(platform) ? tryGetR2Storage() : null;
  if (r2Storage) {
    const mirrored = await ensureR2Mirror({
      storage: r2Storage,
      tag,
      platform,
      target,
      contentDisposition,
      allowPopulate: !isHead,
    });
    if (mirrored) {
      try {
        if (isHead) {
          if (r2Storage.signHeadUrl) {
            const signedHead = await r2Storage.signHeadUrl(
              "media",
              mirrored.key,
              R2_DOWNLOAD_URL_TTL_SECONDS,
            );
            return new NextResponse(null, {
              status: 307,
              headers: {
                location: signedHead,
                "cache-control": "private, no-store, max-age=0",
                "x-content-type-options": "nosniff",
                "x-powlshaw-download-relay": "r2-presigned",
                "x-powlshaw-asset-bytes": String(mirrored.byteSize),
              },
            });
          }
        } else {
          // Leave Range unsigned so clients can resume their downloads.
          const signedGet = await r2Storage.signGetUrl(
            "media",
            mirrored.key,
            R2_DOWNLOAD_URL_TTL_SECONDS,
            {
              responseContentDisposition: contentDisposition,
              responseContentType: contentType,
            },
          );
          if (resolveJson) {
            return resolutionJson({
              ...info,
              url: signedGet,
              byteSize: mirrored.byteSize,
              delivery: "r2",
            });
          }
          return new NextResponse(null, {
            status: 307,
            headers: {
              location: signedGet,
              "cache-control": "private, no-store, max-age=0",
              "x-content-type-options": "nosniff",
              "x-powlshaw-download-relay": "r2-presigned",
              "x-powlshaw-asset-bytes": String(mirrored.byteSize),
            },
          });
        }
      } catch {
        // Fall back to the release asset if R2 presigning fails.
      }
    }
  }

  const isMobilePlatform = platform === "android" || platform === "ios";
  const oversizedForRelay = target.byteSize !== null && target.byteSize > mirrorLimit(platform);
  const shouldRedirectGithubDirect = !relayMode && (!isMobilePlatform || oversizedForRelay);

  if (resolveJson) {
    let byteSize = target.byteSize;
    if (byteSize === null) {
      try {
        const probe = await fetchWithHeaderTimeout(
          tag,
          target.fileName,
          "HEAD",
          RELAY_HEAD_TIMEOUT_MS,
        );
        if (probe.status === 404) {
          return errorJson(404, "asset_not_found");
        }
        if (probe.status === 200 && hasAllowedBinaryMime(probe.headers)) {
          byteSize = parsePositiveLength(
            probe.headers.get("content-length"),
            Number.MAX_SAFE_INTEGER,
          );
        }
      } catch {
        // Keep the download available even when the size probe fails.
      }
    }
    const directGithub =
      !relayMode && (!isMobilePlatform || (byteSize ?? 0) > mirrorLimit(platform));
    return resolutionJson({
      ...info,
      url: relayMode ? canonicalRelayUrl : directGithub ? assetUrl : canonicalDirectUrl,
      byteSize,
      delivery: directGithub ? "github-direct" : "relay",
    });
  }

  if (shouldRedirectGithubDirect) {
    return new NextResponse(null, {
      status: 307,
      headers: {
        location: assetUrl,
        "cache-control": "public, max-age=300, s-maxage=1800",
        "x-content-type-options": "nosniff",
        "x-powlshaw-download-relay": "github-direct",
      },
    });
  }

  if (target.byteSize !== null && target.byteSize > MAX_BINARY_BYTES) {
    return errorJson(502, "invalid_asset_size");
  }
  const smallResume = isSmallResume(parsedRange, target.byteSize);
  if (!isHead && !smallResume) {
    const delay = limitRelay(request.headers);
    if (delay) return throttled(delay);
  }
  const hasRange = parsedRange !== null;
  let upstream: Response;
  try {
    upstream = await fetchWithHeaderTimeout(
      tag,
      target.fileName,
      isHead ? "HEAD" : "GET",
      isHead ? RELAY_HEAD_TIMEOUT_MS : RELAY_CONNECT_TIMEOUT_MS,
      incomingRange,
    );
  } catch {
    return errorJson(502, "upstream_unreachable");
  }

  if (upstream.status === 404) {
    await upstream.body?.cancel().catch(() => undefined);
    return errorJson(404, "asset_not_found");
  }
  if (upstream.status === 416 && hasRange) {
    await upstream.body?.cancel().catch(() => undefined);
    return errorJson(416, "range_not_satisfiable");
  }
  const isPartial = upstream.status === 206;
  if (upstream.status !== 200 && !(hasRange && isPartial)) {
    await upstream.body?.cancel().catch(() => undefined);
    return errorJson(502, "upstream_error");
  }

  if (!hasAllowedBinaryMime(upstream.headers)) {
    await upstream.body?.cancel().catch(() => undefined);
    return errorJson(502, "unexpected_upstream_content");
  }

  const parsedLength = parsePositiveLength(
    upstream.headers.get("content-length"),
    MAX_BINARY_BYTES,
  );
  if (parsedLength === null) {
    await upstream.body?.cancel().catch(() => undefined);
    return errorJson(502, "invalid_asset_size");
  }

  const contentRange = upstream.headers.get("content-range")?.trim() ?? null;
  if (isPartial && !isValidContentRange(contentRange, parsedLength, parsedRange)) {
    await upstream.body?.cancel().catch(() => undefined);
    return errorJson(502, "invalid_content_range");
  }

  // The upstream can ignore Range or have a different size from the release metadata.
  if (!isHead && smallResume) {
    const actualTotal = isPartial ? Number(contentRange!.split("/")[1]) : parsedLength;
    if (parsedLength >= actualTotal || parsedLength > SMALL_RANGE_BYTES) {
      const delay = limitRelay(request.headers);
      if (delay) {
        await upstream.body?.cancel().catch(() => undefined);
        return throttled(delay);
      }
    }
  }

  const headers = new Headers({
    "content-type": contentType,
    "content-disposition": contentDisposition,
    "x-content-type-options": "nosniff",
    "accept-ranges": "bytes",
    vary: "Range",
    "cache-control": isPartial
      ? "public, max-age=300"
      : "public, max-age=86400, s-maxage=604800, immutable",
    "x-powlshaw-download-relay": "direct",
    "x-powlshaw-asset-bytes": String(parsedLength),
  });
  if (!isPartial) {
    headers.set("cdn-cache-control", "public, max-age=604800");
  }
  headers.set("content-length", String(parsedLength));
  if (isPartial && contentRange) {
    headers.set("content-range", contentRange);
  }
  const etag = upstream.headers.get("etag");
  if (etag) {
    headers.set("etag", etag);
  }

  let body: ReadableStream<Uint8Array> | null = null;
  if (!isHead) {
    if (!upstream.body) return errorJson(502, "unexpected_upstream_content");
    // A resume or short range probe can omit part or all of the signature.
    const checkMagic =
      !isPartial ||
      (/^bytes 0+-/.test(contentRange ?? "") && parsedLength >= packageMagic(platform).length);
    body = await validatedRelayStream(platform, upstream.body, parsedLength, checkMagic);
    if (!body) return errorJson(502, "unexpected_upstream_content");
  }
  return new NextResponse(body, {
    status: isPartial ? 206 : 200,
    headers,
  });
}

export async function GET(
  request: Request,
  context: { params: Promise<{ tag: string; platform: string }> },
): Promise<Response> {
  await connection();
  return handleDownload(request, context, false);
}

export async function HEAD(
  request: Request,
  context: { params: Promise<{ tag: string; platform: string }> },
): Promise<Response> {
  await connection();
  return handleDownload(request, context, true);
}
