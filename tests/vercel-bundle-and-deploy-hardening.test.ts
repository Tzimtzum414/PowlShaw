import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { format } from "prettier";
import { describe, expect, it, vi } from "vitest";
import { createDatabase, resolveDatabaseConfig } from "../packages/db/src/client";

const read = (path: string) => readFileSync(path, "utf8");

describe("libSQL transports", () => {
  it("accepts empty template settings locally but never falls back to SQLite on production", () => {
    const env = { NODE_ENV: "production" as const, TURSO_DATABASE_URL: "" };
    expect(resolveDatabaseConfig(env).url).toMatch(/^file:/);
    const deployed = { ...env, VERCEL: "1", VERCEL_ENV: "production" };
    expect(() => resolveDatabaseConfig(deployed)).toThrow("remote TURSO_DATABASE_URL");
    expect(() => resolveDatabaseConfig({ ...deployed, POWLSHAW_DB_URL: "file:local.db" })).toThrow(
      "remote TURSO_DATABASE_URL",
    );
    expect(
      resolveDatabaseConfig({ ...deployed, TURSO_DATABASE_URL: " libsql://example.test " }),
    ).toEqual({
      url: "libsql://example.test",
    });
  });

  it("loads every remote transport with native addons disabled", () => {
    const output = execFileSync(
      process.execPath,
      [
        "--no-addons",
        "--import",
        "./scripts/ts-run.mjs",
        "--input-type=module",
        "-e",
        `import { createLibsqlClient } from "./packages/db/src/client.ts";
       const protocols = ["libsql", "https", "http", "ws", "wss"].map(scheme => {
         const client = createLibsqlClient({ url: scheme + "://127.0.0.1:1" });
         try { return client.protocol; } finally { client.close(); }
       });
       console.log(JSON.stringify(protocols));`,
      ],
      { encoding: "utf8", timeout: 10000 },
    );
    expect(JSON.parse(output)).toEqual(["http", "http", "http", "ws", "ws"]);
  });

  it.each([":memory:", "file::memory:"])(
    "supports SQLite batches and transactions at %s",
    async (url) => {
      const { client } = await createDatabase({ url });
      try {
        expect(client.protocol).toBe("file");
        await client.batch(
          ["CREATE TABLE sample (n INTEGER)", "INSERT INTO sample VALUES (1)"],
          "write",
        );
        const write = await client.transaction("write");
        await write.execute("INSERT INTO sample VALUES (2)");
        await write.rollback();
        const readTx = await client.transaction("read");
        const result = await readTx.execute("SELECT sum(n) AS total FROM sample");
        await readTx.commit();
        expect(result.rows[0]?.total).toBe(1);
      } finally {
        client.close();
      }
    },
  );
});

describe("Next file traces", () => {
  it.each([undefined, "1"])("preserves runtime files with VERCEL=%s", async (vercel) => {
    vi.stubEnv("VERCEL", vercel);
    vi.resetModules();
    try {
      const { default: config } = await import("../apps/web/next.config");
      const patterns = config.outputFileTracingExcludes?.["/**"] ?? [];
      const picomatch = createRequire(resolve("apps/web/package.json"))(
        "next/dist/compiled/picomatch",
      );
      const matches = picomatch(
        patterns.map((p) => resolve("apps/web", p).replaceAll("\\", "/")),
        { dot: true },
      );
      const excludes = (file: string) => matches(resolve(file).replaceAll("\\", "/"));
      for (const file of [
        "apps/web/public/fonts/og-display-subset.ttf",
        "apps/web/src/lib/server/literary-clock.json",
        "apps/web/scripts/phase0-csp.mjs",
        "node_modules/.pnpm/@libsql+client/node_modules/@libsql/client/lib-esm/web.js",
        "node_modules/.pnpm/@img+sharp-linux-x64/node_modules/@img/sharp-linux-x64/lib/sharp.node",
      ])
        expect(excludes(file), file).toBe(false);
      for (const file of [
        "docs/spec.md",
        "tests/foo.ts",
        "apps/client/dist/index.html",
        "apps/web/public/audio/song.mp3",
        "apps/web/scripts/migrations/tool.ts",
      ]) {
        expect(excludes(file), file).toBe(true);
      }
      for (const pkg of [
        "libsql/index.js",
        "@libsql/linux-x64-gnu/index.node",
        "@libsql/linux-x64-musl/index.node",
        "@libsql/win32-x64-msvc/index.node",
      ]) {
        expect(excludes("node_modules/.pnpm/pkg/node_modules/" + pkg), pkg).toBe(vercel === "1");
      }
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it.runIf(process.env.BUNDLE_BUILD_CHECK === "1")(
    "ships the OG font and clock without native libSQL, including middleware",
    () => {
      const root = "apps/web/.next/server";
      const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) =>
        name.endsWith(".nft.json"),
      );
      expect(files).toContain("middleware.js.nft.json");
      const trace = (name: string): string[] => JSON.parse(read(join(root, name))).files;
      for (const name of files) {
        const native = trace(name).filter((file) =>
          /\/node_modules\/(?:libsql\/|@libsql\/[^/]+\/.*\.node$)/.test(file.replaceAll("\\", "/")),
        );
        expect(native, name).toEqual([]);
      }
      expect(trace("app/api/og/route.js.nft.json")).toContainEqual(
        expect.stringContaining("og-display-subset.ttf"),
      );
      expect(trace("app/api/literary-clock/route.js.nft.json")).toContainEqual(
        expect.stringContaining("literary-clock.json"),
      );
    },
  );
});

describe("deployment contracts", () => {
  it("documents the server-only revocation settings and keeps CLI build inputs available", () => {
    const template = read("apps/web/.env.example");
    for (const key of ["REVOCATION_HUB_URL", "SUBSCRIPTION_SECRET", "PUSH_SECRET"]) {
      expect(template).toMatch(new RegExp("^" + key + "=$", "m"));
    }
    const ignore = read(".vercelignore").split(/\r?\n/);
    for (const path of [
      "apps/",
      "apps/web/",
      "apps/revocation-hub/",
      "tools/",
      "tools/legacy-migration/",
    ]) {
      expect(ignore).not.toContain(path);
    }
  });

  it("pins Node 24 at the project root and the workspace", () => {
    expect(read(".nvmrc").trim()).toBe("24");
    expect(JSON.parse(read("package.json")).engines.node).toBe(">=24 <25");
    expect(JSON.parse(read("apps/web/package.json")).engines.node).toBe("24.x");
    expect(read(".github/workflows/ci.yml")).toContain("node-version: 24");
  });

  it("keeps a bounded independent confirming pass for pending tags", async () => {
    const workflow = await format(read(".github/workflows/cache-drain.yml"), { parser: "yaml" });
    for (const part of [
      'cron: "*/30 * * * *"',
      "workflow_dispatch:",
      "contents: read",
      "cancel-in-progress: false",
      "--request POST",
      "Authorization: Bearer ${REVALIDATE_SECRET}",
      'if [ "$code" != "200" ]',
      ".failed == []",
      '.revalidated | type == "array"',
      "/api/internal/revalidate",
      ".bulkRemaining",
      "<= 1500",
      "sleep 31",
    ])
      expect(workflow).toContain(part);
  });

  it("skips only client/docs pushes since the last successful deployment", () => {
    const command = JSON.parse(read("apps/web/vercel.json")).ignoreCommand;
    expect(command).toBe("node scripts/ignore-build.mjs");
    const script = resolve("apps/web/scripts/ignore-build.mjs");
    const root = mkdtempSync(join(tmpdir(), "powlshaw-diff-"));
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    const commit = (file: string) => {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), file);
      git("add", ".");
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--no-gpg-sign",
        "-qm",
        file,
      );
      return git("rev-parse", "HEAD");
    };
    const check = (previous: string, current: string) =>
      spawnSync(process.execPath, [script], {
        cwd: join(root, "apps/web"),
        env: { ...process.env, VERCEL_GIT_PREVIOUS_SHA: previous, VERCEL_GIT_COMMIT_SHA: current },
      }).status;
    try {
      git("init", "-q");
      const base = commit("apps/web/index.ts");
      commit("apps/client/src/App.tsx");
      const docs = commit("docs/notes.md");
      expect(check(base, docs)).toBe(0);
      expect(check("", docs)).toBe(1);
      expect(check("f".repeat(40), docs)).toBe(1);
      expect(check(docs, docs)).toBe(1);
      commit("packages/db/src/client.ts");
      const head = commit("docs/later.md");
      expect(check(docs, head)).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);
});
