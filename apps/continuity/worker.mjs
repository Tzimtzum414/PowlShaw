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

const crawler = /\b(?:MJ12bot|SemrushBot|AhrefsBot|DotBot|BLEXBot|DataForSeoBot|Reflectionbot)\b/i;
const blockedPath =
  /^\/(?:(?:wp-login\.php|xmlrpc\.php|\.env(?:\.[^/]*)?)$|(?:wp-admin|\.git|_lore-teaser|api\/media\/lore)(?:\/|$)|lab\/.+)/i;
const htmlKeyPath = "/.powlshaw-edge/html";

export function shouldBlockAtEdge(req, url = new URL(req.url)) {
  if (["GET", "HEAD"].includes(req.method) && crawler.test(req.headers.get("user-agent") ?? ""))
    return "crawler";
  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // Check the literal prefix even for malformed escapes.
  }
  path = path.replace(/[\\/]+/g, "/").replace(/\/$/, "");
  return path === htmlKeyPath || blockedPath.test(path) ? "path" : null;
}

export function classifyStaticAsset(req, url, data) {
  const path = url.pathname;
  if (
    !["GET", "HEAD"].includes(req.method) ||
    url.search ||
    /^\/(?:sw\.js$|api(?:\/|$)|_next\/image(?:\/|$))/.test(path)
  )
    return null;
  if (/^\/_next\/static\/[a-zA-Z0-9_./-]+\.(?:js|css|woff2|png|svg|webp|avif|ico|json)$/.test(path))
    return { ttl: 31536000, immutable: true };
  return data?.staticAssets && Object.hasOwn(data.staticAssets, path)
    ? data.staticAssets[path]
    : null;
}

function originRequest(req, url, asset) {
  const headers = new Headers(req.headers);
  for (const name of [...headers.keys()]) {
    if (
      /^(?:host$|forwarded$|x-forwarded-|x-real-ip$|x-vercel-|x-nf-|x-ps-internal-|x-middleware-)/i.test(
        name,
      ) ||
      (asset &&
        /^(?:cookie$|authorization$|rsc$|next-router-|next-action$|purpose$|sec-purpose$)/i.test(
          name,
        ))
    )
      headers.delete(name);
  }
  return new Request(url, {
    method: req.method,
    headers,
    redirect: "manual",
    ...(req.body ? { body: req.body, duplex: "half" } : {}),
  });
}

async function fetchAsset(req, url, send, asset) {
  const cf = req.headers.has("range")
    ? { cacheTtl: -1 }
    : {
        cacheEverything: true,
        cacheTtlByStatus: { 200: asset.ttl, "201-299": -1, "300-399": -1, "400-599": -1 },
      };
  const response = await send(originRequest(req, url, asset), { cf });
  if (response.status !== 200 || response.headers.has("set-cookie")) return response;
  const control = response.headers.get("cache-control") ?? "";
  if (control && !/(?:^|,)\s*(?:max-age\s*=\s*0|no-cache)\s*(?:,|$)/i.test(control))
    return response;
  const copy = new Response(response.body, response);
  copy.headers.set(
    "Cache-Control",
    asset.immutable
      ? "public, max-age=31536000, immutable"
      : asset.ttl === 3600
        ? "public, max-age=300"
        : "public, max-age=86400, stale-while-revalidate=604800",
  );
  return copy;
}

// One upstream attempt, including non-idempotent requests. No cookies or bearer
// tokens are sent to a redirect target by this Worker.
export async function secondary(
  req,
  send,
  host,
  asset = classifyStaticAsset(req, new URL(req.url)),
) {
  if (!/^[a-z0-9-]+\.netlify\.app$/.test(host)) return unavailable(req);
  const u = new URL(req.url);
  u.hostname = host;
  const response = asset
    ? await fetchAsset(req, u, send, asset)
    : await send(originRequest(req, u), { cf: { cacheTtl: -1 } });
  if (
    req.method === "GET" &&
    response.status === 200 &&
    response.body &&
    typeof HTMLRewriter !== "undefined" &&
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

const htmlLimit = 512 * 1024;
const cspHeader = "Content-Security-Policy";
const cacheHeader = "X-PowlShaw-Edge-Cache";
const timestampHeader = "X-PS-Cached-At";
const excludedHeaders = [
  "cookie",
  "authorization",
  "rsc",
  "next-router-prefetch",
  "next-router-segment-prefetch",
  "next-router-state-tree",
  "next-action",
  "range",
  "upgrade",
];

export function isAnonymousHtmlCandidate(req, url = new URL(req.url)) {
  const accept = req.headers.get("accept") ?? "";
  return (
    req.method === "GET" &&
    url.origin === origin &&
    url.pathname === "/" &&
    !url.search &&
    /(?:^|,)\s*text\/html\s*(?:[,;]|$)/i.test(accept) &&
    !/text\/x-component/i.test(accept) &&
    !excludedHeaders.some((name) => req.headers.has(name)) &&
    !["purpose", "sec-purpose"].some((name) => /\bprefetch\b/i.test(req.headers.get(name) ?? ""))
  );
}

function stripInternal(headers) {
  headers.delete(cacheHeader);
  headers.delete(timestampHeader);
}

// undefined rejects the template. null denotes an enforced policy without a nonce.
function templateNonce(response) {
  const h = response.headers;
  if (
    response.status !== 200 ||
    !/^text\/html(?:\s*;|$)/i.test(h.get("content-type") ?? "") ||
    h.has("set-cookie") ||
    !/^public\b/i.test(h.get(cacheHeader) ?? "") ||
    Number(h.get("content-length")) > htmlLimit
  )
    return;
  const csp = h.get(cspHeader);
  if (!csp || !/(?:^|;)\s*(?:default-src|script-src(?:-elem)?)\s+[^;\s]/i.test(csp)) return;
  let nonce = null;
  for (const token of csp.split(/[\s;,]+/)) {
    if (!/nonce-|^'nonce'?$/i.test(token)) continue;
    const match = /^'nonce-([A-Za-z0-9+/_-]{22,128}={0,2})'$/.exec(token);
    if (!match || (nonce && nonce !== match[1])) return;
    nonce = match[1];
  }
  return nonce;
}

function flightText(text, oldNonce, nextNonce) {
  for (const quote of ['"', '\\"']) {
    const prefix = quote + "nonce" + quote + ":" + quote;
    text = text.replaceAll(prefix + oldNonce + quote, prefix + nextNonce + quote);
  }
  return text;
}

function rewriteStream(response, oldNonce, nextNonce) {
  let parts = null;
  return new HTMLRewriter()
    .on("script, style, link", {
      element(el) {
        if (el.getAttribute("nonce") !== oldNonce) return;
        el.setAttribute("nonce", nextNonce);
        if (el.tagName === "script") {
          parts = [];
          el.onEndTag(() => {
            parts = null;
          });
        }
      },
      text(chunk) {
        if (!parts) return;
        // The document was bounded before admission. A Flight property can span any chunks.
        parts.push(chunk.text);
        if (!chunk.lastInTextNode) return chunk.remove();
        chunk.replace(flightText(parts.join(""), oldNonce, nextNonce), { html: true });
        parts = [];
      },
    })
    .transform(response);
}

// Node-only fallback for the generated shell. Tokenize complete start tags, skipping
// comments, quoted attributes and raw text so markup-like strings cannot acquire a nonce.
function rewriteShell(html, oldNonce, nextNonce) {
  const tag = /<!--[\s\S]*?-->|<![^>]*>|<([a-z][^\s/>]*)(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
  const attr = /\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gy;
  let output = "",
    offset = 0,
    match;
  while ((match = tag.exec(html))) {
    if (!match[1]) continue;
    const name = match[1].toLowerCase();
    let authorized = false;
    if (["link", "script", "style"].includes(name)) {
      attr.lastIndex = 1 + name.length;
      let a;
      while ((a = attr.exec(match[0]))) {
        if (a[1].toLowerCase() !== "nonce") continue;
        if ((a[2] ?? a[3] ?? a[4]) === oldNonce) {
          const start = match.index + a.index + a[0].indexOf(oldNonce);
          output += html.slice(offset, start) + nextNonce;
          offset = start + oldNonce.length;
          authorized = true;
        }
        break;
      }
    }
    if (
      !/^(?:script|style|title|textarea|xmp|iframe|noembed|noframes|noscript|plaintext)$/.test(name)
    )
      continue;
    const end = new RegExp("</" + name + "\\s*>", "gi");
    end.lastIndex = tag.lastIndex;
    const close = end.exec(html);
    if (!close || name === "plaintext") break;
    if (authorized && name === "script") {
      output +=
        html.slice(offset, tag.lastIndex) +
        flightText(html.slice(tag.lastIndex, close.index), oldNonce, nextNonce);
      offset = close.index;
    }
    tag.lastIndex = end.lastIndex;
  }
  return output + html.slice(offset);
}

export async function rotateNonceResponse(response, oldNonce) {
  const headers = new Headers(response.headers);
  stripInternal(headers);
  for (const name of [
    "Content-Length",
    "ETag",
    "Last-Modified",
    "Age",
    "CDN-Cache-Control",
    "Cloudflare-CDN-Cache-Control",
  ])
    headers.delete(name);
  headers.set("Cache-Control", "private, no-store");
  if (oldNonce === null) return new Response(response.body, { headers });
  const nextNonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  headers.set(
    cspHeader,
    headers.get(cspHeader).replaceAll("'nonce-" + oldNonce + "'", "'nonce-" + nextNonce + "'"),
  );
  const source = new Response(response.body, { headers });
  if (typeof HTMLRewriter !== "undefined") return rewriteStream(source, oldNonce, nextNonce);
  return new Response(rewriteShell(await source.text(), oldNonce, nextNonce), { headers });
}

// Probe a clone so oversized, chunked HTML can still pass through intact on a miss.
async function readTemplate(response) {
  const nonce = templateNonce(response);
  if (nonce === undefined || !response.body) return null;
  const reader = response.clone().body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > htmlLimit) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  void response.body.cancel().catch(() => {});
  const headers = new Headers(response.headers);
  headers.delete("Content-Length");
  headers.delete("Content-Encoding");
  return { nonce, response: new Response(new Blob(chunks), { headers }) };
}

async function deliverTemplate(template, state) {
  const result = await rotateNonceResponse(template.response, template.nonce);
  result.headers.set("X-PowlShaw-Edge-Html", state);
  return result;
}

const refreshing = new Set();
async function cachedHomepage(data, send, standby, { cache, cacheVersion, waitUntil }) {
  const url = new URL(htmlKeyPath, origin);
  url.searchParams.set("version", cacheVersion || data.manifest?.tagName || "v1");
  url.searchParams.set("upstream", standby || "primary");
  url.searchParams.set("path", "/");
  const key = new Request(url);
  // Neither the fill nor a refresh can inherit personalized or routing headers.
  const load = async (refresh) => {
    const request = new Request(origin, { headers: { accept: "text/html" }, redirect: "manual" });
    const result = await route(request, data, send, undefined, standby, {});
    const template = await readTemplate(result);
    if (!template) {
      if (refresh) void result.body?.cancel().catch(() => {});
      return result;
    }
    const copy = refresh ? template.response : template.response.clone();
    copy.headers.delete("Age");
    copy.headers.set(timestampHeader, String(Date.now()));
    copy.headers.set("Cache-Control", "public, max-age=300");
    try {
      await cache.put(key, copy);
    } catch {
      // A full or unavailable cache must not interrupt delivery.
    }
    if (!refresh) return deliverTemplate(template, "MISS");
  };

  let template, age;
  try {
    const cached = await cache.match(key);
    if (cached) {
      age = Date.now() - Number(cached.headers.get(timestampHeader));
      if (age >= 0 && age <= 300000) template = await readTemplate(cached);
      // A tee's cancellation waits for the other reader, which may outlive this request.
      if (!template) void cached.body?.cancel().catch(() => {});
    }
  } catch {
    // Unusable cache entries are misses. Never return a pristine template.
  }
  if (!template) return load(false);
  if (age <= 120000) return deliverTemplate(template, "HIT");
  if (waitUntil && !refreshing.has(key.url)) {
    refreshing.add(key.url);
    waitUntil(
      load(true)
        .catch(() => {})
        .finally(() => refreshing.delete(key.url)),
    );
  }
  return deliverTemplate(template, "STALE");
}

async function route(req, data, send, bucket, standby, options) {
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
  const block = shouldBlockAtEdge(req, u);
  if (block)
    return answer(req, null, "text/plain", block === "crawler" ? 403 : 404, {
      "X-PowlShaw-Edge-Block": block,
    });
  if (options.anonHtmlCache && options.cache && isAnonymousHtmlCandidate(req, u))
    return cachedHomepage(data, send, standby, options);
  const staticAsset = classifyStaticAsset(req, u, data);
  const { manifest, files, html } = data;
  const app = p.match(/^\/api\/app\/download\/([^/]+)\/([a-z0-9-]+)$/);
  const key = app?.[2];
  const asset =
    key && Object.hasOwn(manifest.platformAssets, key) ? manifest.platformAssets[key] : null;
  const pinned = asset && app[1] === manifest.tagName;
  const publicRead = read && (staticAsset !== null || !req.headers.has("authorization"));
  if (!publicRead || (!pinned && p !== "/service-status")) {
    let result;
    try {
      result = standby
        ? await secondary(req, send, standby, staticAsset)
        : staticAsset
          ? await fetchAsset(req, u, send, staticAsset)
          : await send(req);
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
export async function handle(req, data, send = fetch, bucket, standby, options = {}) {
  const response = await route(req, data, send, bucket, standby, options);
  if (!response.headers.has(cacheHeader) && !response.headers.has(timestampHeader)) return response;
  const copy = new Response(response.body, response);
  stripInternal(copy.headers);
  return copy;
}

export default {
  fetch(request, env, ctx) {
    const data = globalThis.POWLSHAW_SNAPSHOT;
    return handle(request, data, fetch, env.RELEASES, env.SECONDARY_HOST, {
      anonHtmlCache: env.ANON_HTML_CACHE === "1",
      cache: globalThis.caches?.default,
      waitUntil: ctx?.waitUntil?.bind(ctx),
      cacheVersion: env.CACHE_VERSION || data.manifest?.tagName || "v1",
    });
  },
};
