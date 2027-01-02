import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const webRequire = createRequire(new URL("./apps/web/package.json", import.meta.url));
const clientRequire = createRequire(new URL("./apps/client/package.json", import.meta.url));

export default defineConfig({
  resolve: {
    // Resolve @/* against the importing app's tsconfig (client or web).
    tsconfigPaths: true,
    alias: [
      // Tests run from the workspace root; Next is declared by the web package,
      // and React / Tauri APIs are declared by the client package.
      { find: /^next\/server$/, replacement: webRequire.resolve("next/server") },
      { find: /^react$/, replacement: clientRequire.resolve("react") },
      {
        find: /^@tauri-apps\/api\/core$/,
        replacement: clientRequire.resolve("@tauri-apps/api/core"),
      },
      {
        find: /^@tauri-apps\/api\/event$/,
        replacement: clientRequire.resolve("@tauri-apps/api/event"),
      },
      {
        find: "@powlshaw/contracts",
        replacement: fileURLToPath(new URL("./packages/contracts/src/index.ts", import.meta.url)),
      },
      {
        find: "@powlshaw/reader-core/share-card",
        replacement: fileURLToPath(
          new URL("./packages/reader-core/src/share-card.ts", import.meta.url),
        ),
      },
      {
        find: "@powlshaw/reader-core",
        replacement: fileURLToPath(new URL("./packages/reader-core/src/index.ts", import.meta.url)),
      },
      {
        find: "@powlshaw/reader-foliate",
        replacement: fileURLToPath(
          new URL("./packages/reader-foliate/src/index.ts", import.meta.url),
        ),
      },
      {
        find: "@powlshaw/asset-pipeline",
        replacement: fileURLToPath(new URL("./tools/asset-pipeline/src/index.ts", import.meta.url)),
      },
    ],
  },
  test: {
    include: [
      "tests/**/*.test.ts",
      "packages/**/*.test.ts",
      "tools/**/*.test.ts",
      "apps/continuity/*.test.mjs",
    ],
    environment: "node",
    // @libsql/client ships a native addon that can segfault a worker thread at
    // exit; fork isolation keeps the vitest process exit code truthful.
    pool: "forks",
  },
});
