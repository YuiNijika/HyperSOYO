import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCoreKernel, type CoreKernel } from '@hypersoyo/core';
import { runCli, type CliContext } from '@hypersoyo/cli';
import { FastifyAdapter } from '@hypersoyo/fastify';
import BasePlugin from '@hypersoyo/plugin-base';
import LoggerPlugin from '@hypersoyo/plugin-logger';
import SystemManagerPlugin from '@hypersoyo/plugin-manager';
import { afterEach, describe, expect, it } from 'vitest';
import { createMetadata, silentLogger } from '../helpers.js';

const temporary: string[] = [];
const servers: FastifyAdapter[] = [];
const kernels: CoreKernel[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close().catch(() => undefined)));
  await Promise.all(kernels.splice(0).map((kernel) => kernel.shutdown().catch(() => undefined)));
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function contextFor(logs: string[], errors: string[] = [], overrides: Partial<CliContext> = {}): CliContext {
  return {
    cwd: process.cwd(),
    stdout: (text) => { logs.push(text); },
    stderr: (text) => { errors.push(text); },
    ...overrides,
  };
}

describe('HyperSOYO SDK and CLI', () => {
  it('generates a plugin that compiles with TypeScript and packages with verifiable SHA-256', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hypersoyo-cli-'));
    temporary.push(root);
    const logs: string[] = [];
    const errors: string[] = [];
    const context = contextFor(logs, errors);
    expect(await runCli(['create', 'sample-app', '--directory', root], context)).toBe(0);
    expect(JSON.parse(await readFile(join(root, 'sample-app', 'package.json'), 'utf8')).scripts.dev).toBe('tsx src/server.ts');

    expect(await runCli(['plugin', 'create', 'user-profile', '--directory', root], context)).toBe(0);
    const pluginDir = join(root, 'user-profile');
    const require = createRequire(import.meta.url);
    const tsc = require.resolve('typescript/bin/tsc');
    execFileSync(process.execPath, [tsc, '-p', pluginDir], { stdio: 'inherit' });
    expect(await readFile(join(pluginDir, 'dist', 'index.js'), 'utf8')).toContain('user-profile');

    const artifactRoot = join(root, 'artifacts');
    expect(await runCli(['plugin', 'pack', pluginDir, '--output', artifactRoot], context)).toBe(0);
    const artifactDir = join(artifactRoot, 'user-profile-0.1.0');
    expect(await runCli(['plugin', 'verify', artifactDir], context)).toBe(0);
    const runtimeKernel = createCoreKernel({
      logger: silentLogger,
      packageStoreDirectory: join(root, 'plugin-store'),
    });
    kernels.push(runtimeKernel);
    await runtimeKernel.installPackage(artifactDir);
    expect(runtimeKernel.plugins.get('user-profile').state).toBe('ready');

    expect(await runCli(['plugin', 'inspect', 'user-profile', '--directory', root], context)).toBe(0);
    const inspectPayload = JSON.parse(logs.at(-1)!);
    expect(inspectPayload[0]).toMatchObject({ name: 'user-profile', version: '0.1.0' });

    await writeFile(join(artifactDir, 'dist', 'index.js'), 'tampered');
    expect(await runCli(['plugin', 'verify', artifactDir], context)).toBe(1);
    expect(errors.at(-1)).toContain('SHA-256 mismatch');
  });

  it('sends remote lifecycle requests with Bearer auth and explicit JSON bodies', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown; auth?: string }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        ...(init?.body !== undefined ? { body: JSON.parse(String(init.body)) } : {}),
        ...(headers?.['authorization'] !== undefined ? { auth: headers['authorization'] } : {}),
      });
      return new Response(JSON.stringify({ code: 200, message: 'ok', data: [] }), { status: 200 });
    };
    const logs: string[] = [];
    const errors: string[] = [];
    const base = ['--server', 'http://127.0.0.1:4000', '--token', '{{SECRET_4mf2n7qa}}'];
    const context = contextFor(logs, errors, { fetch: fakeFetch, env: {} });

    expect(await runCli(['plugin', 'list', ...base], context)).toBe(0);
    expect(await runCli(['plugin', 'inspect', 'user', ...base], context)).toBe(0);
    expect(await runCli(['plugin', 'enable', 'user', ...base], context)).toBe(0);
    expect(await runCli(['plugin', 'reload', 'user', ...base], context)).toBe(0);
    expect(await runCli(['plugin', 'install', '/packages/user', ...base], context)).toBe(0);
    expect(await runCli(['plugin', 'update', 'user', '/packages/user-v2', ...base], context)).toBe(0);
    expect(await runCli(['plugin', 'uninstall', 'user', ...base], context)).toBe(0);

    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'GET http://127.0.0.1:4000/system/plugins',
      'GET http://127.0.0.1:4000/system/plugins/user',
      'POST http://127.0.0.1:4000/system/plugins/user/enable',
      'POST http://127.0.0.1:4000/system/plugins/user/reload',
      'POST http://127.0.0.1:4000/system/plugins/install',
      'POST http://127.0.0.1:4000/system/plugins/user/update',
      'DELETE http://127.0.0.1:4000/system/plugins/user',
    ]);
    expect(calls[4]?.body).toEqual({ sourceDirectory: '/packages/user' });
    expect(calls[5]?.body).toEqual({ sourceDirectory: '/packages/user-v2' });
    expect(calls.every((call) => call.auth === 'Bearer {{SECRET_4mf2n7qa}}')).toBe(true);
  });

  it('installs a local package into a live Manager through the real CLI and HTTP server', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hypersoyo-cli-live-'));
    temporary.push(root);
    const packageDir = join(root, 'package');
    await mkdir(packageDir);
    await writeFile(join(packageDir, 'plugin.json'), JSON.stringify({
      name: 'cli-installed', displayName: 'CLI', description: 'cli', version: '1.0.0',
      apiVersion: '1', main: 'index.mjs', type: 'business', enabled: true,
      dependencies: {}, children: [], permissions: ['route.register'],
    }));
    await writeFile(
      join(packageDir, 'index.mjs'),
      "export default class { async register(c) { await c.routes.register([{ method: 'GET', url: '/cli-ok', handler: async () => ({ cli: true }) }]); } }\n",
    );
    const token = '{{SECRET_5kymbg2b}}';
    const kernel = createCoreKernel({
      logger: silentLogger,
      capabilityGrants: { manager: ['system.manage'] },
      packageStoreDirectory: join(root, 'store'),
      config: { manager: { token } },
    });
    kernels.push(kernel);
    const adapter = new FastifyAdapter(kernel);
    servers.push(adapter);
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
    ]);
    const address = await adapter.listen({ port: 0 });
    const logs: string[] = [];
    const errors: string[] = [];
    const context = contextFor(logs, errors, {
      env: { SYSTEM_MANAGER_TOKEN: token, HYPERSOYO_SERVER: address },
    });
    expect(await runCli(['plugin', 'install', packageDir], context)).toBe(0);
    expect(await runCli(['plugin', 'disable', 'cli-installed'], context)).toBe(0);
    expect(await runCli(['plugin', 'enable', 'cli-installed'], context)).toBe(0);
    expect((await adapter.server.inject({ method: 'GET', url: '/api/cli-ok' })).json()).toEqual({ cli: true });
    expect(kernel.plugins.get('cli-installed').metadata.name).toBe('cli-installed');
  });
});
