import { defineConfig } from 'vitest/config';

const workspaceSourceConditions = ['source', 'node', 'development|production'];

export default defineConfig({
  ssr: {
    resolve: {
      conditions: workspaceSourceConditions,
    },
  },
  test: {
    globals: true,
    environment: 'node',
    testTimeout: 10000,
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['./test/isolate-host-env.ts'],
  },
});
