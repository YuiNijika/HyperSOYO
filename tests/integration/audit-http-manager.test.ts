import type { PluginDefinition } from '@hypersoyo/contracts';
import { createCoreKernel, type CoreKernel } from '@hypersoyo/core';
import { FastifyAdapter } from '@hypersoyo/fastify';
import BasePlugin from '@hypersoyo/plugin-base';
import LoggerPlugin from '@hypersoyo/plugin-logger';
import SystemManagerPlugin from '@hypersoyo/plugin-manager';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefinition, createMetadata, silentLogger } from '../helpers.js';

let adapter: FastifyAdapter | undefined;
let kernel: CoreKernel | undefined;

afterEach(async () => {
  await adapter?.close().catch(() => undefined);
  await kernel?.shutdown().catch(() => undefined);
  adapter = undefined;
  kernel = undefined;
});

describe('Self-audit HTTP shutdown and manager mappings', () => {
  it('lets FastifyAdapter.close terminate a hung route after shutdown drain timeout', async () => {
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => { startedResolve = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    kernel = createCoreKernel({ logger: silentLogger, shutdownDrainTimeoutMs: 30 });
    adapter = new FastifyAdapter(kernel);
    await kernel.register([createDefinition('hanging-http', {
      async register(context) {
        await context.routes.register([{ method: 'GET', url: '/hang', handler: async () => {
          startedResolve();
          await gate;
          return { done: true };
        } }]);
      },
    }, { permissions: ['route.register'] })]);
    const address = await adapter.listen({ port: 0 });
    const request = fetch(`${address}/api/hang`).catch(() => undefined);
    await started;

    try {
      await Promise.race([
        Promise.all([adapter.close(), adapter.close()]),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('adapter.close timed out')), 1500)),
      ]);
    } finally {
      release();
      await request;
    }
  });

  it('maps reload route conflicts to HTTP 409 instead of 500', async () => {
    const token = '{{SECRET_k37gjp2f}}';
    const target: PluginDefinition = {
      metadata: createMetadata('reload-conflict', { permissions: ['route.register'] }),
      instance: { async register() {} },
      instanceFactory: async () => ({
        async register(context: import('@hypersoyo/contracts').PluginContext) {
          await context.routes.register([{ method: 'GET', url: '/owned', handler: () => ({ candidate: true }) }]);
        },
      }),
    };
    kernel = createCoreKernel({
      logger: silentLogger,
      capabilityGrants: { manager: ['system.manage'] },
      config: { manager: { token } },
    });
    adapter = new FastifyAdapter(kernel);
    await kernel.register([
      { metadata: createMetadata('base', { version: '0.1.0', type: 'system' }), instance: new BasePlugin() },
      { metadata: createMetadata('logger', { version: '0.1.0', type: 'system' }), instance: new LoggerPlugin() },
      {
        metadata: createMetadata('manager', {
          version: '0.1.0', type: 'system', dependencies: { base: '^0.1.0', logger: '^0.1.0' },
          permissions: ['route.register', 'system.manage'], routes: { prefix: '/system' },
        }),
        instance: new SystemManagerPlugin(),
      },
      target,
      createDefinition('route-owner', {
        async register(context) { await context.routes.register([{ method: 'GET', url: '/owned', handler: () => ({ owner: true }) }]); },
      }, { permissions: ['route.register'] }),
    ]);

    const response = await adapter.server.inject({
      method: 'POST',
      url: '/system/plugins/reload-conflict/reload',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(409);
  });
});
