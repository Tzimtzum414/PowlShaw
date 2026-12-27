import type { CustomReadingFont } from "../ports/types";

type Saved = { id: string; file: File };
async function store(action: (s: IDBObjectStore) => IDBRequest) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("ps-v3-reader-fonts", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("fonts", { keyPath: "id" });
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  try {
    return await new Promise<Saved[]>((resolve, reject) => {
      const tx = db.transaction("fonts", "readwrite");
      const request = action(tx.objectStore("fonts"));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
export function browserFonts() {
  const fonts = new Map<string, CustomReadingFont>();
  const persistent = typeof indexedDB !== "undefined";
  function register({ id, file }: Saved) {
    const value = {
      id,
      name: file.name.replace(/\.[^.]+$/, ""),
      family: "PowlShawCustom_" + id,
      fileName: file.name,
      url: URL.createObjectURL(file),
      bytes: file.size,
    };
    fonts.set(id, value);
    return value;
  }
  let loaded: Promise<void> | undefined;
  function load() {
    return (loaded ??= persistent
      ? store((s) => s.getAll())
          .then((rows) => {
            for (const row of rows)
              if (/^[a-f0-9]{32}$/.test(row.id) && row.file instanceof File) register(row);
          })
          .catch((e) => {
            loaded = undefined;
            throw e;
          })
      : Promise.resolve());
  }
  return {
    async list() {
      await load();
      return [...fonts.values()];
    },
    async add(file: File) {
      await load();
      const row = { id: crypto.randomUUID().replaceAll("-", ""), file };
      if (persistent) await store((s) => s.add(row));
      return register(row);
    },
    async remove(id: string) {
      await load();
      if (persistent) await store((s) => s.delete(id));
      const font = fonts.get(id);
      if (font) URL.revokeObjectURL(font.url);
      fonts.delete(id);
    },
  };
}
