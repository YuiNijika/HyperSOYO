import type { HyperPlugin, PluginDefinition } from '@hypersoyo/contracts';
import { createCoreKernel, type CoreKernel } from '@hypersoyo/core';
import { FastifyAdapter } from '@hypersoyo/fastify';
import BasePlugin from '@hypersoyo/plugin-base';
import LoggerPlugin from '@hypersoyo/plugin-logger';
import SystemManagerPlugin from '@hypersoyo/plugin-manager';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefinition, createMetadata, silentLogger } from '../helpers.js';

let kernel: CoreKernel | undefined;
let adapter: FastifyAdapter | undefined;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await adapter?.close().catch(() => undefined);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  adapter = undefined;
  kernel = undefined;
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

interface GenerationOptions {
  fail?: (version: number) => boolean;
  bootstrapGate?: (version: number) => Promise<void> | undefined;
  routeUrl?: string;
  onDispose?: (version: number) => void;
  onContext?: (version: number, context: import('@hypersoyo/contracts').PluginContext) => void;
}

function reloadableDefinition(
  options: GenerationOptions,
  versions: { current: number },
  name = 'generation-target',
): PluginDefinition {
  const make = (): HyperPlugin => {
    const version = versions.current;
    return {
      async register(context) {
        options.onContext?.(version, context);
        context.services.provide(`${name}.service`, { version });
        context.events.on('generation.ping', () => undefined);
        context.http.onSend((_request, response) => response.setHeader('x-code-version', String(version)));
        await context.routes.register([
          {
            method: 'GET',
            url: options.routeUrl ?? '/value',
            handler: () => ({ version, serviceVersion: context.services.resolve<{ version: number }>(`${name}.service`).version }),
          },
        ]);
      },
      async bootstrap() {
        await options.bootstrapGate?.(version);
        if (options.fail?.(version)) throw new Error(`candidate ${version} failed`);
      },
      async dispose() {
        options.onDispose?.(version);
      },
    };
  };
  return {
    metadata: createMetadata(name, {
      version: '1.0.0',
      permissions: ['route.register', 'http.register', 'event.subscribe'],
      routes: { prefix: '/api' },
    }),
    instance: make(),
    instanceFactory: async () => make(),
  };
}

async function setupTarget(options: GenerationOptions = {}, versions = { current: 1 }): Promise<void> {
  kernel = createCoreKernel({ logger: silentLogger });
  adapter = new FastifyAdapter(kernel);
  await kernel.register([reloadableDefinition(options, versions)]);
}

describe('Phase 5B candidate Generation reload', () => {
  it('keeps the old instance live while a candidate initializes, then switches all resources together', async () => {
    const versions = { current: 1 };
    const gate = deferred();
    let candidateEntered: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => { candidateEntered = resolve; });
    const events: number[] = [];
    const disposed: number[] = [];
    const contexts = new Map<number, import('@hypersoyo/contracts').PluginContext>();
    const options: GenerationOptions = {
      onDispose: (version) => disposed.push(version),
      onContext: (version, context) => {
        contexts.set(version, context);
        context.events.on('generation.ping', () => { events.push(version); });
      },
      bootstrapGate: (version) => {
        if (version !== 2) return undefined;
        candidateEntered?.();
        return gate.promise;
      },
    };
    await setupTarget(options, versions);
    expect((await adapter!.server.inject({ method: 'GET', url: '/api/value' })).json()).toEqual({ version: 1, serviceVersion: 1 });

    versions.current = 2;
    const reloading = kernel!.plugins.reload('generation-target');
    await entered;
    await kernel!.events.emit('generation.ping', {});
    const whilePreparing = await adapter!.server.inject({ method: 'GET', url: '/api/value' });
    expect(whilePreparing.json().version).toBe(1);
    expect(events).toEqual([1]);

    gate.resolve();
    await reloading;
    const after = await adapter!.server.inject({ method: 'GET', url: '/api/value' });
    expect(after.json()).toEqual({ version: 2, serviceVersion: 2 });
    expect(after.headers['x-code-version']).toBe('2');
    await kernel!.events.emit('generation.ping', {});
    expect(events).toEqual([1, 2]);
    expect(disposed).toEqual([1]);
    expect(kernel!.plugins.get('generation-target').generation).toBe(2);
    expect(() => contexts.get(1)?.services.resolve('generation-target.service')).toThrowError();
    expect(() => contexts.get(1)?.routes.list()).toThrowError();
  });

  it('leaves the old instance, service and routes intact when candidate initialization fails', async () => {
    const versions = { current: 1 };
    const disposed: number[] = [];
    await setupTarget({
      fail: (version) => version === 2,
      onDispose: (version) => disposed.push(version),
    }, versions);
    const oldId = kernel!.plugins.get('generation-target').instanceId;

    versions.current = 2;
    await expect(kernel!.plugins.reload('generation-target')).rejects.toMatchObject({
      code: 'PLUGIN_INITIALIZATION',
    });

    const response = await adapter!.server.inject({ method: 'GET', url: '/api/value' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ version: 1, serviceVersion: 1 });
    expect(response.headers['x-code-version']).toBe('1');
    expect(kernel!.plugins.get('generation-target').state).toBe('ready');
    expect(kernel!.plugins.get('generation-target').generation).toBe(1);
    expect(kernel!.plugins.get('generation-target').instanceId).toBe(oldId);
    expect(disposed).toEqual([2]);
  });

  it('rejects route conflicts and active external dependents without touching the running plugin', async () => {
    await setupTarget();
    await kernel!.register([createDefinition('route-owner', {
      async register(context) {
        await context.routes.register([{ method: 'GET', url: '/occupied', handler: () => ({ owner: true }) }]);
      },
    }, { permissions: ['route.register'] })]);

    await expect(kernel!.plugins.reload('generation-target', {
      instanceFactory: async () => ({
        async register(context: import('@hypersoyo/contracts').PluginContext) {
          await context.routes.register([{ method: 'GET', url: '/occupied', handler: () => ({ candidate: true }) }]);
        },
      }),
    })).rejects.toThrowError(/Route conflict/);
    expect((await adapter!.server.inject({ method: 'GET', url: '/api/occupied' })).json()).toEqual({ owner: true });
    expect((await adapter!.server.inject({ method: 'GET', url: '/api/value' })).json().version).toBe(1);

    await kernel!.register([createDefinition('dependent-plugin', {
      async register() {},
    }, { dependencies: { 'generation-target': '^1.0.0' } })]);
    await expect(kernel!.plugins.reload('generation-target')).rejects.toThrowError(/dependents/);
    expect((await adapter!.server.inject({ method: 'GET', url: '/api/value' })).json().version).toBe(1);
  });

  it('reloads changed ESM plugin code from disk without restarting the server', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hypersoyo-reload-'));
    temporaryDirectories.push(root);
    await writeFile(join(root, 'plugin.json'), JSON.stringify({
      name: 'esm-hot', displayName: 'ESM Hot', description: 'hot', version: '1.0.0',
      apiVersion: '1', main: 'index.mjs', type: 'business', enabled: true,
      dependencies: {}, children: [], permissions: ['route.register'],
    }));
    const source = (version: string) =>
      `export default class { async register(context) { await context.routes.register([{ method: 'GET', url: '/version', handler: async () => ({ version: '${version}' }) }]); } }\n`;
    await writeFile(join(root, 'index.mjs'), source('v1'));
    kernel = createCoreKernel({ logger: silentLogger });
    adapter = new FastifyAdapter(kernel);
    await kernel.load([root]);
    expect((await adapter.server.inject({ method: 'GET', url: '/api/version' })).json()).toEqual({ version: 'v1' });

    await writeFile(join(root, 'index.mjs'), source('v2'));
    const reloaded = await kernel.plugins.reload('esm-hot');
    expect(reloaded.generation).toBe(2);
    expect((await adapter.server.inject({ method: 'GET', url: '/api/version' })).json()).toEqual({ version: 'v2' });
  });

  it('keeps the old generation active when reload request draining times out', async () => {
    const started = deferred();
    const release = deferred();
    kernel = createCoreKernel({ logger: silentLogger, drainTimeoutMs: 30 });
    adapter = new FastifyAdapter(kernel);
    const create = (): HyperPlugin => ({
      async register(context) {
        await context.routes.register([{ method: 'GET', url: '/slow-reload', handler: async () => {
          started.resolve();
          await release.promise;
          return { ok: true };
        } }]);
      },
    });
    await kernel.register([{
      ...createDefinition('slow-reload', create(), { permissions: ['route.register'] }),
      instanceFactory: async () => create(),
    }]);
    const pending = adapter.server.inject({ method: 'GET', url: '/api/slow-reload' });
    await started.promise;

    await expect(kernel.plugins.reload('slow-reload')).rejects.toMatchObject({
      code: 'PLUGIN_DRAIN_TIMEOUT',
    });
    expect(kernel.plugins.get('slow-reload').state).toBe('ready');
    expect(kernel.plugins.get('slow-reload').generation).toBe(1);
    release.resolve();
    expect((await pending).statusCode).toBe(200);
  });

  it('exposes authenticated HTTP reload and protects Manager self-reload', async () => {
    const token = '{{SECRET_h6w6xkt5}}';
    const headers = { authorization: `Bearer ${token}` };
    const versions = { current: 1 };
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
      reloadableDefinition({}, versions, 'reload-http'),
    ]);

    versions.current = 2;
    const response = await adapter!.server.inject({
      method: 'POST', url: '/system/plugins/reload-http/reload', headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().data.generation).toBe(2);
    expect((await adapter!.server.inject({ method: 'GET', url: '/api/value' })).json().version).toBe(2);
    const selfReload = await adapter!.server.inject({
      method: 'POST', url: '/system/plugins/manager/reload', headers,
    });
    expect(selfReload.statusCode).toBe(409);
  });
});
