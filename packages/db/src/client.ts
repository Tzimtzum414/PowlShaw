import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient as createWebClient, type Client, type Config } from "@libsql/client/web";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import { drizzle } from "drizzle-orm/libsql/web";
import * as schema from "./schema/index";

const ENABLE_FOREIGN_KEYS = "PRAGMA foreign_keys = ON";

/** 01 §4 R3 — exact PRAGMA order for local SQLite connections. */
export const SQLITE_PRAGMAS = [
  "PRAGMA journal_mode = WAL",
  "PRAGMA synchronous = NORMAL",
  "PRAGMA busy_timeout = 5000",
  ENABLE_FOREIGN_KEYS,
  "PRAGMA temp_store = MEMORY",
] as const;

export type PowlshawDatabase = LibSQLDatabase<typeof schema>;

/** Re-exported so app code never needs a direct @libsql/client dependency. */
export type LibsqlClient = Client;

function isLocalDatabase(url: string): boolean {
  return url === ":memory:" || url.startsWith("file:");
}

/** Keep the synchronous factory used by scripts. Only SQLite needs the native addon. */
export function createLibsqlClient(config: Config): Client {
  if (isLocalDatabase(config.url)) {
    // Middleware doesn't apply route trace exclusions. Resolve from this workspace
    // package at runtime, including in local Next builds with pnpm's isolated linker.
    const local = createRequire(import.meta.url)(
      /* webpackIgnore: true */ "@libsql/client",
    ) as typeof import("@libsql/client");
    return local.createClient(config);
  }
  return createWebClient(config);
}

export interface DatabaseHandle {
  client: Client;
  db: PowlshawDatabase;
  url: string;
}

export interface DatabaseConfig {
  url?: string;
  authToken?: string;
}

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export function localDatabaseUrl(root = REPO_ROOT): string {
  const dir = process.env["POWLSHAW_LOCAL_DATA_DIR"] ?? resolve(root, ".local-data");
  return `file:${resolve(dir, "local.db").replace(/\\/g, "/")}`;
}

export function resolveDatabaseConfig(env: NodeJS.ProcessEnv = process.env): DatabaseConfig {
  const configured = env["TURSO_DATABASE_URL"]?.trim() || env["POWLSHAW_DB_URL"]?.trim();
  if (
    env["VERCEL"] === "1" &&
    env["VERCEL_ENV"] === "production" &&
    (!configured || isLocalDatabase(configured))
  ) {
    throw new Error("Vercel production requires a remote TURSO_DATABASE_URL");
  }
  const url = configured || localDatabaseUrl();
  const authToken = env["TURSO_AUTH_TOKEN"]?.trim();
  return authToken ? { url, authToken } : { url };
}

export async function applyPragmas(client: Client): Promise<void> {
  // Turso rejects the local SQLite tuning PRAGMAs. Keep the FK enablement and check.
  const statements = client.protocol === "file" ? SQLITE_PRAGMAS : [ENABLE_FOREIGN_KEYS];
  for (const statement of statements) {
    // Parallel prerender workers can meet WAL recovery before busy_timeout is set.
    for (let attempt = 0; ; attempt++) {
      try {
        await client.execute(statement);
        break;
      } catch (error) {
        if (
          statement !== SQLITE_PRAGMAS[0] ||
          attempt >= 5 ||
          !(error instanceof Error && "code" in error && error.code === "SQLITE_BUSY")
        )
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
      }
    }
  }
  // WAL is unavailable for :memory: databases; the remaining pragmas must still hold.
  const fk = await client.execute("PRAGMA foreign_keys");
  const value = Number(fk.rows[0]?.["foreign_keys"] ?? 0);
  if (value !== 1) {
    throw new Error("PRAGMA foreign_keys could not be enabled");
  }
}

export async function createDatabase(
  config: DatabaseConfig = resolveDatabaseConfig(),
): Promise<DatabaseHandle> {
  const url = config.url ?? localDatabaseUrl();
  if (url.startsWith("file:")) {
    const filePath = url.slice("file:".length);
    if (filePath !== ":memory:") {
      mkdirSync(dirname(filePath), { recursive: true });
    }
  }
  const client = createLibsqlClient({ ...config, url });
  try {
    await applyPragmas(client);
    const db = drizzle(client, { schema });
    return { client, db, url };
  } catch (error) {
    client.close();
    throw error;
  }
}

export async function createMemoryDatabase(): Promise<DatabaseHandle> {
  return createDatabase({ url: ":memory:" });
}

let shared: Promise<DatabaseHandle> | undefined;

/** Process-wide lazily opened handle used by Route Handlers and Server Actions. */
export function getDatabase(): Promise<DatabaseHandle> {
  if (!shared) {
    const pending = createDatabase().catch((error) => {
      if (shared === pending) {
        shared = undefined;
      }
      throw error;
    });
    shared = pending;
  }
  return shared;
}

export async function closeDatabase(handle: DatabaseHandle): Promise<void> {
  handle.client.close();
  if (shared && (await shared) === handle) {
    shared = undefined;
  }
}
