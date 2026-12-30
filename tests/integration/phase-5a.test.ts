import type {
  HyperPlugin,
  PluginDefinition,
} from '@hypersoyo/contracts';
import {
  PluginState,
} from '@hypersoyo/contracts';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RuntimeStateStore } from '@hypersoyo/core';
import { createCoreKernel, type CoreKernel } from '@hypersoyo/core';
import { FastifyAdapter } from '@hypersoyo/fastify';
import BasePlugin from '@hypersoyo/plugin-base';
import LoggerPlugin from '@hypersoyo/plugin-logger';
import SystemManagerPlugin from '@hypersoyo/plugin-manager';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefinition, createMetadata, silentLogger } from '../helpers.js';

const temporaryDirectories: string[] = [];
let kernel: CoreKernel | undefined;
let adapter: FastifyAdapter | undefined;

afterEach(async () => {
  await adapter?.close().catch(() => undefined);
  if (kernel !== undefined && adapter === undefined) await kernel.shutdown().catch(() => undefined);
  adapter = undefined;
  kernel = undefined;
  await Promise.all(temporaryDirectories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function factoryPlugin(
  name: string,
  permissions: readonly string[],
  create: () => HyperPlugin,
): PluginDefinition {
  const initial = create();
  return {
    ...createDefinition(name, initial, { permissions: [...permissions] }),
    instanceFactory: create,
  };
}

describe('Phase 5A instance ownership and retry', () => {
  it('cleans only the disabled instance across routes, services, events and HTTP hooks', async () => {
    kernel = createCoreKernel({ logger: silentLogger });
    adapter = new FastifyAdapter(kernel);
    let countA = 0;
    let countB = 0;
    let contextA: import('@hypersoyo/contracts').PluginContext | undefined;
    let contextB: import('@hypersoyo/contracts').PluginContext | undefined;
    const make = (name: string, onCount: () => void, save: (context: import('@hypersoyo/contracts').PluginContext) => void) => ({
      async register(context: import('@hypersoyo/contracts').PluginContext) {
        save(context);
        context.services.provide(`${name}.service`, { name });
        context.events.on('shared.event', () => { onCount(); });
        context.http.onSend((_request, response) => response.setHeader(`x-${name}`, 'yes'));
        await context.routes.register([{ method: 'GET', url: `/${name}`, handler: () => ({ name }) }]);
      },
    });
    await kernel.register([
      factoryPlugin('alpha', ['route.register', 'event.subscribe', 'http.register'], () => make('alpha', () => { countA += 1; }, (ctx) => { contextA = ctx; })),
      factoryPlugin('beta', ['route.register', 'event.subscribe', 'http.register'], () => make('beta', () => { countB += 1; }, (ctx) => { contextB = ctx; })),
    ]);

    expect((await adapter.server.inject({ method: 'GET', url: '/api/alpha' })).headers['x-alpha']).toBe('yes');
    await kernel.plugins.disable('alpha');
    expect(contextB?.services.resolve<{ name: string }>('beta.service').name).toBe('beta');
    expect(() => contextA?.services.resolve('alpha.service')).toThrowError();
    expect((await adapter.server.inject({ method: 'GET', url: '/api/alpha' })).statusCode).toBe(404);
    const beta = await adapter.server.inject({ method: 'GET', url: '/api/beta' });
    expect(beta.statusCode).toBe(200);
    expect(beta.headers['x-beta']).toBe('yes');
    expect(beta.headers['x-alpha']).toBeUndefined();
    await kernel.events.emit('shared.event', {});
    expect({ countA, countB }).toEqual({ countA: 0, countB: 1 });
  });

  it('rebuilds new instances on FAILED retry, increments generation and cleans failed routes', async () => {
    let attempt = 0;
    const instances: HyperPlugin[] = [];
    const create = (): HyperPlugin => {
      attempt += 1;
      const current = attempt;
      const instance: HyperPlugin = {
        async register(context) {
          await context.routes.register([{ method: 'GET', url: '/retry', handler: () => ({ current }) }]);
          if (current < 3) throw new Error(`failure ${current}`);
        },
      };
      instances.push(instance);
      return instance;
    };
    kernel = createCoreKernel({ logger: silentLogger });
    adapter = new FastifyAdapter(kernel);
    await expect(kernel.register([factoryPlugin('retrying', ['route.register'], create)]))
      .rejects.toMatchObject({ code: 'PLUGIN_BATCH_INITIALIZATION' });
    expect(kernel.plugins.get('retrying').state).toBe(PluginState.FAILED);
    const firstId = kernel.plugins.get('retrying').instanceId;

    await expect(kernel.plugins.enable('retrying')).rejects.toMatchObject({ code: 'PLUGIN_INITIALIZATION' });
    expect(kernel.plugins.get('retrying').generation).toBe(2);
    expect(kernel.plugins.get('retrying').state).toBe(PluginState.FAILED);
    await kernel.plugins.enable('retrying');

    const snapshot = kernel.plugins.get('retrying');
    expect(snapshot.state).toBe(PluginState.READY);
    expect(snapshot.generation).toBe(3);
    expect(snapshot.instanceId).not.toBe(firstId);
    expect(instances).toHaveLength(3);
    expect(kernel.routes.list()).toEqual([{ pluginName: 'retrying', method: 'GET', url: '/api/retry' }]);
    expect((await adapter.server.inject({ method: 'GET', url: '/api/retry' })).json()).toEqual({ current: 3 });
  });
});

describe('Phase 5A request draining and protection', () => {
  it('drains active requests, returns 503 to new ones, then removes routes', async () => {
    const started = deferred();
    const release = deferred();
    let handlerCalls = 0;
    kernel = createCoreKernel({ logger: silentLogger, drainTimeoutMs: 1000 });
    adapter = new FastifyAdapter(kernel);
    await kernel.register([factoryPlugin('slow', ['route.register'], () => ({
      async register(context) {
        await context.routes.register([{ method: 'GET', url: '/slow', handler: async () => {
          handlerCalls += 1;
          started.resolve();
          await release.promise;
          return { ok: true };
        } }]);
      },
    }))]);

    const slowResponse = adapter.server.inject({ method: 'GET', url: '/api/slow' });
    await started.promise;
    let settled = false;
    const disabling = kernel.plugins.disable('slow').then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(kernel.plugins.get('slow').state).toBe(PluginState.DRAINING);

    const rejected = await adapter.server.inject({ method: 'GET', url: '/api/slow' });
    expect(rejected.statusCode).toBe(503);
    expect(rejected.json().message).toBe('PLUGIN_DRAINING');
    expect(rejected.headers['retry-after']).toBe('1');
    expect(handlerCalls).toBe(1);

    release.resolve();
    expect((await slowResponse).statusCode).toBe(200);
    await disabling;
    expect(kernel.plugins.get('slow').state).toBe(PluginState.DISABLED);
    expect((await adapter.server.inject({ method: 'GET', url: '/api/slow' })).statusCode).toBe(404);
  });

  it('restores READY and request acceptance on drain timeout without disposing context', async () => {
    const started = deferred();
    const release = deferred();
    kernel = createCoreKernel({ logger: silentLogger, drainTimeoutMs: 30 });
    adapter = new FastifyAdapter(kernel);
    await kernel.register([factoryPlugin('drain-timeout', ['route.register'], () => ({
      async register(context) {
        await context.routes.register([{ method: 'GET', url: '/work', handler: async (request) => {
          if (request.query['fast'] === '1') return { fast: true };
          started.resolve();
          await release.promise;
          return { slow: true };
        } }]);
      },
    }))]);

    const slow = adapter.server.inject({ method: 'GET', url: '/api/work' });
    await started.promise;
    await expect(kernel.plugins.disable('drain-timeout')).rejects.toMatchObject({
      code: 'PLUGIN_DRAIN_TIMEOUT',
    });
    expect(kernel.plugins.get('drain-timeout').state).toBe(PluginState.READY);
    expect((await adapter.server.inject({ method: 'GET', url: '/api/work?fast=1' })).json()).toEqual({ fast: true });
    release.resolve();
    expect((await slow).statusCode).toBe(200);
  });

  it('protects Manager from self disable/unload through HTTP', async () => {
    const token = '{{SECRET_7x7m3f5k}}';
    const headers = { authorization: `Bearer ${token}` };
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
          version: '0.1.0', type: 'system',
          dependencies: { base: '^0.1.0', logger: '^0.1.0' },
          permissions: ['route.register', 'system.manage'],
          routes: { prefix: '/system' },
        }),
        instance: new SystemManagerPlugin(),
      },
    ]);
    const disabled = await adapter.server.inject({ method: 'POST', url: '/system/plugins/manager/disable', headers });
    expect(disabled.statusCode).toBe(409);
    const removed = await adapter.server.inject({ method: 'DELETE', url: '/system/plugins/manager', headers });
    expect(removed.statusCode).toBe(409);
    expect((await adapter.server.inject({ method: 'GET', url: '/system/plugins', headers })).statusCode).toBe(200);
  });

  it('forces cleanup after shutdown drain timeout so shutdown cannot hang forever', async () => {
    const started = deferred();
    const release = deferred();
    kernel = createCoreKernel({ logger: silentLogger, drainTimeoutMs: 100, shutdownDrainTimeoutMs: 20 });
    adapter = new FastifyAdapter(kernel);
    await kernel.register([factoryPlugin('shutdown-hang', ['route.register'], () => ({
      async register(context) {
        await context.routes.register([{ method: 'GET', url: '/hang', handler: async () => {
          started.resolve();
          await release.promise;
          return { done: true };
        } }]);
      },
    }))]);
    const pending = adapter.server.inject({ method: 'GET', url: '/api/hang' });
    await started.promise;
    await kernel.shutdown();
    expect(kernel.plugins.get('shutdown-hang').state).toBe(PluginState.DISPOSED);
    release.resolve();
    await pending;
  });
});

describe('Phase 5A remove, ESM freshness and runtime state persistence', () => {
  it('removes runtime registration via DELETE and permits clean re-registration', async () => {
    const token = '{{SECRET_eiikxh5h}}';
    const headers = { authorization: `Bearer ${token}` };
    kernel = createCoreKernel({
      logger: silentLogger,
      capabilityGrants: { manager: ['system.manage'] },
      config: { manager: { token } },
    });
    adapter = new FastifyAdapter(kernel);
    const managerDefinition: PluginDefinition = {
      metadata: createMetadata('manager', {
        version: '0.1.0', type: 'system',
        dependencies: { base: '^0.1.0', logger: '^0.1.0' },
        permissions: ['route.register', 'system.manage'], routes: { prefix: '/system' },
      }),
      instance: new SystemManagerPlugin(),
    };
    const makeTemp = () => factoryPlugin('temporary', ['route.register'], () => ({
      async register(context) { await context.routes.register([{ method: 'GET', url: '/temp', handler: () => ({ ok: true }) }]); },
    }));
    await kernel.register([
      { metadata: createMetadata('base', { version: '0.1.0', type: 'system' }), instance: new BasePlugin() },
      { metadata: createMetadata('logger', { version: '0.1.0', type: 'system' }), instance: new LoggerPlugin() },
      managerDefinition,
      makeTemp(),
    ]);

    const response = await adapter.server.inject({ method: 'DELETE', url: '/system/plugins/temporary', headers });
    expect(response.statusCode).toBe(200);
    expect(response.json().data.state).toBe('disposed');
    expect(() => kernel!.plugins.get('temporary')).toThrowError();
    expect((await adapter.server.inject({ method: 'GET', url: '/api/temp' })).statusCode).toBe(404);
    await kernel.register([makeTemp()]);
    expect(kernel.plugins.get('temporary').state).toBe(PluginState.READY);
  });

  it('loads fresh ESM code from instanceFactory after file changes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hypersoyo-esm-'));
    temporaryDirectories.push(root);
    const manifest = {
      name: 'fresh-esm', displayName: 'Fresh', description: 'fresh', version: '1.0.0',
      apiVersion: '1', main: 'index.mjs', type: 'business', enabled: true,
      dependencies: {}, children: [], permissions: [],
    };
    await writeFile(join(root, 'plugin.json'), JSON.stringify(manifest));
    await writeFile(join(root, 'index.mjs'), 'export default class { constructor(){ this.code = "v1"; } async register(){} }\n');
    const { FilePluginLoader } = await import('@hypersoyo/core');
    const loader = new FilePluginLoader();
    const [discovered] = await loader.discover(root);
    const definition = await loader.load(discovered!);
    await writeFile(join(root, 'index.mjs'), 'export default class { constructor(){ this.code = "v2"; } async register(){} }\n');
    const fresh = await definition.instanceFactory?.();
    expect(fresh && 'code' in fresh ? fresh.code : undefined).toBe('v2');
  });

  it('persists disabled/enabled state atomically across kernel restarts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hypersoyo-state-'));
    temporaryDirectories.push(root);
    const file = join(root, 'runtime-state.json');
    const plugin = () => factoryPlugin('persisted', [], () => ({ async register() {} }));

    const first = createCoreKernel({ logger: silentLogger, runtimeStatePath: file });
    await first.register([plugin()]);
    await first.plugins.disable('persisted');
    await first.shutdown();
    expect(JSON.parse(await readFile(file, 'utf8')).persisted.enabled).toBe(false);

    const second = createCoreKernel({ logger: silentLogger, runtimeStatePath: file });
    await second.register([plugin()]);
    expect(second.plugins.get('persisted').state).toBe(PluginState.DISABLED);
    await second.plugins.enable('persisted');
    expect(second.plugins.get('persisted').state).toBe(PluginState.READY);
    await second.shutdown();

    const third = createCoreKernel({ logger: silentLogger, runtimeStatePath: file });
    await third.register([plugin()]);
    expect(third.plugins.get('persisted').state).toBe(PluginState.READY);
    await third.shutdown();
  });

  it('reports persistence failure with the real current runtime state', async () => {
    class FailingStore extends RuntimeStateStore {
      public override async load(): Promise<void> {}
      public override get(): boolean | undefined { return undefined; }
      public override async setEnabled(): Promise<void> { throw new Error('disk full'); }
    }
    kernel = createCoreKernel({ logger: silentLogger, runtimeStateStore: new FailingStore('unused') });
    await kernel.register([factoryPlugin('write-fail', [], () => ({ async register() {} }))]);
    await expect(kernel.plugins.disable('write-fail')).rejects.toMatchObject({
      code: 'RUNTIME_STATE_PERSISTENCE',
      details: { currentState: 'disabled' },
    });
    expect(kernel.plugins.get('write-fail').state).toBe(PluginState.DISABLED);
  });
});
