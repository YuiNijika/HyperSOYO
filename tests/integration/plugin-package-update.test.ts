import { mkdtemp, readFile, rm, writeFile, mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { computePackageHash, createCoreKernel, type CoreKernel } from '@hypersoyo/core';
import { FastifyAdapter } from '@hypersoyo/fastify';
import BasePlugin from '@hypersoyo/plugin-base';
import LoggerPlugin from '@hypersoyo/plugin-logger';
import SystemManagerPlugin from '@hypersoyo/plugin-manager';
import { afterEach, describe, expect, it } from 'vitest';
import { createMetadata, silentLogger } from '../helpers.js';

let root: string;
const kernels: CoreKernel[] = [];
const adapters: FastifyAdapter[] = [];

afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.close().catch(() => undefined)));
  await Promise.all(kernels.splice(0).map((kernel) => kernel.shutdown().catch(() => undefined)));
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

async function makePackage(version: string, label: string, failBootstrap = false): Promise<string> {
  const directory = join(root, `source-${version}-${label}`);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'plugin.json'), JSON.stringify({
    name: 'versioned-plugin', displayName: 'Versioned', description: 'test', version,
    apiVersion: '1', main: 'index.mjs', type: 'business', enabled: true,
    dependencies: {}, children: [], permissions: ['route.register'],
  }));
  await writeFile(
    join(directory, 'index.mjs'),
    `const VERSION = '${label}';\nexport default class { async register(context) { await context.routes.register([{ method: 'GET', url: '/version', handler: async () => ({ label: VERSION }) }]); } async bootstrap() { ${failBootstrap ? "throw new Error('candidate package failure');" : ''} } }\n`,
  );
  return directory;
}

function newKernel(store: string, withManager = false): { kernel: CoreKernel; adapter: FastifyAdapter | undefined } {
  const token = '{{SECRET_2fbrdmwt}}';
  const kernel = createCoreKernel({
    logger: silentLogger,
    capabilityGrants: { manager: ['system.manage'] },
    packageStoreDirectory: store,
    config: { manager: { token } },
  });
  kernels.push(kernel);
  const adapter = withManager ? new FastifyAdapter(kernel) : undefined;
  if (adapter !== undefined) adapters.push(adapter);
  return { kernel, adapter };
}

async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch { return false; }
}

describe('Plugin package installation and update transactions', () => {
  it('installs and updates immutable version directories without touching running files', async () => {
    root = await mkdtemp(join(tmpdir(), 'hypersoyo-package-'));
    const store = join(root, 'store');
    const sourceV1 = await makePackage('1.0.0', 'v1');
    const { kernel, adapter } = newKernel(store, true);
    await kernel.installPackage(sourceV1);
    expect(kernel.plugins.get('versioned-plugin').metadata.version).toBe('1.0.0');
    expect((await adapter!.server.inject({ method: 'GET', url: '/api/version' })).json()).toEqual({ label: 'v1' });

    const sourceV2 = await makePackage('1.1.0', 'v2');
    const hash = await computePackageHash(sourceV2);
    const updated = await kernel.plugins.update('versioned-plugin', sourceV2, { expectedSha256: hash });
    expect(updated.metadata.version).toBe('1.1.0');
    expect(updated.generation).toBe(2);
    expect((await adapter!.server.inject({ method: 'GET', url: '/api/version' })).json()).toEqual({ label: 'v2' });

    const v1Entry = (await readFile(join(sourceV1, 'index.mjs'), 'utf8')).includes("const VERSION = 'v1'");
    expect(v1Entry).toBe(true);
    expect(await exists(join(store, 'versioned-plugin', '1.0.0', 'plugin.json'))).toBe(true);
    expect(await exists(join(store, 'versioned-plugin', '1.1.0', 'plugin.json'))).toBe(true);

    // Restart with only the original v1 discovery directory: active index must select v1.1.0.
    await kernel.shutdown();
    const restarted = newKernel(store).kernel;
    await restarted.load([sourceV1]);
    expect(restarted.plugins.get('versioned-plugin').metadata.version).toBe('1.1.0');
    expect(restarted.packages.activeVersion('versioned-plugin')).toBe('1.1.0');
  });

  it('rejects tampered hashes, downgrade versions and mismatched names before touching runtime', async () => {
    root = await mkdtemp(join(tmpdir(), 'hypersoyo-package-'));
    const store = join(root, 'store');
    const sourceV1 = await makePackage('1.0.0', 'v1');
    const { kernel } = newKernel(store);
    await kernel.installPackage(sourceV1);

    const tampered = await makePackage('1.1.0', 'v2');
    await expect(kernel.plugins.update('versioned-plugin', tampered, {
      expectedSha256: '0'.repeat(64),
    })).rejects.toMatchObject({ code: 'PLUGIN_PACKAGE' });
    expect(await exists(join(store, 'versioned-plugin', '1.1.0'))).toBe(false);

    const downgrade = await makePackage('0.9.0', 'old');
    await expect(kernel.plugins.update('versioned-plugin', downgrade)).rejects.toThrowError(/newer/);

    const mismatch = join(root, 'mismatch');
    await mkdir(mismatch);
    await writeFile(join(mismatch, 'plugin.json'), JSON.stringify({
      name: 'other-plugin', version: '2.0.0', displayName: 'other', description: 'x', main: 'index.mjs',
      apiVersion: '1', type: 'business', enabled: true, dependencies: {}, children: [], permissions: [],
    }));
    await writeFile(join(mismatch, 'index.mjs'), 'export default class { async register(){} }\n');
    await expect(kernel.plugins.update('versioned-plugin', mismatch)).rejects.toMatchObject({ code: 'PLUGIN_PACKAGE' });
    expect(kernel.plugins.get('versioned-plugin').metadata.version).toBe('1.0.0');
  });

  it('discards a failed candidate package and keeps the previous active version and instance', async () => {
    root = await mkdtemp(join(tmpdir(), 'hypersoyo-package-'));
    const store = join(root, 'store');
    const sourceV1 = await makePackage('1.0.0', 'v1');
    const sourceV2 = await makePackage('1.1.0', 'v2');
    const badV3 = await makePackage('1.2.0', 'bad', true);
    const { kernel, adapter } = newKernel(store, true);
    await adapter!.listen({ port: 0 });
    await kernel.installPackage(sourceV1);
    await kernel.plugins.update('versioned-plugin', sourceV2);
    const beforeId = kernel.plugins.get('versioned-plugin').instanceId;

    await expect(kernel.plugins.update('versioned-plugin', badV3)).rejects.toMatchObject({
      code: 'PLUGIN_INITIALIZATION',
    });
    expect(await exists(join(store, 'versioned-plugin', '1.2.0'))).toBe(false);
    expect(kernel.plugins.get('versioned-plugin').metadata.version).toBe('1.1.0');
    expect(kernel.plugins.get('versioned-plugin').instanceId).toBe(beforeId);
    expect(kernel.packages.activeVersion('versioned-plugin')).toBe('1.1.0');
  });

  it('provides authenticated HTTP /update and rejects malformed requests', async () => {
    root = await mkdtemp(join(tmpdir(), 'hypersoyo-package-'));
    const store = join(root, 'store');
    const sourceV1 = await makePackage('1.0.0', 'v1');
    const sourceV2 = await makePackage('1.1.0', 'http-v2');
    const { kernel, adapter } = newKernel(store, true);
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
    await kernel.installPackage(sourceV1);
    const token = '{{SECRET_2fbrdmwt}}';
    const headers = { authorization: `Bearer ${token}` };

    const bad = await adapter!.server.inject({ method: 'POST', url: '/system/plugins/versioned-plugin/update', headers, payload: {} });
    expect(bad.statusCode).toBe(400);
    const updated = await adapter!.server.inject({
      method: 'POST', url: '/system/plugins/versioned-plugin/update', headers,
      payload: { sourceDirectory: sourceV2 },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().data.metadata.version).toBe('1.1.0');
    expect(kernel.plugins.get('versioned-plugin').metadata.version).toBe('1.1.0');
  });
});
