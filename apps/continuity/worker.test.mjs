import { describe, it, expect, vi } from "vitest";
import { handle, headWhitespace } from "./worker.mjs";
const root = "https://powlshaw.com";
const asset = {
  url: "https://github.com/Tzimtzum414/PowlShaw/releases/download/app-v3.7.0/PowlShaw.exe",
  directUrl: "/api/app/download/app-v3.7.0/windows",
  fileName: "PowlShaw.exe",
  sha256: "a".repeat(64),
  byteSize: 20,
};
const snapshot = {
  manifest: { tagName: "app-v3.7.0", latestVersion: "3.7.0", platformAssets: { windows: asset } },
  files: { "/offline-shell.html": "shelf", "/offline-shell.js": "script" },
  html: "{{heading}} {{version}} {{links}}",
};
const req = (p, init = {}) => new Request(root + p, { headers: { accept: "text/html" }, ...init });
const blocked = async () =>
  new Response(null, { status: 402, headers: { "x-vercel-error": "DEPLOYMENT_DISABLED" } });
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
