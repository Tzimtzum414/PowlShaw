// The bundle generator prepends a public release snapshot, never user data or credentials.
const names = {
  android: "Android ARM64",
  windows: "Windows x64",
  ios: "iOS",
  linux: "Linux amd64",
  "macos-arm64": "macOS Apple 芯片",
  "macos-x64": "macOS Intel",
};
const mime = {
  android: "application/vnd.android.package-archive",
  ios: "application/octet-stream",
  windows: "application/octet-stream",
  linux: "application/vnd.debian.binary-package",
  "macos-arm64": "application/zip",
  "macos-x64": "application/zip",
};
const origin = "https://powlshaw.com";
const policy =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const security = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": policy,
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex",
};
function answer(req, body, type, status = 200, extra = {}) {
  return new Response(req.method === "HEAD" ? null : body, {
    status,
    headers: { ...security, "Content-Type": type, "Cache-Control": "private, no-store", ...extra },
  });
}
function unavailable(req) {
  return answer(req, '{"error":"service_unavailable"}', "application/json", 503, {
    "Retry-After": "900",
  });
}
async function download(req, asset, key, send) {
  const range = req.headers.get("range");
  const headers = { "Accept-Encoding": "identity", "User-Agent": "PowlShaw-Release-Mirror" };
  if (range) {
    if (!/^bytes=(?:\d{1,12}-\d{0,12}|-\d{1,12})$/.test(range))
      return answer(req, null, "text/plain", 416, { "Content-Range": "bytes */" + asset.byteSize });
    headers.Range = range;
  }
  const init = { method: req.method, headers, redirect: "manual" };
  let upstream = await send(asset.url, init);
  if ([301, 302, 303, 307, 308].includes(upstream.status)) {
    const u = new URL(upstream.headers.get("location"));
    if (
      ![
        "https://release-assets.githubusercontent.com",
        "https://objects.githubusercontent.com",
      ].includes(u.origin) ||
      u.username ||
      u.password
    )
      return unavailable(req);
    await upstream.body?.cancel();
    upstream = await send(u.href, init);
  }
  const size = Number(upstream.headers.get("content-length"));
  const cr = upstream.headers.get("content-range");
  if (upstream.status === 416)
    return answer(req, null, "text/plain", 416, { "Content-Range": "bytes */" + asset.byteSize });
  if (upstream.status === 206) {
    const match = cr?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
    if (
      !range ||
      !match ||
      Number(match[3]) !== asset.byteSize ||
      Number(match[2]) >= asset.byteSize ||
      Number(match[2]) - Number(match[1]) + 1 !== size
    )
      return unavailable(req);
  } else if (upstream.status !== 200 || size !== asset.byteSize || range) return unavailable(req);
  return answer(req, upstream.body, mime[key], upstream.status, {
    "Content-Disposition": 'attachment; filename="' + asset.fileName + '"',
    "Content-Length": String(size),
    "Accept-Ranges": "bytes",
    ...(cr ? { "Content-Range": cr } : {}),
    ETag: '"' + asset.sha256 + '"',
  });
}

// Only hashes in the signed-off public release manifest are addressable.
// R2 checks the entire stream before committing. Never buffer an APK in the isolate.
const filling = new Map();
const retryAt = new Map();
async function readMirror(req, asset, key, bucket, send) {
  const digest = asset.sha256;
  const objectKey = "installers/" + digest;
  const size = asset.byteSize;
  const range = req.headers.get("range");
  let start = 0,
    end = size - 1;
  if (range !== null) {
    const m = /^bytes=(\d{0,12})-(\d{0,12})$/.exec(range);
    if (!m || (!m[1] && !m[2]))
      return answer(req, null, "text/plain", 416, { "Content-Range": "bytes */" + size });
    if (!m[1]) start = Math.max(0, size - Number(m[2]));
    else {
      start = Number(m[1]);
      if (m[2]) end = Math.min(end, Number(m[2]));
    }
    if (end < start)
      return answer(req, null, "text/plain", 416, { "Content-Range": "bytes */" + size });
  }
  const length = end - start + 1;
  const read = () =>
    req.method === "HEAD"
      ? bucket.head(objectKey)
      : bucket.get(objectKey, range ? { range: { offset: start, length } } : {});
  let file = await read();
  if (!file && req.method === "GET") {
    if (!filling.has(digest)) {
      if ((retryAt.get(digest) ?? 0) > Date.now()) return null;
      retryAt.set(digest, Date.now() + 60000);
      const fill = async () => {
        const full = await download(new Request(origin + asset.directUrl), asset, key, send);
        if (full.status !== 200 || !full.body) throw Error("release_unavailable");
        await bucket.put(objectKey, full.body, {
          sha256: digest,
          onlyIf: { etagDoesNotMatch: "*" },
        });
      };
      filling.set(
        digest,
        fill().finally(() => filling.delete(digest)),
      );
    }
    await filling.get(digest);
    file = await read();
  }
  if (!file || file.size !== size || !file.checksums?.sha256) return null;
  const stored = Array.from(new Uint8Array(file.checksums.sha256), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  if (stored !== digest) return null;
  return answer(req, file.body ?? null, mime[key], range ? 206 : 200, {
    "Content-Disposition": 'attachment; filename="' + asset.fileName + '"',
    "Content-Length": String(length),
    "Accept-Ranges": "bytes",
    ...(range ? { "Content-Range": "bytes " + start + "-" + end + "/" + size } : {}),
    ETag: '"' + digest + '"',
    "X-PowlShaw-Delivery": "r2",
  });
}

// Netlify inserts a newline between the charset tag and its hosting
// comment. React's head hydration treats that whitespace as a text node.
export function headWhitespace() {
  let afterCharset = false;
  return {
    element(tag) {
      afterCharset = tag.tagName === "meta" && tag.hasAttribute("charset");
    },
    comments() {
      afterCharset = false;
    },
    text(chunk) {
      if (afterCharset && /^[\r\n]+$/.test(chunk.text)) chunk.remove();
      if (chunk.lastInTextNode || chunk.text.trim()) afterCharset = false;
    },
  };
}

// One upstream attempt, including non-idempotent requests. No cookies or bearer
// tokens are sent to a redirect target by this Worker.
export async function secondary(req, send, host) {
  if (!/^[a-z0-9-]+\.netlify\.app$/.test(host)) return unavailable(req);
  const u = new URL(req.url);
  u.hostname = host;
  const headers = new Headers(req.headers);
  for (const name of [...headers.keys()]) {
    if (
      /^(?:host$|forwarded$|x-forwarded-|x-real-ip$|x-vercel-|x-nf-|x-ps-internal-|x-middleware-)/i.test(
        name,
      )
    )
      headers.delete(name);
  }
  const immutable =
    /^\/_next\/static\/[a-zA-Z0-9_./-]+\.(?:js|css|woff2|png|svg)$/.test(u.pathname) &&
    ["GET", "HEAD"].includes(req.method) &&
    !u.search;
  if (immutable) {
    headers.delete("authorization");
    headers.delete("cookie");
  }
  const init = {
    method: req.method,
    headers,
    redirect: "manual",
    ...(req.body ? { body: req.body, duplex: "half" } : {}),
  };
  const response = await send(new Request(u, init), {
    cf: immutable
      ? { cacheEverything: true, cacheTtlByStatus: { 200: 86400, "400-599": -1 } }
      : { cacheTtl: -1 },
  });
  if (
    req.method === "GET" &&
    response.status === 200 &&
    response.body &&
    /^text\/html\b/i.test(response.headers.get("content-type") ?? "")
  ) {
    const handler = headWhitespace();
    return new HTMLRewriter()
      .on("head > *", { element: handler.element })
      .on("head", { text: handler.text, comments: handler.comments })
      .transform(response);
  }
  const location = response.headers.get("location");
  if (location && response.status >= 300 && response.status < 400) {
    const next = new URL(location, u);
    if (next.origin === u.origin) {
      next.hostname = "powlshaw.com";
      const copy = new Response(response.body, response);
      copy.headers.set("Location", next.href);
      return copy;
    }
  }
  return response;
}

export async function handle(req, data, send = fetch, bucket, standby) {
  const u = new URL(req.url),
    p = u.pathname;
  const read = req.method === "GET" || req.method === "HEAD";
  if (
    ["https://www.powlshaw.com", "http://www.powlshaw.com", "http://powlshaw.com"].includes(
      u.origin,
    )
  ) {
    if (!read || req.headers.has("authorization")) return unavailable(req);
    u.protocol = "https:";
    u.hostname = "powlshaw.com";
    return Response.redirect(u.href, 307);
  }
  if (u.origin !== origin) return send(req);
  const { manifest, files, html } = data;
  const app = p.match(/^\/api\/app\/download\/([^/]+)\/([a-z0-9-]+)$/);
  const key = app?.[2];
  const asset =
    key && Object.hasOwn(manifest.platformAssets, key) ? manifest.platformAssets[key] : null;
  const pinned = asset && app[1] === manifest.tagName;
  const publicRead = read && !req.headers.has("authorization");
  if (!publicRead || (!pinned && p !== "/service-status")) {
    let result;
    try {
      result = standby ? await secondary(req, send, standby) : await send(req);
    } catch {
      // Preserve cached books and published downloads if the upstream is unreachable.
      if (!publicRead) return unavailable(req);
    }
    const paused =
      result?.status === 402 &&
      ["DEPLOYMENT_DISABLED", "DEPLOYMENT_PAUSED"].includes(result.headers.get("x-vercel-error"));
    const emergencyRead =
      publicRead &&
      (p === "/" ||
        p === "/offline" ||
        p === "/api/app/version" ||
        Object.hasOwn(files, p) ||
        (asset && app[1] === "latest"));
    if (result && !paused && !(standby && emergencyRead && result.status >= 500)) return result;
    await result?.body?.cancel();
    if (!publicRead) return unavailable(req);
  }
  if (p === "/api/app/version")
    return answer(req, JSON.stringify(manifest), "application/json", 200, {
      "Cache-Control": "public, max-age=120",
    });
  if (asset && app[1] === "latest") {
    const target = new URL(asset.directUrl, origin);
    for (const k of ["resolve", "relay"])
      if (u.searchParams.get(k) === "1") target.searchParams.set(k, "1");
    return Response.redirect(target.href, 307);
  }
  if (pinned) {
    if (u.searchParams.get("resolve") === "1" && req.method === "GET") {
      const directUrl = origin + asset.directUrl,
        relayUrl = directUrl + "?relay=1";
      return answer(
        req,
        JSON.stringify({ ...asset, url: relayUrl, delivery: "relay", directUrl, relayUrl }),
        "application/json",
      );
    }
    if (bucket) {
      const mirror = await readMirror(req, asset, key, bucket, send).catch(() => null);
      if (mirror) return mirror;
    }
    try {
      return await download(req, asset, key, send);
    } catch {
      return unavailable(req);
    }
  }
  const file = p === "/offline" ? "/offline-shell.html" : p;
  if (Object.hasOwn(files, file))
    return answer(
      req,
      files[file],
      file.endsWith(".js")
        ? "text/javascript; charset=utf-8"
        : file.endsWith(".svg")
          ? "image/svg+xml"
          : "text/html; charset=utf-8",
    );
  if (
    p !== "/service-status" &&
    (p.startsWith("/api/") ||
      p.startsWith("/_next/") ||
      req.headers.has("rsc") ||
      !(p === "/" || req.headers.get("accept")?.includes("text/html")))
  )
    return unavailable(req);
  const links = Object.entries(manifest.platformAssets)
    .map(
      ([k, a]) =>
        '<li><a href="' +
        a.directUrl +
        '">' +
        names[k] +
        "<small>" +
        (a.byteSize / 1048576).toFixed(1) +
        " MiB ↓</small></a></li>",
    )
    .join("");
  const status = p === "/service-status" ? 200 : 503;
  return answer(
    req,
    html
      .replace("{{heading}}", status === 503 ? "在线服务暂时中断" : "离线阅读与下载")
      .replace("{{version}}", manifest.latestVersion)
      .replace("{{links}}", links)
      .replace("{{release}}", manifest.releaseUrl),
    "text/html; charset=utf-8",
    status,
    status === 503 ? { "Retry-After": "900" } : {},
  );
}
export default {
  fetch(request, env) {
    return handle(request, globalThis.POWLSHAW_SNAPSHOT, fetch, env.RELEASES, env.SECONDARY_HOST);
  },
};
