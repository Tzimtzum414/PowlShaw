import { readingBookMetadata as fields } from "@powlshaw/contracts";
import type { LibsqlClient } from "../db";

type Reader = Pick<LibsqlClient, "execute">;
export type ReadingBookMeta = ReturnType<typeof fields.parse>;
const prefix = "reading.meta.";
export function parseReadingBookMeta(value: unknown): ReadingBookMeta | undefined {
  if (typeof value !== "string") return;
  try {
    return fields.safeParse(JSON.parse(value)).data;
  } catch {
    return;
  }
}
export async function resolveReadingBookMetas(client: Reader, bookIds: readonly string[]) {
  const ids = [...new Set(bookIds)];
  const found = new Map<string, ReadingBookMeta>();
  for (let i = 0; i < ids.length; i += 250) {
    const keys = ids.slice(i, i + 250).map((id) => prefix + id);
    const { rows } = await client.execute({
      sql: `SELECT key,value_json FROM site_settings WHERE key IN (${keys.map(() => "?").join(",")})`,
      args: keys,
    });
    for (const row of rows) {
      const meta = parseReadingBookMeta(row["value_json"]);
      if (meta) found.set(String(row["key"]).slice(prefix.length), meta);
    }
  }
  return found;
}
export async function saveReadingBookMetaInTransaction(
  tx: Reader,
  bookId: string,
  actorId: string | null,
  meta: ReadingBookMeta,
) {
  const updatedAt = new Date().toISOString();
  await tx.execute({
    sql: `INSERT INTO site_settings(key,value_json,updated_by_id,updated_at)
 VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_by_id=excluded.updated_by_id,updated_at=excluded.updated_at`,
    args: [
      prefix + bookId,
      JSON.stringify({ ...fields.parse(meta), updatedAt }),
      actorId,
      updatedAt,
    ],
  });
}
