import { defineConfig } from "vitest/config";

/**
 * PostgreSQL 17 Docker integration tests (real PostgreSQL, real Supabase roles,
 * separate connections). Run with `npm run test:docker`; needs a Docker engine.
 *
 * Deliberately separate from vitest.config.ts (unit tests) and
 * vitest.db.config.ts (PGlite, PostgreSQL 16, one connection): neither of those
 * picks up tests/docker, and this config picks up nothing else.
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/docker/**/*.docker.test.ts"],
    globalSetup: ["./tests/docker/globalSetup.ts"],
    // One shared container, and suites copy a template database: run files one at a time.
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
