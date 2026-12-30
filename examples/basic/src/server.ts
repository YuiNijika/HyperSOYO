import { createCoreKernel, createDefaultLogger } from '@hypersoyo/core';
import { FastifyAdapter } from '@hypersoyo/fastify';
import { fileURLToPath } from 'node:url';

function integerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65_535) {
    throw new Error(`${name} must be an integer between 0 and 65535`);
  }
  return value;
}

function managerToken(): string {
  const token = process.env['SYSTEM_MANAGER_TOKEN'];
  if (token === undefined || token.length < 16) {
    throw new Error('SYSTEM_MANAGER_TOKEN must contain at least 16 characters');
  }
  return token;
}

async function main(): Promise<void> {
  const logger = createDefaultLogger();
  const openapiToken = process.env['OPENAPI_TOKEN'];
  if (openapiToken !== undefined && openapiToken.length < 16) {
    throw new Error('OPENAPI_TOKEN must contain at least 16 characters when set');
  }
  const statePath = process.env['RUNTIME_STATE_PATH'];
  const kernel = createCoreKernel({
    logger,
    capabilityGrants: { manager: ['system.manage'], security: ['http.security'] },
    ...(statePath !== undefined ? { runtimeStatePath: statePath } : {}),
    config: {
      manager: { token: managerToken() },
      logger: { level: process.env['LOG_LEVEL'] ?? 'info' },
      config: { values: { app: { name: 'HyperSOYO Example' } } },
      openapi: {
        ...(openapiToken !== undefined ? { token: openapiToken } : {}),
        info: { title: 'HyperSOYO Example API', version: '0.1.0' },
      },
      security: {
        cors: { origins: process.env['CORS_ORIGIN']?.split(',') ?? [] },
      },
      telemetry: {
        ...(process.env['TELEMETRY_TOKEN'] !== undefined ? { token: process.env['TELEMETRY_TOKEN'] } : {}),
        ...(process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] !== undefined
          ? { otlpEndpoint: process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] }
          : {}),
      },
    },
  });
  const adapter = new FastifyAdapter(kernel, {
    bodyLimit: Number(process.env['HTTP_BODY_LIMIT'] ?? 16 * 1024 * 1024),
  });
  let closing = false;

  const close = async (signal: string): Promise<void> => {
    if (closing) {
      return;
    }
    closing = true;
    logger.info('Shutting down example server', { signal });
    await adapter.close();
  };
  const closeOnSignal = (signal: string): void => {
    void close(signal).catch((error: unknown) => {
      logger.error('Example server shutdown failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
    });
  };

  process.once('SIGINT', () => closeOnSignal('SIGINT'));
  process.once('SIGTERM', () => closeOnSignal('SIGTERM'));

  await kernel.load([
    fileURLToPath(new URL('../../../plugins', import.meta.url)),
    fileURLToPath(new URL('../plugins', import.meta.url)),
  ]);
  const address = await adapter.listen({
    port: integerEnv('PORT', 3000),
    host: process.env['HOST'] ?? '127.0.0.1',
  });
  logger.info('HyperSOYO example server listening', { address });
}

await main();
