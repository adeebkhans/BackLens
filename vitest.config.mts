import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Test against workspace sources directly so `pnpm test` doesn't need a prior build.
    alias: {
      "@backlens/ir": path.resolve(import.meta.dirname, "packages/ir/src/index.ts"),
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
  },
});
