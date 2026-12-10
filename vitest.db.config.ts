import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

/**
 * Database migration tests: execute the real files in supabase/migrations on an
 * in-process PostgreSQL 16 (PGlite). No network and no real database involved.
 * Run with `npm run test:db`.
 */
export default defineConfig({
  // Some DB tests import app code that uses the "@/" alias (e.g. the entitlement resolver).
  resolve: {
    alias: {
      "@": resolve(__dirname, "./src"),
      "server-only": resolve(__dirname, "./src/test/stubs/server-only.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/db/**/*.test.ts"],
    // Each fresh PGlite instance boots a WASM Postgres (~1s).
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
