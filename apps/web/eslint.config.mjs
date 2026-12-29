import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: ["src/**/*.{js,jsx,ts,tsx}"],
    ignores: ["src/components/primitives/IntentLink.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "next/link",
              allowTypeImports: true,
              message: "Use @/components/primitives/IntentLink to respect the prefetch budget.",
            },
          ],
        },
      ],
    },
  },
  globalIgnores([".next/**", ".next-stale-*/**", "data/**", "public/uploads/**"]),
]);
