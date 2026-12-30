import type { CustomReadingFont } from "../ports/types";

type Saved = { id: string; file: File; digest?: string; aliasIds?: readonly string[] };
const validId = /^[a-f0-9]{32}$/;

async function digestFile(file: File) {
  const buf = await file.arrayBuffer();
  const hash = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function openDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("ps-v3-reader-fonts", 1);
    let expired = false;
    const blocked = () => {
      expired = true;
      clearTimeout(timer);
      reject(new Error("字体库暂时不可用，请关闭其他阅读窗口后重试。"));
    };
    const timer = setTimeout(blocked, 5000);
    request.onblocked = blocked;
    request.onupgradeneeded = () => request.result.createObjectStore("fonts", { keyPath: "id" });
    request.onerror = () => {
      clearTimeout(timer);
      reject(request.error);
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      const db = request.result;
      if (expired) return db.close();
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

// Keep the v1 store. A readwrite transaction serializes the final digest check
// and insert across tabs. Only synchronous IDB requests belong in this callback.
async function transaction<T>(
  mode: IDBTransactionMode,
  apply: (rows: Saved[], store: IDBObjectStore) => T,
): Promise<T> {
  const db = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction("fonts", mode);
      const store = tx.objectStore("fonts");
      const request = store.getAll();
      let result: T;
      let failure: unknown;
      request.onsuccess = () => {
        try {
          const rows = (request.result as Saved[]).filter(
            (row) => validId.test(row.id) && row.file instanceof File,
          );
          result = apply(rows, store);
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(failure ?? tx.error ?? new Error("字体库更新失败"));
    });
  } finally {
    db.close();
  }
}

function aliases(row: Saved) {
  return Array.isArray(row.aliasIds)
    ? row.aliasIds.filter(
        (id): id is string => typeof id === "string" && validId.test(id) && id !== row.id,
      )
    : [];
}

function byDigest(rows: Saved[]) {
  const groups = new Map<string, Saved[]>();
  for (const row of rows) {
    if (!row.digest) continue;
    const matches = groups.get(row.digest) ?? [];
    matches.push(row);
    groups.set(row.digest, matches);
  }
  return groups;
}

// Never remove historical blobs on the strength of cached metadata alone.
async function equalBytes(a: File, b: File) {
  if (a.size !== b.size) return false;
  const chunk = 1024 * 1024;
  for (let start = 0; start < a.size; start += chunk) {
    const left = new Uint8Array(await a.slice(start, start + chunk).arrayBuffer());
    const right = new Uint8Array(await b.slice(start, start + chunk).arrayBuffer());
    if (!left.every((value, index) => value === right[index])) return false;
  }
  return true;
}

async function hydrate(preferredIds?: readonly string[]) {
  const snapshot = await transaction("readonly", (rows) => rows);
  if (!preferredIds) return snapshot;

  const updates = new Map<string, string>();
  for (const row of snapshot) {
    if (row.digest) continue;
    row.digest = await digestFile(row.file);
    updates.set(row.id, row.digest);
  }
  const preferred = preferredIds.filter((id) => validId.test(id)).slice(0, 32);
  const merges: Saved[][] = [];
  for (const group of byDigest(snapshot).values()) {
    if (group.length < 2) continue;
    let winner = group[0]!;
    for (const id of preferred) {
      const selected =
        group.find((row) => row.id === id) ?? group.find((row) => aliases(row).includes(id));
      if (selected) {
        winner = selected;
        break;
      }
    }
    const verified = [winner];
    for (const row of group) {
      if (row !== winner && (await equalBytes(winner.file, row.file))) verified.push(row);
    }
    if (verified.length > 1) merges.push(verified);
  }
  if (!updates.size && !merges.length) return snapshot;

  return transaction("readwrite", (rows, store) => {
    // IDs identify immutable files. Re-read membership and aliases so a
    // concurrent delete or consolidation can never resurrect an old row.
    const live = new Map(rows.map((row) => [row.id, row]));
    const changed = new Set<string>();
    for (const [id, digest] of updates) {
      const row = live.get(id);
      if (row && !row.digest) {
        row.digest = digest;
        changed.add(id);
      }
    }
    const retired: string[] = [];
    for (const group of merges) {
      const [winner, ...copies] = group
        .map(({ id }) => live.get(id))
        .filter((row) => row !== undefined);
      if (!winner || !copies.length) continue;
      const ids = new Set(aliases(winner));
      for (const copy of copies) {
        if (copy.digest !== winner.digest) continue;
        ids.add(copy.id);
        for (const alias of aliases(copy)) ids.add(alias);
        live.delete(copy.id);
        retired.push(copy.id);
      }
      winner.aliasIds = [...ids].filter((id) => !live.has(id));
      changed.add(winner.id);
    }
    for (const id of changed) if (live.has(id)) store.put(live.get(id));
    for (const id of retired) store.delete(id);
    return [...live.values()];
  });
}

export function browserFonts() {
  const fonts = new Map<string, CustomReadingFont>();
  const memory = new Map<string, Saved>();
  const persistent = typeof indexedDB !== "undefined";
  let tail = Promise.resolve();
  function serial<T>(action: () => Promise<T>) {
    const pending = tail.then(action);
    tail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  function register(row: Saved): CustomReadingFont {
    const { id, file } = row;
    const existing = fonts.get(id);
    const aliasIds = aliases(row);
    if (
      existing &&
      (existing.aliasIds?.length ?? 0) === aliasIds.length &&
      aliasIds.every((id, i) => existing.aliasIds?.[i] === id)
    )
      return existing;
    const value = {
      id,
      name: file.name.replace(/\.[^.]+$/, ""),
      family: "PowlShawCustom_" + id,
      fileName: file.name,
      url: existing?.url ?? URL.createObjectURL(file),
      bytes: file.size,
      ...(aliasIds.length ? { aliasIds } : {}),
    };
    fonts.set(id, value);
    return value;
  }

  function release(id: string) {
    const font = fonts.get(id);
    if (font) URL.revokeObjectURL(font.url);
    fonts.delete(id);
  }

  function removeMany(ids: readonly string[]) {
    const removedIds = [...new Set(ids)];
    return serial(async () => {
      function remove(rows: Saved[], store?: IDBObjectStore) {
        const live = new Set(rows.map(({ id }) => id));
        if (removedIds.some((id) => !validId.test(id) || !live.has(id))) {
          throw new Error("字体列表已更新，请重新选择。");
        }
        for (const id of removedIds) {
          if (store) store.delete(id);
          else memory.delete(id);
        }
      }
      if (persistent) await transaction("readwrite", remove);
      else remove([...memory.values()]);
      for (const id of removedIds) release(id);
      return { removedIds, pendingCleanup: 0 };
    });
  }

  return {
    list(preferredIds?: readonly string[]) {
      return serial(async () => {
        if (persistent) {
          const rows = await hydrate(preferredIds);
          const live = new Set(rows.map(({ id }) => id));
          for (const id of fonts.keys()) if (!live.has(id)) release(id);
          for (const row of rows) register(row);
        }
        return [...fonts.values()];
      });
    },
    add(file: File) {
      return serial(async (): Promise<CustomReadingFont> => {
        const digest = await digestFile(file);
        const backfill = new Map<string, string>();
        function insert(rows: Saved[], store?: IDBObjectStore) {
          const legacy = rows.filter((row) => !row.digest && !backfill.has(row.id));
          if (legacy.length) return { legacy };
          for (const row of rows) {
            const hash = backfill.get(row.id);
            if (!row.digest && hash) {
              row.digest = hash;
              store?.put(row);
            }
          }
          const existing = rows.find((row) => row.digest === digest && row.file.size === file.size);
          if (existing) return { row: existing, duplicate: true };
          const row = { id: crypto.randomUUID().replaceAll("-", ""), file, digest };
          if (store) store.add(row);
          else memory.set(row.id, row);
          return { row, duplicate: false };
        }
        // Normal imports take one transaction. If an old client wrote v1
        // rows, end the transaction before hashing, then recheck the store.
        const commit = () =>
          persistent ? transaction("readwrite", insert) : insert([...memory.values()]);
        let result = await commit();
        if (result.legacy) {
          for (const row of result.legacy) backfill.set(row.id, await digestFile(row.file));
          result = await commit();
          if (result.legacy) throw new Error("字体列表已更新，请重试。");
        }
        const value = register(result.row);
        return result.duplicate ? { ...value, duplicate: true } : value;
      });
    },
    removeMany,
    async remove(id: string) {
      await removeMany([id]);
    },
  };
}
