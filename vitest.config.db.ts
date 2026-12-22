import { defineConfig } from 'vitest/config';

// Integration tests against a real PostgreSQL engine (PGlite): `npm run test:db`.
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['test/**/*.db-spec.ts'],
    globalSetup: ['test/db/global-setup.ts'],
    fileParallelism: false,
    hookTimeout: 120_000,
    testTimeout: 30_000,
  },
});
