import type { PluginContext, RouteRegistry, EventBus, PluginDefinition } from '@hypersoyo/contracts';
import { createCoreKernel, type CoreKernel } from '@hypersoyo/core';
import { FastifyAdapter } from '@hypersoyo/fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefinition, createMetadata, silentLogger } from '../helpers.js';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let kernel: CoreKernel | undefined;
let adapter: FastifyAdapter | undefined;
const temporary: string[] = [];

afterEach(async () => {
  await adapter?.close().catch(() => undefined);
  adapter = undefined;
  kernel = undefined;
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('Self-audit lifecycle invariants', () => {
  it('ignores stale failure reports from retired instance IDs and makes shutdown idempotent', async () => {
    kernel = createCoreKernel({ logger: silentLogger });
    const oldInstance = { async register() {} };
    await kernel.register([{
      metadata: createMetadata('stale-report'),
      instance: oldInstance,
      instanceFactory: async () => ({ async register() {} }),
    }]);
    const oldId = kernel.plugins.get('stale-report').instanceId;
    await kernel.plugins.reload('stale-report');
    const currentId = kernel.plugins.get('stale-report').instanceId;
    expect(currentId).not.toBe(oldId);
    kernel.plugins.reportFailure('stale-report', new Error('late old worker exit'), oldId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(kernel.plugins.get('stale-report').state).toBe('ready');
    await Promise.all([kernel.shutdown(), kernel.shutdown()]);
    expect(kernel.plugins.get('stale-report').state).toBe('disposed');
  });
  it('deeply freezes exposed plugin metadata/config and prevents permission self-escalation', async () => {
    const permissions = ['audit.base'];
    const config = { nested: { allowed: false } };
    let attemptedEscalation = false;
    kernel = createCoreKernel({ logger: silentLogger, config: { 'freeze-test': config } });
    const definition: PluginDefinition = {
      metadata: { ...createMetadata('freeze-test'), permissions },
      instance: {
        async register(context) {
          try { (context.plugin.permissions as string[]).push('route.register'); } catch { attemptedEscalation = true; }
          try { (context.config['nested'] as { allowed: boolean }).allowed = true; } catch { /* frozen */ }
        },
      },
    };
    await kernel.register([definition]);
    expect(attemptedEscalation).toBe(true);
    expect(kernel.plugins.get('freeze-test').metadata.permissions).toEqual(['audit.base']);
    expect(config.nested.allowed).toBe(false);
    expect(() => (kernel!.plugins.get('freeze-test').metadata.permissions as string[]).push('admin')).toThrowError();
  });

  it('bounds shutdown when a plugin onDisable hook hangs forever', async () => {
    kernel = createCoreKernel({ logger: silentLogger, shutdownDrainTimeoutMs: 30 });
    await kernel.register([createDefinition('stuck-disable', {
      async register() {},
      async onDisable() { return new Promise<void>(() => undefined); },
    })]);
    const shutdownPromise = kernel.shutdown();
    const outcome = await Promise.race([
      shutdownPromise.then(() => 'completed'),
      new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 1200)),
    ]);
    expect(outcome).toBe('completed');
    expect(kernel.plugins.get('stuck-disable').state).toBe('disposed');
  });

  it('rejects reentrant same-plugin lifecycle calls from hooks instead of deadlocking the operation queue', async () => {
    let selfName = 'reentrant-plugin';
    kernel = createCoreKernel({ logger: silentLogger });
    await kernel.register([createDefinition(selfName, {
      async register() {},
      async onDisable() { await kernel!.plugins.enable(selfName); },
    })]);
    const result = await Promise.race([
      kernel.plugins.disable(selfName).then(() => 'resolved', () => 'rejected'),
      new Promise<string>((resolve) => setTimeout(() => resolve('deadlock'), 1200)),
    ]);
    expect(result).not.toBe('deadlock');
  });
  it('forbids cached route and event handles from reactivating resources after context disposal', async () => {
    let routes: RouteRegistry | undefined;
    let events: EventBus | undefined;
    let eventCalls = 0;
    kernel = createCoreKernel({ logger: silentLogger });
    adapter = new FastifyAdapter(kernel);
    await kernel.register([createDefinition('cache-owner', {
      async register(context) {
        routes = context.routes;
        events = context.events;
        context.events.on('audit.ping', () => { eventCalls += 1; });
        await context.routes.register([{ method: 'GET', url: '/alive', handler: () => ({ ok: true }) }]);
      },
    }, { permissions: ['route.register', 'event.subscribe', 'event.publish'] })]);

    await kernel.plugins.disable('cache-owner');
    await expect(routes!.register([{ method: 'GET', url: '/resurrect', handler: () => ({ bad: true }) }]))
      .rejects.toMatchObject({ code: 'PLUGIN_CONTEXT_DISPOSED' });
    expect(() => events!.on('audit.ping', () => { eventCalls += 100; })).toThrowError();
    await expect(events!.emit('audit.ping', {})).rejects.toMatchObject({ code: 'PLUGIN_CONTEXT_DISPOSED' });
    await kernel.events.emit('audit.ping', {});

    expect(eventCalls).toBe(0);
    expect((await adapter.server.inject({ method: 'GET', url: '/api/alive' })).statusCode).toBe(404);
    expect((await adapter.server.inject({ method: 'GET', url: '/api/resurrect' })).statusCode).toBe(404);
  });

  it('does not leave DISCOVERED records behind when dependency graph validation fails', async () => {
    kernel = createCoreKernel({ logger: silentLogger });
    const missing = createDefinition('needs-missing', { async register() {} }, { dependencies: { absent: '^1.0.0' } });
    const cycleA = createDefinition('cycle-a', { async register() {} }, { dependencies: { 'cycle-b': '^1.0.0' } });
    const cycleB = createDefinition('cycle-b', { async register() {} }, { dependencies: { 'cycle-a': '^1.0.0' } });

    await expect(kernel.plugins.register([missing])).rejects.toMatchObject({ code: 'DEPENDENCY_RESOLUTION' });
    expect(kernel.plugins.list()).toEqual([]);
    await expect(kernel.plugins.register([cycleA, cycleB])).rejects.toMatchObject({ code: 'CIRCULAR_DEPENDENCY' });
    expect(kernel.plugins.list()).toEqual([]);
  });

  it('does not expose READY before ready and onEnable hooks finish', async () => {
    const gate = deferred();
    const entered = deferred();
    const states: string[] = [];
    kernel = createCoreKernel({ logger: silentLogger });
    const plugin = createDefinition('slow-ready', {
      async register() {},
      async ready() { states.push(kernel!.plugins.get('slow-ready').state); entered.resolve(); await gate.promise; },
      async onEnable() { states.push(kernel!.plugins.get('slow-ready').state); },
    });
    const registering = kernel.register([plugin]);
    await entered.promise;
    expect(kernel.plugins.get('slow-ready').state).not.toBe('ready');
    gate.resolve();
    await registering;
    expect(states).toEqual(['mounting', 'mounting']);
    expect(kernel.plugins.get('slow-ready').state).toBe('ready');
  });

  it('rechecks SemVer ranges when enabling a dependent after dependency update', async () => {
    kernel = createCoreKernel({ logger: silentLogger });
    const depFactory = async () => ({ async register() {} });
    const depV1: PluginDefinition = {
      metadata: createMetadata('versioned-dep', { version: '1.0.0' }),
      instance: { async register() {} },
      instanceFactory: depFactory,
    };
    const consumer = createDefinition('range-consumer', { async register() {} }, { dependencies: { 'versioned-dep': '^1.0.0' } });
    await kernel.plugins.register([depV1, consumer]);
    await kernel.plugins.disable('range-consumer');

    await kernel.plugins.reload('versioned-dep', {
      metadata: { ...depV1.metadata, version: '2.0.0' },
      instanceFactory: depFactory,
    });
    await expect(kernel.plugins.enable('range-consumer')).rejects.toMatchObject({ code: 'PLUGIN_INITIALIZATION' });
    expect(kernel.plugins.get('range-consumer').failure?.code).toBe('DEPENDENCY_RESOLUTION');
  });

  it('applies candidate prefix and permissions during reload', async () => {
    const v1Instance = {
      async register(context: PluginContext) {
        await context.routes.register([{ method: 'GET', url: '/ping', handler: () => ({ v: 1 }) }]);
      },
    };
    const original: PluginDefinition = {
      metadata: createMetadata('meta-reload', { permissions: ['route.register'], routes: { prefix: '/v1' } }),
      instance: v1Instance,
      instanceFactory: async () => v1Instance,
    };
    kernel = createCoreKernel({ logger: silentLogger });
    adapter = new FastifyAdapter(kernel);
    await kernel.register([original]);

    await kernel.plugins.reload('meta-reload', {
      metadata: createMetadata('meta-reload', { permissions: ['route.register', 'event.subscribe'], routes: { prefix: '/v2' } }),
      instanceFactory: async () => ({
        async register(context: PluginContext) {
          context.events.on('meta.ping', () => undefined);
          await context.routes.register([{ method: 'GET', url: '/ping', handler: () => ({ v: 2 }) }]);
        },
      }),
    });

    expect((await adapter.server.inject({ method: 'GET', url: '/v2/ping' })).json()).toEqual({ v: 2 });
    expect((await adapter.server.inject({ method: 'GET', url: '/api/ping' })).statusCode).toBe(404);
  });

  it('serializes concurrent package installs so a loser cannot remove the winner instance', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hypersoyo-install-race-'));
    temporary.push(root);
    const make = async (version: string) => {
      const dir = join(root, version);
      await mkdir(dir);
      await writeFile(join(dir, 'plugin.json'), JSON.stringify({
        name: 'race-package', displayName: 'Race', description: 'r', version,
        apiVersion: '1', main: 'index.mjs', type: 'business', enabled: true,
        dependencies: {}, children: [], permissions: [],
      }));
      await writeFile(join(dir, 'index.mjs'), 'export default class { async register(){} }\n');
      return dir;
    };
    const [one, two] = await Promise.all([make('1.0.0'), make('1.1.0')]);
    kernel = createCoreKernel({ logger: silentLogger, packageStoreDirectory: join(root, 'store') });
    const packages = kernel.packages;
    const originalPrepare = packages.prepare.bind(packages);
    packages.prepare = async (source: string, options) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return originalPrepare(source, options);
    };

    const settled = await Promise.allSettled([kernel.plugins.install(one), kernel.plugins.install(two)]);
    expect(settled.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    expect(settled.filter((item) => item.status === 'rejected')).toHaveLength(1);
    expect(kernel.plugins.get('race-package').state).toBe('ready');
  });
});
