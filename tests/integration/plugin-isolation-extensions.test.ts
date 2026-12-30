import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type {
  DatabaseConnection,
  DatabaseParameters,
  DatabaseService,
  DatabaseServiceProvider,
  HyperPlugin,
  MongoCollection,
  PluginContext,
} from '@hypersoyo/contracts';
import { PermissionDeniedError, ServiceScope } from '@hypersoyo/contracts';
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

interface PluginManifestOptions {
  readonly permissions?: readonly string[];
  readonly dependencies?: Readonly<Record<string, string>>;
}

async function writeIsolatedPlugin(
  name: string,
  source: string,
  manifest: PluginManifestOptions = {},
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'hypersoyo-iso-ext-'));
  directories.push(root);
  const directory = join(root, 'plugin');
  await mkdir(directory);
  await writeFile(join(directory, 'plugin.json'), JSON.stringify({
    name,
    displayName: name,
    description: 'isolated extension test',
    version: '1.0.0',
    apiVersion: '1',
    main: 'index.mjs',
    type: 'business',
    enabled: true,
    dependencies: manifest.dependencies ?? {},
    children: [],
    permissions: manifest.permissions ?? ['route.register'],
  }));
  await writeFile(join(directory, 'index.mjs'), source);
  return directory;
}

function createKernel(): { kernel: CoreKernel; adapter: FastifyAdapter } {
  const kernel = createCoreKernel({ logger: silentLogger });
  kernels.push(kernel);
  const adapter = new FastifyAdapter(kernel);
  adapters.push(adapter);
  return { kernel, adapter };
}

function createHostProvider(): HyperPlugin {
  return {
    async register(context: PluginContext): Promise<void> {
      context.services.provide('host.math', {
        add: (left: number, right: number) => left + right,
        describe: () => ({ label: 'math', precision: 2 }),
        fail: () => { throw new Error('host method exploded'); },
      }, { permissions: ['service.math'], scope: ServiceScope.SINGLETON });
      context.services.provide('host.secret', {
        reveal: () => 'classified',
      }, { permissions: ['service.secret'], scope: ServiceScope.SINGLETON });
    },
  };
}

const bridgePluginSource = `
export default class BridgePlugin {
  async register(context) {
    const probe = async (name) => {
      try {
        await context.bridge.resolveService(name);
        return 'ok';
      } catch (error) {
        return error.code ?? error.name;
      }
    };
    await context.routes.register([
      { method: 'GET', url: '/bridge', handler: async () => {
        const math = await context.bridge.resolveService('host.math');
        const sum = await math.add(2, 3);
        const described = await math.describe();
        return {
          sum,
          described,
          hasMath: await context.bridge.hasService('host.math'),
          list: await context.bridge.listServices(),
          missing: await probe('missing.service'),
          denied: await probe('host.secret'),
          exposedMethods: Object.keys(math).sort(),
        };
      } },
      { method: 'GET', url: '/bridge-fail', handler: async () => {
        const math = await context.bridge.resolveService('host.math');
        try {
          await math.fail();
          return { failed: false };
        } catch (error) {
          return { failed: true, message: error.message };
        }
      } },
    ]);
  }
}
`;

function createFakeDatabaseProvider(
  calls: string[],
  expectedPlugin: string,
): DatabaseServiceProvider {
  return {
    forPlugin(pluginName, permissions, assertActive): DatabaseService {
      if (pluginName !== expectedPlugin) throw new Error(`unexpected database caller ${pluginName}`);
      const check = (permission: string): void => {
        assertActive?.();
        if (!permissions.includes(permission)) throw new PermissionDeniedError(pluginName, permission);
      };
      const connection = (name: string): DatabaseConnection => {
        if (name === 'main') {
          return {
            driver: 'postgres',
            query: async <Row extends object = Record<string, unknown>>(
              sql: string,
              params: DatabaseParameters = [],
            ) => {
              check('database.read');
              calls.push(`main.query:${sql}`);
              return { rows: [{ sql, params }] as unknown as readonly Row[], rowCount: 1 };
            },
            execute: async <Row extends object = Record<string, unknown>>(sql: string) => {
              check('database.write');
              calls.push(`main.execute:${sql}`);
              return { rows: [] as readonly Row[], rowCount: 1 };
            },
            transaction: async () => { throw new Error('transaction should run on the host'); },
          };
        }
        if (name === 'docs') {
          return {
            driver: 'mongodb',
            collection: <T extends object = Record<string, unknown>>(collectionName: string): MongoCollection<T> => ({
              findOne: async (filter = {}) => {
                check('database.read');
                calls.push(`docs.findOne:${collectionName}`);
                return { collectionName, filter } as unknown as T;
              },
              findMany: async (filter = {}, limit) =>
                [{ collectionName, filter, limit } as unknown as T],
              count: async () => {
                check('database.read');
                return 3;
              },
              insertOne: async () => {
                check('database.write');
                calls.push(`docs.insertOne:${collectionName}`);
                return 'inserted-id';
              },
              updateOne: async () => {
                check('database.write');
                return 1;
              },
              deleteOne: async () => {
                check('database.write');
                return 1;
              },
            }),
          };
        }
        throw new Error(`unknown database connection ${name}`);
      };
      return {
        connection,
        transaction: async () => { throw new Error('transaction should run on the host'); },
        migrate: async () => { throw new Error('migrate should run on the host'); },
        migrations: async (name) => {
          check('database.read');
          return [{
            connection: name,
            plugin: pluginName,
            migration: '0001-init',
            executedAt: '2026-01-01T00:00:00.000Z',
            result: 'applied',
          }];
        },
        health: async () => {
          check('database.read');
          return { main: true, docs: true, secret: true };
        },
      };
    },
  };
}

const databasePluginSource = `
export default class DatabaseBridgePlugin {
  async register(context) {
    const databaseAccessProbe = (name) => {
      try {
        context.database.connection(name);
        return 'ok';
      } catch (error) {
        return error.code ?? error.name;
      }
    };
    await context.routes.register([
      { method: 'GET', url: '/db', handler: async () => {
        const database = context.database;
        const main = database.connection('main');
        const read = await main.query('SELECT $1', [7]);
        let writeCode = null;
        try {
          await main.execute('UPDATE notes SET title = $1', ['x']);
        } catch (error) {
          writeCode = error.code ?? error.name;
        }
        const docs = database.connection('docs');
        const inserted = await docs.collection('notes').insertOne({ title: 'a' });
        const found = await docs.collection('notes').findOne({ title: 'a' });
        let transactionCode = null;
        try {
          await database.transaction();
        } catch (error) {
          transactionCode = error.code ?? error.name;
        }
        return {
          read,
          writeCode,
          deniedConnection: databaseAccessProbe('secret'),
          inserted,
          found,
          health: await database.health(),
          migrations: await database.migrations('main'),
          transactionCode,
        };
      } },
    ]);
  }
}
`;

const abortPluginSource = `
export default class AbortPlugin {
  async register(context) {
    await context.routes.register([
      { method: 'GET', url: '/abort-watch', handler: async (request) => {
        if (!request.context.signal.aborted) {
          await new Promise((resolve) => {
            request.context.signal.addEventListener('abort', resolve, { once: true });
          });
        }
        await context.events.emit('isolated.aborted', { aborted: request.context.signal.aborted });
        return { aborted: request.context.signal.aborted };
      } },
    ]);
  }
}
`;

const middlewarePluginSource = `
export default class MiddlewarePlugin {
  async register(context) {
    await context.routes.use([
      async (request, next) => {
        request.context.set('marker', 'plugin-middleware');
        if (request.query['block'] === '1') return { blocked: true };
        return next();
      },
    ]);
    await context.routes.register([
      { method: 'GET', url: '/mw', handler: (request) => ({
        marker: request.context.get('marker') ?? null,
        path: request.context.path,
      }) },
    ]);
  }
}
`;

const envPluginSource = `
export default class EnvPlugin {
  async register(context) {
    await context.routes.register([
      { method: 'GET', url: '/env', handler: () => ({
        secret: process.env['SANDBOX_SECRET'] ?? null,
        allowed: process.env['SANDBOX_ALLOWED'] ?? null,
        extra: process.env['SANDBOX_EXTRA'] ?? null,
      }) },
    ]);
  }
}
`;

describe('isolated plugin bridges, sandbox and cancellation', () => {
  it.each(['worker', 'process'] as const)('bridges host services with permission checks over %s', async (kind) => {
    const { kernel, adapter } = createKernel();
    await kernel.register([createDefinition('host-provider', createHostProvider())]);
    const pluginDir = await writeIsolatedPlugin('bridge-client', bridgePluginSource, {
      dependencies: { 'host-provider': '^1.0.0' },
      permissions: ['route.register', 'service.math'],
    });
    await kernel.loadIsolated(pluginDir, { kind, rpcTimeoutMs: 5000, bridgeServices: ['host.math'] });

    const response = await adapter.server.inject({ method: 'GET', url: '/api/bridge' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      sum: 5,
      described: { label: 'math', precision: 2 },
      hasMath: true,
      missing: 'SERVICE_NOT_FOUND',
      denied: 'SERVICE_ACCESS',
    });
    const payload = response.json() as { list: string[]; exposedMethods: string[] };
    expect(payload.list).toContain('host.math');
    expect(payload.list).not.toContain('host.secret');
    expect(payload.exposedMethods).toEqual(['add', 'describe', 'fail']);

    const failed = await adapter.server.inject({ method: 'GET', url: '/api/bridge-fail' });
    expect(failed.json()).toEqual({ failed: true, message: 'host method exploded' });
  });

  it('exposes the bridge facade to local plugins', async () => {
    const { kernel, adapter } = createKernel();
    let observed = 0;
    const plugin: HyperPlugin = {
      async register(context: PluginContext): Promise<void> {
        context.services.provide('local.greeter', { greet: (name: string) => `hello ${name}` });
        const greeter = await context.bridge.resolveService<{ greet: (name: string) => string }>('local.greeter');
        observed = (await greeter.greet('bridge')).length;
        await context.routes.register([{ method: 'GET', url: '/local-bridge', handler: () => ({ observed }) }]);
      },
    };
    await kernel.register([createDefinition('local-bridge', plugin, { permissions: ['route.register'] })]);
    const response = await adapter.server.inject({ method: 'GET', url: '/api/local-bridge' });
    expect(response.json()).toEqual({ observed: 'hello bridge'.length });
  });

  it.each(['worker', 'process'] as const)('proxies database operations with per-connection access over %s', async (kind) => {
    const { kernel, adapter } = createKernel();
    const calls: string[] = [];
    const hostDatabase = createFakeDatabaseProvider(calls, 'db-client');
    await kernel.register([createDefinition('database', {
      async register(context: PluginContext): Promise<void> {
        context.services.provide('database.service', hostDatabase, {
          scope: ServiceScope.SINGLETON,
          internal: true,
        });
      },
    })]);
    const pluginDir = await writeIsolatedPlugin('db-client', databasePluginSource, {
      dependencies: { database: '^1.0.0' },
      permissions: ['route.register', 'database.read', 'database.write'],
    });
    await kernel.loadIsolated(pluginDir, {
      kind,
      rpcTimeoutMs: 5000,
      database: { main: 'read', docs: 'write' },
    });

    const response = await adapter.server.inject({ method: 'GET', url: '/api/db' });
    expect(response.statusCode).toBe(200);
    const payload = response.json() as {
      read: { rows: Array<{ sql: string; params: unknown[] }>; rowCount: number };
      writeCode: string | null;
      deniedConnection: string;
      inserted: string;
      found: { collectionName: string; filter: Record<string, unknown> };
      health: Record<string, boolean>;
      migrations: Array<{ migration: string; plugin: string }>;
      transactionCode: string | null;
    };
    expect(payload.read).toEqual({ rows: [{ sql: 'SELECT $1', params: [7] }], rowCount: 1 });
    expect(payload.writeCode).toBe('SERVICE_ACCESS');
    expect(payload.deniedConnection).toBe('SERVICE_ACCESS');
    expect(payload.inserted).toBe('inserted-id');
    expect(payload.found).toEqual({ collectionName: 'notes', filter: { title: 'a' } });
    expect(payload.health).toEqual({ main: true, docs: true });
    expect(payload.migrations).toEqual([expect.objectContaining({ migration: '0001-init', plugin: 'db-client' })]);
    expect(payload.transactionCode).toBe('CAPABILITY_UNAVAILABLE');
    expect(calls).toEqual(['main.query:SELECT $1', 'docs.insertOne:notes', 'docs.findOne:notes']);
    expect((await adapter.server.inject({ method: 'GET', url: '/api/db' })).statusCode).toBe(200);
  });

  it.each(['worker', 'process'] as const)('propagates client abort to the isolated %s runtime', async (kind) => {
    const { kernel, adapter } = createKernel();
    const pluginDir = await writeIsolatedPlugin('abort-client', abortPluginSource, {
      permissions: ['route.register', 'event.publish'],
    });
    await kernel.loadIsolated(pluginDir, { kind, rpcTimeoutMs: 5000 });
    let aborted = 0;
    const off = kernel.events.on('isolated.aborted', () => { aborted += 1; });
    const address = await adapter.listen({ host: '127.0.0.1', port: 0 });
    try {
      const controller = new AbortController();
      const pending = fetch(`${address}/api/abort-watch`, { signal: controller.signal })
        .then(() => undefined, () => undefined);
      await new Promise((resolve) => setTimeout(resolve, 150));
      controller.abort();
      await pending;
      await vi.waitFor(() => expect(aborted).toBeGreaterThan(0), { timeout: 5000 });
    } finally {
      off();
    }
  });

  it.each(['worker', 'process'] as const)('runs plugin middleware registered via routes.use inside %s', async (kind) => {
    const { kernel, adapter } = createKernel();
    const pluginDir = await writeIsolatedPlugin('middleware-client', middlewarePluginSource);
    await kernel.loadIsolated(pluginDir, { kind, rpcTimeoutMs: 5000 });
    const pass = await adapter.server.inject({ method: 'GET', url: '/api/mw' });
    expect(pass.statusCode).toBe(200);
    expect(pass.json()).toEqual({ marker: 'plugin-middleware', path: '/api/mw' });
    const blocked = await adapter.server.inject({ method: 'GET', url: '/api/mw?block=1' });
    expect(blocked.statusCode).toBe(200);
    expect(blocked.json()).toEqual({ blocked: true });
  });

  it.each(['worker', 'process'] as const)('enforces sandbox environment for %s', async (kind) => {
    const { kernel, adapter } = createKernel();
    const pluginDir = await writeIsolatedPlugin('env-client', envPluginSource);
    process.env['SANDBOX_SECRET'] = 'host-only-secret';
    process.env['SANDBOX_ALLOWED'] = 'allowed-value';
    delete process.env['SANDBOX_EXTRA'];
    try {
      await kernel.loadIsolated(pluginDir, {
        kind,
        rpcTimeoutMs: 5000,
        sandbox: {
          envAllowlist: ['SANDBOX_ALLOWED'],
          env: { SANDBOX_EXTRA: 'injected' },
        },
      });
      const response = await adapter.server.inject({ method: 'GET', url: '/api/env' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        secret: null,
        allowed: 'allowed-value',
        extra: 'injected',
      });
    } finally {
      delete process.env['SANDBOX_SECRET'];
      delete process.env['SANDBOX_ALLOWED'];
      delete process.env['SANDBOX_EXTRA'];
    }
  });

  it('rejects sandbox options that do not apply to the isolation kind', async () => {
    const { kernel } = createKernel();
    const pluginDir = await writeIsolatedPlugin('bad-sandbox', envPluginSource);
    type Failure = {
      readonly cause?: unknown;
      readonly errors?: ReadonlyArray<{ readonly cause?: unknown }>;
    };
    const failure = await kernel.loadIsolated(pluginDir, {
      kind: 'worker',
      sandbox: { uid: 1000 },
    }).then(() => undefined, (error: unknown) => error as Failure);
    expect(failure).toBeDefined();
    const cause = failure?.errors?.[0]?.cause ?? failure?.cause;
    expect(String(cause)).toMatch(/process isolation/);
    expect(kernel.routes.list('bad-sandbox')).toEqual([]);
  });
});
