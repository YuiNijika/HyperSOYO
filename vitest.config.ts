import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@hypersoyo/contracts': fileURLToPath(
        new URL('./packages/contracts/src/index.ts', import.meta.url),
      ),
      '@hypersoyo/core': fileURLToPath(
        new URL('./packages/core/src/index.ts', import.meta.url),
      ),
      '@hypersoyo/sdk': fileURLToPath(
        new URL('./packages/sdk/src/index.ts', import.meta.url),
      ),
      '@hypersoyo/cli': fileURLToPath(
        new URL('./packages/cli/src/index.ts', import.meta.url),
      ),
      '@hypersoyo/fastify': fileURLToPath(
        new URL('./packages/adapters/fastify/src/index.ts', import.meta.url),
      ),
      '@hypersoyo/plugin-base': fileURLToPath(
        new URL('./plugins/base/src/index.ts', import.meta.url),
      ),
      '@hypersoyo/plugin-logger': fileURLToPath(
        new URL('./plugins/logger/src/index.ts', import.meta.url),
      ),
      '@hypersoyo/plugin-config': fileURLToPath(
        new URL('./plugins/config/src/index.ts', import.meta.url),
      ),
      '@hypersoyo/plugin-event': fileURLToPath(
        new URL('./plugins/event/src/index.ts', import.meta.url),
      ),
      '@hypersoyo/plugin-manager': fileURLToPath(
        new URL('./plugins/manager/src/index.ts', import.meta.url),
      ),
      '@hypersoyo/plugin-openapi': fileURLToPath(
        new URL('./plugins/openapi/src/index.ts', import.meta.url),
      ),
      '@hypersoyo/plugin-auth': fileURLToPath(
        new URL('./plugins/auth/src/index.ts', import.meta.url),
      ),
      '@hypersoyo/plugin-security': fileURLToPath(
        new URL('./plugins/security/src/index.ts', import.meta.url),
      ),
      '@hypersoyo/plugin-database': fileURLToPath(
        new URL('./plugins/database/src/index.ts', import.meta.url),
      ),
      '@hypersoyo/plugin-telemetry': fileURLToPath(
        new URL('./plugins/telemetry/src/index.ts', import.meta.url),
      ),
      '@hypersoyo/database-mysql': fileURLToPath(
        new URL('./packages/adapters/database-mysql/src/index.ts', import.meta.url),
      ),
      '@hypersoyo/database-postgres': fileURLToPath(
        new URL('./packages/adapters/database-postgres/src/index.ts', import.meta.url),
      ),
      '@hypersoyo/database-mongodb': fileURLToPath(
        new URL('./packages/adapters/database-mongodb/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    coverage: {
      provider: 'v8',
      include: ['packages/contracts/src/**/*.ts', 'packages/core/src/**/*.ts', 'plugins/*/src/**/*.ts'],
      exclude: ['packages/core/src/isolation/**', 'packages/core/src/isolation-entry.ts'],
      reporter: ['text', 'json-summary'],
      thresholds: {
        lines: 80,
        statements: 78,
        functions: 80,
        branches: 70,
      },
    },
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    clearMocks: true,
    restoreMocks: true,
  },
});
