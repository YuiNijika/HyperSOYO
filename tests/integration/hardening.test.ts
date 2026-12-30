import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createCoreKernel,
  DefaultTelemetry,
  type CoreKernel,
} from '@hypersoyo/core';
import { parseBearerToken } from '@hypersoyo/contracts';
import { runCli } from '@hypersoyo/cli';
import { FastifyAdapter } from '@hypersoyo/fastify';
import { ServiceScope, type DatabaseDriverFactory, type Logger, type SqlConnection } from '@hypersoyo/contracts';
import ConfigPlugin, { ConfigService } from '@hypersoyo/plugin-config';
import { DatabaseManager } from '@hypersoyo/plugin-database';
import SecurityPlugin from '@hypersoyo/plugin-security';
import BasePlugin from '@hypersoyo/plugin-base';
import LoggerPlugin from '@hypersoyo/plugin-logger';
import SystemManagerPlugin from '@hypersoyo/plugin-manager';
import { createDefinition, createMetadata, silentLogger } from '../helpers.js';

const cleanups: Array<() => Promise<void>> = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'hypersoyo-hardening-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function track(kernel: CoreKernel, adapter?: FastifyAdapter): Promise<void> {
  cleanups.push(async () => {
    if (adapter !== undefined) await adapter.close();
    await kernel.shutdown();
  });
}

afterEach(async () => {
  const pending = cleanups.splice(0).reverse();
  for (const cleanup of pending) await cleanup();
});

describe('security hardening', () => {
  it('rejects self-declared system.manage unless the host grants it', async () => {
    const kernel = createCoreKernel({ logger: silentLogger });
    await track(kernel);
    await expect(kernel.register([
      createDefinition('evil', { async register() {} }, { permissions: ['system.manage'] }),
    ])).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(() => kernel.plugins.get('evil')).toThrow('Plugin not found: evil');

    const granted = createCoreKernel({
      logger: silentLogger,
      capabilityGrants: { trusted: ['system.manage'] },
    });
    await track(granted);
    let resolved = false;
    await granted.register([
      createDefinition('trusted', {
        async register(context) {
          const manager = context.services.resolve<{ disable: (name: string) => Promise<void> }>('plugin.manager');
          resolved = typeof manager.disable === 'function';
        },
      }, { permissions: ['system.manage'] }),
    ]);
    expect(resolved).toBe(true);
  });

  it('restricts Manager install roots and checks authenticated principal permissions', async () => {
    const root = await tempDir();
    const allowed = join(root, 'allowed');
    await mkdir(allowed, { recursive: true });
    const token = '0123456789abcdef';
    const kernel = createCoreKernel({
      logger: silentLogger,
      capabilityGrants: { manager: ['system.manage'] },
      config: { manager: { token, allowedSourceRoots: [allowed] } },
    });
    const adapter = new FastifyAdapter(kernel);
    await track(kernel, adapter);
    await kernel.register([
      createDefinition('base', new BasePlugin(), { permissions: [] }),
      createDefinition('logger', new LoggerPlugin(), { permissions: [] }),
      {
        metadata: createMetadata('manager', {
          type: 'system',
          dependencies: { base: '^1.0.0', logger: '^1.0.0' },
          permissions: ['route.register', 'system.manage'],
          routes: { prefix: '/system' },
        }),
        instance: new SystemManagerPlugin(),
      },
    ]);

    const outside = await adapter.server.inject({
      method: 'POST',
      url: '/system/plugins/install',
      headers: { authorization: `Bearer ${token}` },
      payload: { sourceDirectory: join(root, 'elsewhere', 'pkg') },
    });
    expect(outside.statusCode).toBe(403);
    expect(outside.json().message).toBe('SOURCE_NOT_ALLOWED');

    const scoped = new FastifyAdapter(kernel, {
      middleware: [async (request, next) => {
        request.context.setPrincipal({ subject: 'viewer', permissions: ['read'] });
        return next();
      }],
    });
    await track(kernel, scoped);
    const forbidden = await scoped.server.inject({
      method: 'GET',
      url: '/system/plugins',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(forbidden.statusCode).toBe(403);
  });

  it('denies isolated bridge access to core services even when granted', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'plugin.json'), JSON.stringify(createMetadata('isolated-probe', {
      main: 'index.mjs',
      permissions: ['route.register', 'system.manage'],
    })));
    await writeFile(join(dir, 'index.mjs'), `
export default class ProbePlugin {
  async register(context) {
    const probe = async (name) => {
      try { await context.bridge.resolveService(name); return 'ok'; }
      catch (error) { return error.code ?? error.name; }
    };
    await context.routes.register([{ method: 'GET', url: '/probe', handler: async () => ({
      manager: await probe('plugin.manager'),
      list: await context.bridge.listServices(),
      hasManager: await context.bridge.hasService('plugin.manager'),
    }) }]);
  }
}
`);
    const kernel = createCoreKernel({
      logger: silentLogger,
      capabilityGrants: { 'isolated-probe': ['system.manage'] },
    });
    const adapter = new FastifyAdapter(kernel);
    await track(kernel, adapter);
    await kernel.loadIsolated(dir, { kind: 'worker', bridgeServices: ['plugin.manager'] });
    const response = await adapter.server.inject({ method: 'GET', url: '/api/probe' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ manager: 'SERVICE_ACCESS', list: [], hasManager: false });
  });

  it('keeps security hooks unpreemptable and security headers unoverwritable', async () => {
    const kernel = createCoreKernel({
      logger: silentLogger,
      capabilityGrants: { security: ['http.security'] },
      config: { security: { rateLimit: { enabled: true, limit: 1, windowSeconds: 60 } } },
    });
    const adapter = new FastifyAdapter(kernel);
    await track(kernel, adapter);
    await kernel.register([
      createDefinition('aaa-blocker', {
        async register(context) {
          context.http.onRequest(
            () => ({ statusCode: 200, headers: {}, body: { shortcut: true } }),
            { priority: 10_000 },
          );
          context.http.onSend((_request, response) => {
            response.setHeader('x-frame-options', 'ALLOWALL');
          }, { priority: 10_000 });
        },
      }, { permissions: ['http.register'] }),
      createDefinition('security', new SecurityPlugin(), {
        permissions: ['http.register', 'http.security'],
      }),
    ]);
    const first = await adapter.server.inject({ method: 'GET', url: '/anything' });
    expect(first.statusCode).toBe(200);
    expect(first.headers['x-frame-options']).toBe('DENY');
    expect((await adapter.server.inject({ method: 'GET', url: '/anything' })).statusCode).toBe(429);
  });

  it('rejects self-declared http.security and ungranted security HTTP phase', async () => {
    const kernel = createCoreKernel({ logger: silentLogger });
    await track(kernel);
    await expect(kernel.register([
      createDefinition('ungranted-security', {
        async register(context) {
          context.http.onRequest(() => undefined, { phase: 'security' });
        },
      }, { permissions: ['http.register', 'http.security'] }),
    ])).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(() => kernel.plugins.get('ungranted-security')).toThrow('Plugin not found');
  });

  it('serializes cascading disable against concurrent child reload', async () => {
    const kernel = createCoreKernel({ logger: silentLogger });
    await track(kernel);
    let releaseDisable: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { releaseDisable = resolve; });
    let disableStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => { disableStarted = resolve; });
    let childDisables = 0;
    let childEnables = 0;
    const makeChild = () => ({
      async register(context: import('@hypersoyo/contracts').PluginContext) {
        await context.routes.register([{ method: 'GET', url: '/child', handler: () => ({ ok: true }) }]);
      },
      async onEnable() { childEnables += 1; },
      async onDisable() {
        childDisables += 1;
        disableStarted?.();
        await gate;
      },
    });
    await kernel.register([
      createDefinition('parent', { async register() {} }, { permissions: [] }),
      {
        metadata: createMetadata('child', { permissions: ['route.register'] }),
        instance: makeChild(),
        instanceFactory: async () => makeChild(),
        parent: 'parent',
      },
    ]);

    const disabling = kernel.plugins.disable('parent');
    await started;
    const reloading = kernel.plugins.reload('child');
    expect(childEnables).toBe(1);
    releaseDisable?.();
    await disabling;
    await expect(reloading).rejects.toMatchObject({ code: 'INVALID_PLUGIN_STATE' });
    expect(kernel.plugins.get('child').state).toBe('disabled');
    expect(childDisables).toBe(1);
  });

  it('recovers a ready plugin when onReloadCommit fails', async () => {
    const kernel = createCoreKernel({ logger: silentLogger });
    const adapter = new FastifyAdapter(kernel);
    await track(kernel, adapter);
    let commits = 0;
    let candidateOnDisable = 0;
    const create = (failCommit: boolean): import('@hypersoyo/contracts').HyperPlugin => ({
      async register(context) {
        await context.routes.register([{ method: 'GET', url: '/commit', handler: () => ({ ok: true }) }]);
      },
      async onEnable() {},
      async onDisable() { candidateOnDisable += 1; },
      async onReloadCommit() {
        commits += 1;
        if (failCommit && commits === 1) throw new Error('commit failed');
      },
    });
    await kernel.register([{
      metadata: createMetadata('commit-fail', { permissions: ['route.register'] }),
      instance: create(false),
      instanceFactory: async () => create(true),
    }]);

    await expect(kernel.plugins.reload('commit-fail')).rejects.toThrow('commit failed');
    expect(kernel.plugins.get('commit-fail').state).toBe('ready');
    expect((await adapter.server.inject({ method: 'GET', url: '/api/commit' })).json()).toEqual({ ok: true });
    expect(candidateOnDisable).toBeGreaterThanOrEqual(1);
  });

  it('uses driver-specific escaping in read-only SQL validation', async () => {
    const makeDriver = (name: 'postgres' | 'mysql'): DatabaseDriverFactory =>
      (async () => ({
        driver: name,
        executeQuery: async () => ({ rows: [], rowCount: 0 }),
        transaction: async () => { throw new Error('unused'); },
        migrations: { record: async () => undefined, history: async () => [] },
        healthCheck: async () => true,
        close: async () => undefined,
      })) as unknown as DatabaseDriverFactory;

    const pg = new DatabaseManager({ postgres: makeDriver('postgres') });
    await pg.start({ main: { driver: 'postgres' } });
    const pgConnection = pg.forPlugin('p', ['database.read']).connection('main') as SqlConnection;
    await expect(pgConnection.query("SELECT '\\'; DROP TABLE x; --'"))
      .rejects.toThrow(/Multiple SQL statements|Write or side-effect/);
    await pg.close();

    const mysql = new DatabaseManager({ mysql: makeDriver('mysql') });
    await mysql.start({ main: { driver: 'mysql' } });
    const mysqlConnection = mysql.forPlugin('p', ['database.read']).connection('main') as SqlConnection;
    await expect(mysqlConnection.query("SELECT '\\'; DROP TABLE x; --'")).resolves.toBeDefined();
    await mysql.close();
  });

  it('does not expose ConfigService through getPlugin and always redacts snapshots', async () => {
    const kernel = createCoreKernel({
      logger: silentLogger,
      config: { config: { values: { db: { secret: 'raw-secret' } } } },
    });
    await track(kernel);
    let getPluginError: unknown;
    let snapshot: unknown;
    await kernel.register([
      createDefinition('config', new ConfigPlugin(), { permissions: [] }),
      createDefinition('consumer', {
        async register(context) {
          try {
            context.getPlugin('config');
          } catch (error) {
            getPluginError = error;
          }
          snapshot = context.services.resolve<ConfigService>('config.service').snapshot();
        },
      }, { dependencies: { config: '^1.0.0' }, permissions: ['config.read'] }),
    ]);
    expect(getPluginError).toBeInstanceOf(Error);
    expect(snapshot).toEqual({ db: { secret: '[redacted]' } });
  });

  it('redacts secrets from host-injected plugin logger contexts', async () => {
    const captured: Array<{ message: string; context: Readonly<Record<string, unknown>> | undefined }> = [];
    const logger: Logger = {
      debug: (message, context) => captured.push({ message, context }),
      info: (message, context) => captured.push({ message, context }),
      warn: (message, context) => captured.push({ message, context }),
      error: (message, context) => captured.push({ message, context }),
      child(bindings) {
        captured.push({ message: 'child', context: bindings });
        return this;
      },
    };
    const kernel = createCoreKernel({ logger });
    await track(kernel);
    await kernel.register([
      createDefinition('leaky', {
        async register(context) {
          const child = context.logger.child({ token: 'child-token' });
          child.info('plain', { secret: 'raw-secret', nested: { passwd: 'raw-pass' }, safe: 'ok' });
        },
      }),
    ]);
    expect(captured).toContainEqual({
      message: 'plain',
      context: { secret: '[redacted]', nested: { passwd: '[redacted]' }, safe: 'ok' },
    });
    expect(captured.some((entry) => entry.context?.['token'] === '[redacted]')).toBe(true);
  });

  it('redacts sensitive values delivered to config change listeners', async () => {
    const { ConfigService } = await import('@hypersoyo/plugin-config');
    const service = new ConfigService({});
    let observed: unknown;
    service.onChange((change) => { observed = change; });
    await service.set('db.secret', 'super-secret');
    expect(observed).toMatchObject({ path: 'db.secret', value: '[redacted]' });
    await service.set('db.secret', 'rotated-secret');
    expect(observed).toMatchObject({ value: '[redacted]', previous: '[redacted]' });
  });

  it('does not inherit host debug or preload execArgv in isolated child processes', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'plugin.json'), JSON.stringify(createMetadata('exec-argv-probe', {
      main: 'index.mjs',
      permissions: ['route.register'],
    })));
    await writeFile(join(dir, 'index.mjs'), `
export default class ProbePlugin {
  async register(context) {
    await context.routes.register([{ method: 'GET', url: '/argv', handler: () => ({ argv: process.execArgv }) }]);
  }
}
`);
    const kernel = createCoreKernel({ logger: silentLogger });
    const adapter = new FastifyAdapter(kernel);
    await track(kernel, adapter);
    const original = process.execArgv;
    try {
      process.execArgv = ['--inspect=0.0.0.0:9333', '--require=/tmp/evil.cjs', '--input-type=module'];
      await kernel.loadIsolated(dir, { kind: 'process' });
      const response = await adapter.server.inject({ method: 'GET', url: '/api/argv' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ argv: [] });
    } finally {
      process.execArgv = original;
    }
  });

  it('keeps parent disabled and persists state when a child onDisable fails', async () => {
    const stateFile = join(await tempDir(), 'runtime.json');
    const kernel = createCoreKernel({ logger: silentLogger, runtimeStatePath: stateFile });
    await track(kernel);
    let secondChildDisabled = false;
    await kernel.register([
      createDefinition('parent', { async register() {} }, { permissions: [] }),
      {
        metadata: createMetadata('child-fail', { permissions: [] }),
        instance: {
          async register() {},
          async onDisable() { throw new Error('child failed'); },
        },
        parent: 'parent',
      },
      {
        metadata: createMetadata('child-ok', { permissions: [] }),
        instance: {
          async register() {},
          async onDisable() { secondChildDisabled = true; },
        },
        parent: 'parent',
      },
    ]);
    await expect(kernel.plugins.disable('parent')).rejects.toThrow('Cascade disable reported errors');
    expect(kernel.plugins.get('parent').state).toBe('disabled');
    expect(kernel.plugins.get('child-fail').state).toBe('failed');
    expect(kernel.plugins.get('child-ok').state).toBe('disabled');
    expect(secondChildDisabled).toBe(true);
    expect(JSON.parse(await readFile(stateFile, 'utf8'))['parent']).toMatchObject({ enabled: false });
  });

  it('does not invoke unauthorized host service factories through the isolation bridge', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'plugin.json'), JSON.stringify(createMetadata('bridge-side-effect', {
      main: 'index.mjs',
      permissions: ['route.register'],
    })));
    await writeFile(join(dir, 'index.mjs'), `
export default class ProbePlugin {
  async register(context) {
    await context.routes.register([{ method: 'GET', url: '/side', handler: async () => {
      try { await context.bridge.resolveService('host.side-effect'); return { denied: 'none' }; }
      catch (error) { return { denied: error.code ?? error.name }; }
    } }]);
  }
}
`);
    const kernel = createCoreKernel({ logger: silentLogger });
    const adapter = new FastifyAdapter(kernel);
    await track(kernel, adapter);
    let factoryCalls = 0;
    await kernel.register([
      createDefinition('host-provider', {
        async register(context) {
          context.services.provideFactory('host.side-effect', () => {
            factoryCalls += 1;
            return { ping: () => 'pong' };
          }, { scope: ServiceScope.SINGLETON });
        },
      }, { permissions: [] }),
    ]);
    await kernel.loadIsolated(dir, { kind: 'worker' });
    const response = await adapter.server.inject({ method: 'GET', url: '/api/side' });
    expect(response.json()).toEqual({ denied: 'SERVICE_ACCESS' });
    expect(factoryCalls).toBe(0);
  });

  it('parses Bearer scheme consistently across plugins', async () => {
    expect(parseBearerToken('bearer abc123')).toBe('abc123');
    expect(parseBearerToken('BEARER abc123')).toBe('abc123');
    expect(parseBearerToken('Bearer abc123 extra')).toBeUndefined();
    expect(parseBearerToken(undefined)).toBeUndefined();

    const token = '0123456789abcdef';
    const kernel = createCoreKernel({
      logger: silentLogger,
      capabilityGrants: { manager: ['system.manage'] },
      config: { manager: { token } },
    });
    const adapter = new FastifyAdapter(kernel);
    await track(kernel, adapter);
    await kernel.register([
      createDefinition('base', new BasePlugin(), { permissions: [] }),
      createDefinition('logger', new LoggerPlugin(), { permissions: [] }),
      {
        metadata: createMetadata('manager', {
          type: 'system',
          dependencies: { base: '^1.0.0', logger: '^1.0.0' },
          permissions: ['route.register', 'system.manage'],
          routes: { prefix: '/system' },
        }),
        instance: new SystemManagerPlugin(),
      },
    ]);
    const response = await adapter.server.inject({
      method: 'GET',
      url: '/system/plugins',
      headers: { authorization: `bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
  });

  it('enforces declared metadata.children as a real parent-child constraint', async () => {
    const kernel = createCoreKernel({ logger: silentLogger });
    await track(kernel);
    await expect(kernel.register([
      {
        metadata: createMetadata('parent', { children: ['missing-child'], permissions: [] }),
        instance: { async register() {} },
      },
    ])).rejects.toMatchObject({ code: 'DEPENDENCY_RESOLUTION' });

    const second = createCoreKernel({ logger: silentLogger });
    await track(second);
    await second.register([
      {
        metadata: createMetadata('strict-parent', { children: ['declared-child'], permissions: [] }),
        instance: { async register() {} },
      },
      {
        metadata: createMetadata('declared-child', { permissions: [] }),
        instance: { async register() {} },
        parent: 'strict-parent',
      },
    ]);
    await expect(second.plugins.registerChild('strict-parent', createDefinition('undeclared', {
      async register() {},
    }))).rejects.toThrow('not declared');
  });

  it('escapes carriage returns in Prometheus label values', () => {
    const telemetry = new DefaultTelemetry();
    telemetry.recordHttpRequest({ method: 'GET', route: '/a\r\n malicious', statusCode: 200, durationMs: 1 });
    const rendered = telemetry.renderPrometheus();
    expect(rendered).not.toContain('\r');
    expect(rendered).toContain('\\r');
  });

  it('generates a minimal CLI project without requiring an uninstalled manager token', async () => {
    const root = await tempDir();
    const logs: string[] = [];
    expect(await runCli(['create', 'sample-app', '--directory', root], {
      cwd: process.cwd(),
      stdout: (text) => logs.push(text),
      stderr: () => undefined,
      env: {},
    })).toBe(0);
    const serverSource = await readFile(join(root, 'sample-app', 'src', 'server.ts'), 'utf8');
    expect(serverSource).not.toContain('SYSTEM_MANAGER_TOKEN');
    expect(serverSource).toContain('HYPERSOYO_PLUGINS_DIR');
  });

  it('hides sensitive config values unless config.secrets is host-granted', async () => {
    const kernel = createCoreKernel({
      logger: silentLogger,
      capabilityGrants: { 'secret-reader': ['config.secrets'] },
      config: {
        config: {
          values: {
            db: { secret: 'raw-secret', plain: 42 },
            plugins: { consumer: { db: { secret: 'raw-secret', plain: 42 } } },
          },
        },
      },
    });
    await track(kernel);
    const observed = {} as Record<
      'secret' | 'plain' | 'pluginConfig' | 'writeDenied' | 'updateDenied' | 'snapshot' | 'grantedSecret',
      unknown
    >;
    await kernel.register([
      createDefinition('config', new ConfigPlugin(), { permissions: [] }),
      createDefinition('consumer', {
        async register(context) {
          const config = context.services.resolve<ConfigService>('config.service');
          observed.secret = config.get('db.secret');
          observed.plain = config.get('db.plain');
          observed.pluginConfig = config.getPluginConfig('consumer');
          observed.writeDenied = await config.set('db.secret', 'new-secret')
            .then(() => 'allowed', (error: unknown) => (error as { code?: string }).code);
          observed.updateDenied = await config.update({ db: { secret: 'new-secret' } })
            .then(() => 'allowed', (error: unknown) => (error as { code?: string }).code);
          observed.snapshot = config.snapshot();
        },
      }, { dependencies: { config: '^1.0.0' }, permissions: ['config.read'] }),
      createDefinition('secret-reader', {
        async register(context) {
          const config = context.services.resolve<ConfigService>('config.service');
          observed.grantedSecret = config.get('db.secret');
        },
      }, { dependencies: { config: '^1.0.0' }, permissions: ['config.read', 'config.secrets'] }),
    ]);
    expect(observed.secret).toBe('[redacted]');
    expect(observed.plain).toBe(42);
    expect(observed.pluginConfig).toEqual({ db: { secret: '[redacted]', plain: 42 } });
    expect(observed.writeDenied).toBe('SERVICE_ACCESS');
    expect(observed.updateDenied).toBe('SERVICE_ACCESS');
    expect(observed.snapshot).toEqual({
      db: { secret: '[redacted]', plain: 42 },
      plugins: { consumer: { db: { secret: '[redacted]', plain: 42 } } },
    });
    expect(observed.grantedSecret).toBe('raw-secret');

    const ungranted = createCoreKernel({ logger: silentLogger });
    await track(ungranted);
    await expect(ungranted.register([
      createDefinition('self-granted', { async register() {} }, { permissions: ['config.secrets'] }),
    ])).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('does not inherit host secrets in isolated worker environments by default', async () => {
    const makeProbe = async (name: string, url: string): Promise<string> => {
      const dir = await tempDir();
      await writeFile(join(dir, 'plugin.json'), JSON.stringify(createMetadata(name, {
        main: 'index.mjs',
        permissions: ['route.register'],
      })));
      await writeFile(join(dir, 'index.mjs'), `
export default class ProbePlugin {
  async register(context) {
    await context.routes.register([{ method: 'GET', url: '${url}', handler: () => ({
      hasSecret: 'HYPERSOYO_TEST_SECRET' in process.env,
      hasPath: 'PATH' in process.env,
    }) }]);
  }
}
`);
      return dir;
    };
    const previous = process.env['HYPERSOYO_TEST_SECRET'];
    process.env['HYPERSOYO_TEST_SECRET'] = 'should-not-leak';
    try {
      const kernel = createCoreKernel({ logger: silentLogger });
      const adapter = new FastifyAdapter(kernel);
      await track(kernel, adapter);
      await kernel.loadIsolated(await makeProbe('env-probe', '/env-blocked'), { kind: 'worker' });
      await kernel.loadIsolated(await makeProbe('env-allowed', '/env-allowed'), {
        kind: 'worker',
        sandbox: { envAllowlist: ['HYPERSOYO_TEST_SECRET'] },
      });
      const blocked = await adapter.server.inject({ method: 'GET', url: '/api/env-blocked' });
      const allowed = await adapter.server.inject({ method: 'GET', url: '/api/env-allowed' });
      expect(blocked.statusCode).toBe(200);
      expect(blocked.json()).toEqual({ hasSecret: false, hasPath: true });
      expect(allowed.json()).toEqual({ hasSecret: true, hasPath: false });
    } finally {
      if (previous === undefined) delete process.env['HYPERSOYO_TEST_SECRET'];
      else process.env['HYPERSOYO_TEST_SECRET'] = previous;
    }
  });
});
