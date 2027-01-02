export type ReaderPlatform = "android" | "windows" | "ios" | "macos" | "linux";

function origin(platform: ReaderPlatform) {
  return platform === "android" || platform === "windows"
    ? "http://psreader.localhost"
    : "psreader://localhost";
}

/** Only logical, decoded package paths. No schemes, encoded separators or dot segments. */
export function isReaderResource(path: string) {
  return (
    path.length <= 2048 &&
    path
      .split("/")
      .every(
        (part) =>
          part !== "." &&
          part !== ".." &&
          /^[\p{L}\p{M}\p{N}_.()-][\p{L}\p{M}\p{N}_.() -]*$/u.test(part),
      )
  );
}

export function isReaderIdentifier(value: string) {
  return /^[\p{L}\p{M}\p{N}_.:-]{1,256}$/u.test(value);
}

/** A local ID or a decoded package path#ID. This is inert metadata, never a navigable URL.
 * Resolve parent steps only against a known spine document, never against the host page. */
export function resolveReaderTarget(href: string, documentPath?: string): string | undefined {
  const hash = href.indexOf("#");
  if (hash < 0 || href.length > 32768) return;
  try {
    const id = decodeURIComponent(href.slice(hash + 1));
    if (!isReaderIdentifier(id)) return;
    if (hash === 0) return id;
    if (documentPath !== undefined && !isReaderResource(documentPath)) return;

    const parts = documentPath?.split("/").slice(0, -1) ?? [];
    const relative = href.slice(0, hash).split("/");
    if (relative.at(-1) === "." || relative.at(-1) === "..") return;
    for (const segment of relative) {
      if (segment === ".") continue;
      if (segment === "..") {
        if (!parts.length) return;
        parts.pop();
        continue;
      }
      const decoded = decodeURIComponent(segment);
      if (decoded.includes("/") || !isReaderResource(decoded)) return;
      parts.push(decoded);
    }
    const path = parts.join("/");
    if (!isReaderResource(path)) return;
    return path === documentPath ? id : path + "#" + id;
  } catch {
    // Malformed percent escapes cannot name an entry.
    return;
  }
}

export function readerResourceUrl(platform: ReaderPlatform, sessionId: string, resource: string) {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(sessionId) || !isReaderResource(resource))
    throw new TypeError("Invalid reader session or resource");
  return (
    origin(platform) +
    "/v3/" +
    sessionId +
    "/" +
    resource.split("/").map(encodeURIComponent).join("/")
  );
}
export function readerCsp(platform: ReaderPlatform) {
  const source = origin(platform);
  return [
    "default-src 'none'",
    "script-src 'none'",
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "img-src " + source,
    "font-src " + source,
    "style-src 'unsafe-inline'",
  ].join("; ");
}
