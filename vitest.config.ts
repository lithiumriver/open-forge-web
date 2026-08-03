import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import tsconfigPaths from "vite-tsconfig-paths";

// Resolve `server-only` / `client-only` to an empty stub under Node so that
// server modules (e.g. `@/lib/env`, `@/lib/db`) can be imported directly in
// unit tests without the guard throwing. In the real Next.js build the guard
// still applies to client bundles.
const emptyStub = fileURLToPath(
  new URL("./tests/stubs/empty.ts", import.meta.url),
);

export default defineConfig({
  plugins: [tsconfigPaths()],
  resolve: {
    alias: {
      "server-only": emptyStub,
      "client-only": emptyStub,
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    globals: true,
  },
});
