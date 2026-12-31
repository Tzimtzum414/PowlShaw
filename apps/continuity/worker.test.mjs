import { describe, it, expect, vi } from "vitest";
import { buildStaticAssets } from "./build.mjs";
import {
  classifyStaticAsset,
  handle,
  headWhitespace,
  isAnonymousHtmlCandidate,
  rotateNonceResponse,
} from "./worker.mjs";
const root = "https://powlshaw.com";
const asset = {
  url: "https://github.com/Tzimtzum414/PowlShaw/releases/download/app-v3.7.0/PowlShaw.exe",
  directUrl: "/api/app/download/app-v3.7.0/windows",
  fileName: "PowlShaw.exe",
  sha256: "a".repeat(64),
  byteSize: 20,
};
const snapshot = {
  staticAssets: buildStaticAssets(),
  manifest: { tagName: "app-v3.7.0", latestVersion: "3.7.0", platformAssets: { windows: asset } },
  files: { "/offline-shell.html": "shelf", "/offline-shell.js": "script" },
  html: "{{heading}} {{version}} {{links}}",
};
const req = (p, init = {}) => new Request(root + p, { headers: { accept: "text/html" }, ...init });
const blocked = async () =>
  new Response(null, { status: 402, headers: { "x-vercel-error": "DEPLOYMENT_DISABLED" } });
const standby = "powlshaw-test.netlify.app";
const assets = snapshot.staticAssets;
const audio = Object.keys(assets).find((p) => p.startsWith("/audio/") && p.endsWith(".mp3"));

describe("edge shield", () => {
  it("blocks crawlers, probes and retired routes before either upstream", async () => {
    const send = vi.fn(async () => new Response(null));
    for (const agent of [
      "MJ12bot",
      "semrushbot",
      "AhrefsBot",
      "DotBot",
      "BLEXBot",
      "DataForSeoBot",
      "Reflectionbot",
    ]) {
      const res = await handle(
        req("/", { method: "HEAD", headers: { "user-agent": "crawler (" + agent + "/1)" } }),
        snapshot,
        send,
      );
      expect(res.status).toBe(403);
      expect(res.headers.get("x-powlshaw-edge-block")).toBe("crawler");
      expect(res.headers.get("cache-control")).toBe("private, no-store");
    }
    for (const path of [
      "/wp-login.php",
      "/WP-ADMIN",
      "/wp-admin/edit.php",
      "/xmlrpc.php",
      "/.env",
      "/%2eenv.local",
      "/.git",
      "/.git/config",
      "/_lore-teaser",
      "/_lore-teaser/demo",
      "/api/media/lore",
      "/api/media/lore/x",
      "/Lab/test",
      "/lab//deep/path",
      "/lab%2fretired",
    ]) {
      const response = await handle(req(path), snapshot, send, undefined, standby);
      expect(response.status).toBe(404);
      expect(response.headers.get("x-powlshaw-edge-block")).toBe("path");
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
    expect(send).not.toHaveBeenCalled();
    for (const path of [
      "/lab",
      "/lab/",
      "/.well-known/acme-challenge/test",
      "/labs/a",
      "/api/media/lorex",
      "/.environment",
    ])
      expect((await handle(req(path), snapshot, send)).status).toBe(200);
    await handle(
      req("/", { method: "POST", headers: { "user-agent": "MJ12bot" } }),
      snapshot,
      send,
    );
    expect(send).toHaveBeenCalledTimes(7);
  });
});

describe("public assets", () => {
  it("builds stable exact URL policies from the public tree", () => {
    const paths = Object.keys(assets);
    expect(paths).toEqual([...paths].sort());
    expect(paths.some((p) => p.includes("/."))).toBe(false);
    expect(assets["/sw.js"]).toBeUndefined();
    expect(assets[audio]).toEqual({ ttl: 31536000, immutable: true, rangeSafe: true });
    for (const path of [
      "/brand-mark.svg",
      "/manifest.webmanifest",
      "/fonts/og-display-subset.ttf",
      "/plates/tower/tower-alpha-day.webp",
    ])
      expect(assets[path]).toEqual({ ttl: 604800 });
    for (const dir of ["/fonts/", "/textures/", "/plates/tower/tones/"]) {
      const path = paths.find((p) => p.startsWith(dir) && /\.[a-f0-9]{6,}\./.test(p));
      expect(assets[path]).toEqual({ ttl: 31536000, immutable: true });
    }
    for (const path of ["/offline-shell.html", "/offline-shell.js"])
      expect(assets[path]).toEqual({ ttl: 3600 });
    for (const path of [
      "/sw.js",
      "/_next/image",
      "/api/file.js",
      "/unknown.svg",
      "/_next/static/file.php",
      "/favicon.ico?q=1",
      "/_next/static/a.js?v=1",
    ])
      expect(classifyStaticAsset(req(path), new URL(root + path), snapshot)).toBeNull();
  });

  it.each([undefined, standby])(
    "sanitizes assets and caches only full successes via %s",
    async (host) => {
      const run = (request, send) => handle(request, snapshot, send, undefined, host);
      const headers = Object.fromEntries(
        [
          "cookie",
          "authorization",
          "host",
          "forwarded",
          "x-forwarded-for",
          "x-real-ip",
          "x-vercel-id",
          "x-nf-id",
          "x-ps-internal-user",
          "x-middleware-test",
          "rsc",
          "next-router-state-tree",
          "next-action",
          "purpose",
          "sec-purpose",
        ].map((name) => [name, "test"]),
      );
      for (const [path, ttl, browser] of [
        ["/_next/static/chunks/123ab.js", 31536000, "public, max-age=31536000, immutable"],
        [audio, 31536000, "public, max-age=31536000, immutable"],
        ["/brand-mark.svg", 604800, "public, max-age=86400, stale-while-revalidate=604800"],
        ["/offline-shell.js", 3600, "public, max-age=300"],
      ]) {
        const send = vi.fn(
          async () =>
            new Response(null, {
              headers: {
                "cache-control": ttl === 3600 ? "no-cache" : "public, max-age=0, must-revalidate",
              },
            }),
        );
        const res = await run(req(path, { method: "HEAD", headers }), send);
        const [[forwarded, init]] = send.mock.calls;
        expect(forwarded.url).toBe((host ? "https://" + host : root) + path);
        expect([...forwarded.headers]).toEqual([]);
        expect(init.cf).toEqual({
          cacheEverything: true,
          cacheTtlByStatus: { 200: ttl, "201-299": -1, "300-399": -1, "400-599": -1 },
        });
        expect(res.headers.get("cache-control")).toBe(browser);
      }
      const send = vi.fn(
        async () =>
          new Response("ab", { status: 206, headers: { "content-range": "bytes 0-1/4" } }),
      );
      expect((await run(req(audio, { headers: { range: "bytes=0-1" } }), send)).status).toBe(206);
      expect(send.mock.calls[0][0].headers.get("range")).toBe("bytes=0-1");
      expect(send.mock.calls[0][1].cf).toEqual({ cacheTtl: -1 });
      const pass = vi.fn(
        async () =>
          new Response(null, {
            headers: { "set-cookie": "example=1", "cache-control": "no-cache" },
          }),
      );
      expect((await run(req("/favicon.ico"), pass)).headers.get("cache-control")).toBe("no-cache");
      await run(req("/sw.js", { headers: { cookie: "example=1" } }), pass);
      expect(pass.mock.calls[1][0].headers.has("cookie")).toBe(true);
      expect(pass.mock.calls[1][1]?.cf.cacheEverything).toBeUndefined();
      const failure = host ? async () => new Response(null, { status: 502 }) : blocked;
      expect(await (await run(req("/offline-shell.js"), failure)).text()).toBe("script");
    },
  );
});

const old = "AbCdEf0123456789+/_-AB==";
const csp = "content-security-policy";
const optIn = "x-powlshaw-edge-cache";
const state = "x-powlshaw-edge-html";
const flight = (nonce) => JSON.stringify({ nonce }) + JSON.stringify(JSON.stringify({ nonce }));
const policy = "script-src 'self' 'nonce-" + old + "'; style-src 'nonce-" + old + "'";
const authorized = (nonce) =>
  '<script nonce="' +
  nonce +
  '">' +
  flight(nonce) +
  "</script><style nonce='" +
  nonce +
  "'></style><link nonce=" +
  nonce +
  ">";
const untouched = [
  "<script>" + flight(old) + "</script>",
  '<script data-nonce="' + old + '" nonce="other">' + flight(old) + "</script>",
  '<span nonce="' + old + '">' + old + "</span>",
  '<!-- hosting attribution <script nonce="' + old + '"></script> -->',
  "<p title='<script nonce=\"" + old + "\">'>test</p>",
].join("");
function page(extra = {}, body = authorized(old) + untouched, status = 200) {
  return new Response(body, {
    status,
    headers: {
      [csp]: policy,
      [optIn]: "public, max-age=120",
      "content-type": "text/html; charset=utf-8",
      etag: "old",
      age: "10",
      "last-modified": "yesterday",
      ...extra,
    },
  });
}
function edge() {
  const entries = new Map();
  const cache = {
    match: vi.fn(async (key) => entries.get(key.url)?.clone()),
    put: vi.fn(async (key, response) => {
      entries.set(key.url, response);
    }),
  };
  const pending = [];
  const send = vi.fn(async () => page());
  const options = { cache, anonHtmlCache: true, waitUntil: (promise) => pending.push(promise) };
  const run = (request = req("/"), host, overrides) =>
    handle(request, snapshot, send, undefined, host, { ...options, ...overrides });
  return { entries, cache, send, pending, run };
}
function checkPrivate(response) {
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  for (const name of [optIn, "x-ps-cached-at", "content-length", "last-modified", "age", "etag"])
    expect(response.headers.has(name)).toBe(false);
}
describe("anonymous homepage", () => {
  it("rotates both authorized markup and Flight properties on MISS and each HIT", async () => {
    const { entries, run, send } = edge();
    const seen = new Set([old]);
    for (const action of ["MISS", "HIT", "HIT"]) {
      const res = await run();
      checkPrivate(res);
      expect(res.headers.get(state)).toBe(action);
      const nonce = /'nonce-([^']+)'/.exec(res.headers.get(csp))[1];
      expect(atob(nonce)).toHaveLength(16);
      expect(seen.has(nonce)).toBe(false);
      seen.add(nonce);
      expect(res.headers.get(csp)).toBe(policy.replaceAll(old, nonce));
      expect(await res.text()).toBe(authorized(nonce) + untouched);
    }
    expect(send).toHaveBeenCalledOnce();
    const [copy] = entries.values();
    expect(copy.headers.get("cache-control")).toBe("public, max-age=300");
    expect(copy.headers.get(csp)).toBe(policy);
    expect(await copy.text()).toBe(authorized(old) + untouched);
  });

  it("rewrites Flight properties split across arbitrary HTMLRewriter chunks only in authorized scripts", async () => {
    const output = [];
    vi.stubGlobal(
      "HTMLRewriter",
      class {
        on(selector, handler) {
          expect(selector).toBe("script, style, link");
          this.handler = handler;
          return this;
        }
        transform(res) {
          for (const nonce of [old, null, "other"]) {
            let end;
            this.handler.element({
              tagName: "script",
              getAttribute: () => nonce,
              setAttribute: (name, value) => output.push([name, value]),
              onEndTag: (fn) => {
                end = fn;
              },
            });
            let result = "";
            for (const char of [...flight(old), ""]) {
              let text = char;
              this.handler.text({
                text,
                lastInTextNode: char === "",
                remove: () => {
                  text = "";
                },
                replace: (value, options) => {
                  expect(options.html).toBe(true);
                  text = value;
                },
              });
              result += text;
            }
            output.push(result);
            end?.();
          }
          return res;
        }
      },
    );
    try {
      const res = await rotateNonceResponse(page(), old);
      const nonce = /'nonce-([^']+)'/.exec(res.headers.get(csp))[1];
      expect(output).toEqual([["nonce", nonce], flight(nonce), flight(old), flight(old)]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("serves stale once per request and deduplicates clean refreshes, expiring after 300s", async () => {
    const { run, send, entries, pending } = edge();
    await run();
    const [copy] = entries.values();
    copy.headers.set("x-ps-cached-at", String(Date.now() - 121000));
    let resolve;
    send.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    for (let i = 0; i < 2; i++) {
      const res = await run(
        req("/", { headers: { accept: "text/html", "x-forwarded-host": "ignored" } }),
      );
      expect(res.headers.get(state)).toBe("STALE");
      checkPrivate(res);
      expect(await res.text()).not.toContain(authorized(old));
    }
    expect(pending).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect([...send.mock.calls[1][0].headers]).toEqual([["accept", "text/html"]]);
    const hash = "script-src 'sha256-" + "a".repeat(43) + "='";
    resolve(page({ [csp]: hash }, "hash shell"));
    await Promise.all(pending);
    const res = await run();
    expect(res.headers.get(state)).toBe("HIT");
    checkPrivate(res);
    expect(await res.text()).toBe("hash shell");
    expect(res.headers.get(csp)).toBe(hash);
    const [fresh] = entries.values();
    fresh.headers.set("x-ps-cached-at", String(Date.now() - 301000));
    expect((await run()).headers.get(state)).toBe("MISS");
  });

  it("partitions by release and standby and tolerates an unavailable cache", async () => {
    const { run, entries, cache } = edge();
    await run();
    await run(req("/"), standby);
    await run(req("/"), undefined, { cacheVersion: "deploy2" });
    expect(entries.size).toBe(3);
    cache.match.mockRejectedValueOnce(Error("cache unavailable"));
    cache.put.mockRejectedValueOnce(Error("cache unavailable"));
    const res = await run();
    checkPrivate(res);
    expect(await res.text()).not.toContain(authorized(old));
  });

  it("never probes the cache outside the anonymous HTML allowlist or leaks opt-in headers", async () => {
    const { run, cache } = edge();
    const requests = [
      "/reading/1",
      "/desk/",
      "/login",
      "/register",
      "/inbox",
      "/api/test",
      "/_forbidden",
      "/?x=1",
    ].map((path) => req(path));
    requests.push(req("/", { method: "HEAD" }), req("/", { method: "POST" }), new Request(root));
    for (const [key, value] of [
      ["cookie", ""],
      ["cookie", "ps_session=x"],
      ["cookie", "ps_logged_in=1"],
      ["cookie", "theme=x"],
      ["authorization", ""],
      ["rsc", "1"],
      ["next-action", "1"],
      ["next-router-prefetch", "1"],
      ["next-router-segment-prefetch", "1"],
      ["next-router-state-tree", "[]"],
      ["purpose", "prefetch"],
      ["sec-purpose", "prefetch;prerender"],
      ["accept", "text/html,text/x-component"],
      ["range", "bytes=0-1"],
      ["upgrade", "websocket"],
    ])
      requests.push(req("/", { headers: { accept: "text/html", [key]: value } }));
    for (const request of requests) {
      expect(isAnonymousHtmlCandidate(request)).toBe(false);
      const res = await run(request);
      expect(res.headers.has(optIn)).toBe(false);
      expect(res.headers.has(state)).toBe(false);
    }
    expect((await run(req("/"), undefined, { anonHtmlCache: false })).headers.has(optIn)).toBe(
      false,
    );
    expect(cache.match).not.toHaveBeenCalled();
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("admits exactly 512 KiB and keeps the synthetic template URL private", async () => {
    const { run, send, entries } = edge();
    const shell = "x".repeat(512 * 1024);
    send.mockResolvedValueOnce(page({ [csp]: "default-src 'self'" }, shell));
    const res = await run();
    expect(res.headers.get(state)).toBe("MISS");
    expect(await res.text()).toHaveLength(shell.length);
    const [key] = entries.keys();
    expect((await run(new Request(key))).status).toBe(404);
    expect(send).toHaveBeenCalledOnce();
  });

  it("rejects untrusted, ambiguous, oversized and non-HTML responses without truncation", async () => {
    const { run, send, cache } = edge();
    const tooBig = "界".repeat(175000);
    for (const response of [
      page({}, "error", 503),
      page({ "set-cookie": "test=1" }),
      new Response("no opt-in", { headers: { [csp]: policy, "content-type": "text/html" } }),
      page({ [optIn]: "private" }),
      page({ "content-type": "text/x-component" }),
      page({ [csp]: "" }),
      page({ [csp]: "invalid" }),
      page({ [csp]: "script-src 'nonce'" }),
      page({ [csp]: "script-src 'nonce-short'" }),
      page({ [csp]: policy + " 'nonce-" + "B".repeat(22) + "'" }),
      page({}, tooBig),
    ]) {
      const expected = await response.clone().text();
      send.mockResolvedValueOnce(response);
      const res = await run();
      expect(res.headers.has(optIn)).toBe(false);
      expect(res.headers.has(state)).toBe(false);
      expect(await res.text()).toBe(expected);
    }
    expect(cache.put).not.toHaveBeenCalled();
  });
});

describe("secondary origin", () => {
  it("drops only the standalone charset newline and leaves scripts and attribution intact", () => {
    const h = headWhitespace(),
      remove = vi.fn();
    const newline = { text: "\n", lastInTextNode: true, remove };
    const meta = { tagName: "meta", hasAttribute: (n) => n === "charset" };
    h.text(newline);
    h.element(meta);
    h.text(newline);
    h.comments();
    h.text(newline);
    h.element(meta);
    h.element({ tagName: "script" });
    h.text(newline);
    h.element(meta);
    h.text({ ...newline, text: "content" });
    expect(remove).toHaveBeenCalledTimes(1);
  });
  const host = "powlshaw-test.netlify.app";
  const run = (request, send) => handle(request, snapshot, send, undefined, host);
  it("forwards a write only once and never follows a redirect carrying credentials", async () => {
    const send = vi.fn(async (r) => {
      expect(r.redirect).toBe("manual");
      expect(r.headers.get("authorization")).toBe("Bearer example");
      expect(r.headers.get("x-forwarded-host")).toBeNull();
      expect(r.headers.get("x-nf-client-connection-ip")).toBeNull();
      expect(r.url).toBe("https://" + host + "/api/edit?a=1");
      expect(await r.text()).toBe("example");
      return Response.redirect("https://" + host + "/login?a=1", 307);
    });
    const res = await run(
      req("/api/edit?a=1", {
        method: "POST",
        body: "example",
        headers: {
          authorization: "Bearer example",
          "x-forwarded-host": "spoof",
          "x-nf-client-connection-ip": "spoof",
        },
      }),
      send,
    );
    expect(res.headers.get("location")).toBe(root + "/login?a=1");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("keeps external redirects unchanged, prevents credential caching, and never retries a failed submit", async () => {
    const redirect = Response.redirect("https://accounts.google.com/", 302);
    expect(await run(req("/auth"), async () => redirect)).toBe(redirect);
    const requests = [];
    const reply = async (r, o) => {
      requests.push([r.headers.has("cookie"), o.cf.cacheEverything]);
      return new Response("ok");
    };
    for (const p of ["/_next/static/chunks/a.js", "/works/a", "/api/a.js"])
      await run(req(p, { headers: { cookie: "example" } }), reply);
    expect(requests).toEqual([
      [false, true],
      [true, undefined],
      [true, undefined],
    ]);
    const fail = vi.fn(async () => {
      throw Error("offline");
    });
    expect((await run(req("/api/save", { method: "POST" }), fail)).status).toBe(503);
    expect(fail).toHaveBeenCalledTimes(1);
    expect(await (await run(req("/offline"), fail)).text()).toBe("shelf");
    expect(
      await (await run(req("/offline"), async () => new Response(null, { status: 503 }))).text(),
    ).toBe("shelf");
    expect(
      (await run(req("/offline"), async () => new Response(null, { status: 403 }))).status,
    ).toBe(403);
  });
});
describe("emergency access", () => {
  it("uses only the published digest for range reads, including suffixes", async () => {
    const get = vi.fn(async () => ({
      size: 20,
      checksums: { sha256: new Uint8Array(32).fill(170).buffer },
      body: "ab",
    }));
    const send = vi.fn();
    const r = await handle(
      req(asset.directUrl, { headers: { range: "bytes=-2" } }),
      snapshot,
      send,
      { get },
    );
    expect(get).toHaveBeenCalledWith("installers/" + asset.sha256, {
      range: { offset: 18, length: 2 },
    });
    expect(r.status).toBe(206);
    expect(r.headers.get("content-range")).toBe("bytes 18-19/20");
    expect(await r.text()).toBe("ab");
    expect(send).not.toHaveBeenCalled();
    expect(
      (
        await handle(req(asset.directUrl, { headers: { range: "bytes=20-" } }), snapshot, send, {
          get,
        })
      ).status,
    ).toBe(416);
  });
  it("coalesces initial full reads and requires R2 checksum validation", async () => {
    let saved = false;
    const get = async () =>
      saved
        ? {
            size: 20,
            checksums: { sha256: new Uint8Array(32).fill(170).buffer },
            body: "a".repeat(20),
          }
        : null;
    const put = vi.fn(async (_, body, options) => {
      expect(options.sha256).toBe(asset.sha256);
      expect(await new Response(body).text()).toBe("a".repeat(20));
      saved = true;
    });
    const send = vi.fn(
      async () => new Response("a".repeat(20), { headers: { "content-length": "20" } }),
    );
    const rs = await Promise.all(
      [1, 2].map(() => handle(req(asset.directUrl), snapshot, send, { get, put })),
    );
    expect(rs.every((r) => r.headers.get("x-powlshaw-delivery") === "r2")).toBe(true);
    expect(put).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([200, 401, 402, 403, 404, 429, 500, 503])(
    "does not replace ordinary origin responses %s",
    async (status) => {
      const res = new Response("original", { status });
      expect(await handle(req("/"), snapshot, async () => res)).toBe(res);
    },
  );
  it("keeps the alternate domain on the canonical host without replaying writes", async () => {
    const url = "https://www.powlshaw.com//evil.example/a?b=c";
    const send = vi.fn();
    const r = await handle(new Request(url), snapshot, send);
    expect(r.headers.get("location")).toBe(root + "//evil.example/a?b=c");
    expect((await handle(new Request(url, { method: "POST" }), snapshot, send)).status).toBe(503);
    expect(send).not.toHaveBeenCalled();
  });
  it("offers the shelf to generic browsers and keeps the permanent link neutral", async () => {
    expect(await (await handle(new Request(root), snapshot, blocked)).text()).toContain(
      "在线服务暂时中断",
    );
    const send = vi.fn();
    expect(await (await handle(req("/service-status"), snapshot, send)).text()).toContain(
      "离线阅读与下载",
    );
    expect(send).not.toHaveBeenCalled();
  });
  it("never presents success for writes or API requests", async () => {
    for (const p of [
      req("/api/mobile/reading/status", { method: "POST" }),
      req("/api/health"),
      req("/api/app/version", { headers: { authorization: "Bearer test" } }),
      req("/home", { headers: { rsc: "1" } }),
    ]) {
      const res = await handle(p, snapshot, blocked);
      expect(res.status).toBe(503);
      expect(res.headers.get("cache-control")).toContain("no-store");
      expect(await res.json()).toEqual({ error: "service_unavailable" });
    }
  });
  it("provides a status page and original offline application only for known failures", async () => {
    const res = await handle(req("/works/abc"), snapshot, blocked);
    expect(res.status).toBe(503);
    expect(await res.text()).toContain(asset.directUrl);
    expect(await (await handle(req("/offline"), snapshot, blocked)).text()).toBe("shelf");
    expect(
      (await handle(req("/offline-shell.js"), snapshot, blocked)).headers.get("content-type"),
    ).toContain("javascript");
    expect(await (await handle(req("/api/app/version"), snapshot, blocked)).json()).toEqual(
      snapshot.manifest,
    );
  });
  it("keeps the canonical URL and does not accept remote targets", async () => {
    const res = await handle(
      req("/api/app/download/latest/windows?resolve=1&url=https://example.org/"),
      snapshot,
      blocked,
    );
    expect(res.headers.get("location")).toBe(root + asset.directUrl + "?resolve=1");
    const resolved = await handle(req(asset.directUrl + "?resolve=1"), snapshot, blocked);
    expect((await resolved.json()).sha256).toBe(asset.sha256);
    const send = vi.fn(async () => Response.redirect("https://example.org/", 302));
    expect((await handle(req(asset.directUrl), snapshot, send)).status).toBe(503);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("supports byte ranges and strips credentials at the external boundary", async () => {
    const send = vi.fn(async (url, init) => {
      expect(url).toBe(asset.url);
      expect(init.headers).toEqual({
        "Accept-Encoding": "identity",
        "User-Agent": "PowlShaw-Release-Mirror",
        Range: "bytes=5-6",
      });
      return new Response("ab", {
        status: 206,
        headers: { "content-length": "2", "content-range": "bytes 5-6/20" },
      });
    });
    const r = await handle(
      req(asset.directUrl, { headers: { cookie: "session=test", range: "bytes=5-6" } }),
      snapshot,
      send,
    );
    expect(r.status).toBe(206);
    expect(await r.text()).toBe("ab");
  });
  it("rejects unexpected size and multi-range requests", async () => {
    expect(
      (await handle(req(asset.directUrl), snapshot, async () => new Response("bad"))).status,
    ).toBe(503);
    expect(
      (
        await handle(
          req(asset.directUrl, { headers: { range: "bytes=3-7,8-10" } }),
          snapshot,
          blocked,
        )
      ).status,
    ).toBe(416);
  });
});
