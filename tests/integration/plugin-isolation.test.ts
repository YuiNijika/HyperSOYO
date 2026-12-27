import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCoreKernel, type CoreKernel } from '@hypersoyo/core';
import { FastifyAdapter } from '@hypersoyo/fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefinition, silentLogger } from '../helpers.js';

const directories: string[] = [];
const adapters: FastifyAdapter[] = [];
const kernels: CoreKernel[] = [];

afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.close().catch(() => undefined)));
  await Promise.all(kernels.splice(0).map((kernel) => kernel.shutdown().catch(() => undefined)));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function writeIsolatedPlugin(name = 'isolated-sample'): Promise<string> {
  const directory = join(await mkdtemp(join(tmpdir(), 'hypersoyo-iso-')), 'plugin');
  directories.push(join(directory, '..'));
  await mkdir(directory);
  await writeFile(join(directory, 'plugin.json'), JSON.stringify({
    name, displayName: 'Isolated', description: 'rpc isolated test', version: '1.0.0',
    apiVersion: '1', main: 'index.mjs', type: 'business', enabled: true,
    dependencies: {}, children: [],
    permissions: ['route.register', 'event.subscribe', 'http.register'],
  }));
  await writeFile(join(directory, 'index.mjs'), `
import { isMainThread, threadId } from 'node:worker_threads';
export default class Sample {
  constructor() { this.events = 0; }
  async register(context) {
    context.logger.info('isolated logger message');
    context.services.provide('local.calc', { plus: (a, b) => a + b });
    context.events.on('isolated.ping', (event) => { this.events += event.payload.amount ?? 1; });
    context.http.onSend((_request, response) => response.setHeader('x-isolated', 'rpc'));
    await context.routes.register([
      { method: 'GET', url: '/hello', handler: async () => ({
          isMainThread, threadId, pid: process.pid,
          suffix: context.config['suffix'] ?? 'none',
          sum: context.services.resolve('local.calc').plus(2, 3),
        }) },
      { method: 'GET', url: '/events', handler: async () => ({ events: this.events }) },
      { method: 'GET', url: '/reject', handler: async () => {
          const error = new Error('rejected by isolated plugin');
          error.statusCode = 422;
          error.responseCode = 'ISOLATED_REJECTION';
          throw error;
        } },
      { method: 'GET', url: '/hang', handler: async () => new Promise(() => {}) },
      { method: 'GET', url: '/exit', handler: async () => {
          setTimeout(() => process.exit(23), 20);
          return { exiting: true };
        } },
    ]);
  }
}
`);
  return directory;
}

describe('Worker Thread and Child Process RPC isolation', () => {
  it.each(['worker', 'process'] as const)('runs real plugins over %s RPC with lifecycle cleanup', async (kind) => {
    const pluginDir = await writeIsolatedPlugin(`isolated-${kind}`);
    const kernel = createCoreKernel({
      logger: silentLogger,
      config: { [`isolated-${kind}`]: { suffix: kind } },
    });
    kernels.push(kernel);
    const adapter = new FastifyAdapter(kernel);
    adapters.push(adapter);
    await kernel.loadIsolated(pluginDir, { kind, rpcTimeoutMs: 5000 });

    const response = await adapter.server.inject({ method: 'GET', url: '/api/hello' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['x-isolated']).toBe('rpc');
    expect(response.json()).toMatchObject({
      isMainThread: kind === 'process',
      suffix: kind,
      sum: 5,
    });
    if (kind === 'worker') expect(response.json().threadId).toBeGreaterThan(0);

    await kernel.events.emit('isolated.ping', { amount: 1 });
    expect((await adapter.server.inject({ method: 'GET', url: '/api/events' })).json()).toEqual({ events: 1 });

    const rejected = await adapter.server.inject({ method: 'GET', url: '/api/reject' });
    expect(rejected.statusCode).toBe(422);
    expect(rejected.json()).toEqual({ code: 422, message: 'ISOLATED_REJECTION', data: null });

    await kernel.plugins.disable(`isolated-${kind}`);
    expect((await adapter.server.inject({ method: 'GET', url: '/api/hello' })).statusCode).toBe(404);
    await kernel.plugins.enable(`isolated-${kind}`);
    expect((await adapter.server.inject({ method: 'GET', url: '/api/hello' })).statusCode).toBe(200);
  });

  it('filters parent --input-type execArgv so eval-based hosts can spawn file workers', async () => {
    const pluginDir = await writeIsolatedPlugin('worker-exec-argv');
    const kernel = createCoreKernel({ logger: silentLogger });
    kernels.push(kernel);
    const adapter = new FastifyAdapter(kernel);
    adapters.push(adapter);
    process.execArgv.push('--input-type=module');
    try {
      await kernel.loadIsolated(pluginDir, { kind: 'worker', rpcTimeoutMs: 5000 });
    } finally {
      const index = process.execArgv.indexOf('--input-type=module');
      if (index >= 0) process.execArgv.splice(index, 1);
    }
    expect((await adapter.server.inject({ method: 'GET', url: '/api/hello' })).statusCode).toBe(200);
  });

  it('marks a crashed worker FAILED, removes its routes, keeps healthy plugins, and recovers via enable', async () => {
    const pluginDir = await writeIsolatedPlugin('worker-crash');
    const kernel = createCoreKernel({ logger: silentLogger });
    kernels.push(kernel);
    const adapter = new FastifyAdapter(kernel);
    adapters.push(adapter);
    await kernel.loadIsolated(pluginDir, { kind: 'worker', rpcTimeoutMs: 5000 });
    await kernel.register([createDefinition('healthy-neighbor', {
      async register(context) { await context.routes.register([{ method: 'GET', url: '/healthy', handler: () => ({ healthy: true }) }]); },
    }, { permissions: ['route.register'] })]);

    await adapter.server.inject({ method: 'GET', url: '/api/exit' }).catch(() => undefined);
    await vi.waitFor(() => expect(kernel!.plugins.get('worker-crash').state).toBe('failed'), { timeout: 5000 });

    expect(kernel.routes.list('worker-crash')).toEqual([]);
    expect((await adapter.server.inject({ method: 'GET', url: '/api/healthy' })).json()).toEqual({ healthy: true });
    await kernel.plugins.enable('worker-crash');
    expect(kernel.plugins.get('worker-crash').state).toBe('ready');
    expect((await adapter.server.inject({ method: 'GET', url: '/api/hello' })).statusCode).toBe(200);
  });

  it('kills a hung isolated worker on RPC timeout and reports plugin failure', async () => {
    const pluginDir = await writeIsolatedPlugin('worker-timeout');
    const kernel = createCoreKernel({ logger: silentLogger });
    kernels.push(kernel);
    const adapter = new FastifyAdapter(kernel);
    adapters.push(adapter);
    await kernel.loadIsolated(pluginDir, { kind: 'worker', rpcTimeoutMs: 120 });

    const response = await adapter.server.inject({ method: 'GET', url: '/api/hang' });
    expect(response.statusCode).toBe(500);
    await vi.waitFor(() => expect(kernel!.plugins.get('worker-timeout').state).toBe('failed'), { timeout: 5000 });
    expect(kernel.routes.list('worker-timeout')).toEqual([]);
  });
});
