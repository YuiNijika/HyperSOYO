import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { PackageBundle } from '@hypersoyo/contracts';
import { materializePackageBundle, createCoreKernel } from '@hypersoyo/core';
import { runCli, type CliContext } from '@hypersoyo/cli';
import { FastifyAdapter } from '@hypersoyo/fastify';
import BasePlugin from '@hypersoyo/plugin-base';
import LoggerPlugin from '@hypersoyo/plugin-logger';
import SystemManagerPlugin from '@hypersoyo/plugin-manager';
import { afterEach, describe, expect, it } from 'vitest';
import { createMetadata, silentLogger } from '../helpers.js';

let root: string;
const cleanupCallbacks: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  await Promise.all(cleanupCallbacks.splice(0).map((callback) => callback().catch(() => undefined)));
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

function validManifest() {
  return Buffer.from(JSON.stringify({
    name: 'bundle-plugin', displayName: 'Bundle', description: 'b', version: '1.0.0',
    apiVersion: '1', main: 'index.mjs', type: 'business', enabled: true,
    dependencies: {}, children: [], permissions: ['route.register'],
  })).toString('base64');
}

function validBundle(): PackageBundle {
  return {
    format: 'hypersoyo-bundle-v1',
    name: 'bundle-plugin',
    version: '1.0.0',
    files: [{ path: 'plugin.json', contentBase64: validManifest() }],
  };
}

describe('Package bundle validation and remote upload', () => {
  it('rejects traversal, drive paths, duplicates, bad base64 and decoded-size abuse before writing', async () => {
    root = await mkdtemp(join(tmpdir(), 'hypersoyo-bundle-safe-'));
    const incoming = join(root, 'incoming');
    const cases: Array<{ mutate: (bundle: PackageBundle) => PackageBundle; options?: { maxBundleBytes: number } }> = [
      { mutate: (b) => ({ ...b, files: [...b.files, { path: '../escape.txt', contentBase64: 'YQ==' }] }) },
      { mutate: (b) => ({ ...b, files: [...b.files, { path: '/abs.txt', contentBase64: 'YQ==' }] }) },
      { mutate: (b) => ({ ...b, files: [...b.files, { path: 'C:/drive.txt', contentBase64: 'YQ==' }] }) },
      { mutate: (b) => ({ ...b, files: [...b.files, { path: 'a\\b.txt', contentBase64: 'YQ==' }] }) },
      {
        mutate: (b) => ({
          ...b,
          files: [
            ...b.files,
            { path: 'dup.txt', contentBase64: 'YQ==' },
            { path: 'dup.txt', contentBase64: 'Yg==' },
          ],
        }),
      },
      { mutate: (b) => ({ ...b, files: [...b.files, { path: 'bad64.txt', contentBase64: 'not-base64!' }] }) },
      {
        mutate: (b) => ({ ...b, files: [...b.files, { path: 'large.txt', contentBase64: Buffer.alloc(512, 1).toString('base64') }] }),
        options: { maxBundleBytes: 64 },
      },
    ];
    for (const item of cases) {
      await expect(materializePackageBundle(item.mutate(validBundle()), incoming, item.options))
        .rejects.toMatchObject({ code: 'PLUGIN_PACKAGE' });
    }
    const outside = join(root, 'escape.txt');
    expect(await readFile(outside).catch(() => undefined)).toBeUndefined();
    await expect(readdir(incoming)).rejects.toThrowError();
  });

  it('uploads a signed bundle over real HTTP through CLI push and verifies with server trust keys', async () => {
    root = await mkdtemp(join(tmpdir(), 'hypersoyo-bundle-live-'));
    const logs: string[] = [];
    const errors: string[] = [];
    const localContext: CliContext = { stdout: (text) => logs.push(text), stderr: (text) => errors.push(text) };
    const keysDir = join(root, 'keys');
    expect(await runCli(['plugin', 'keygen', '--directory', keysDir], localContext)).toBe(0);
    const keys = JSON.parse(logs.at(-1)!) as { privateKey: string; publicKey: string };
    const publicKey = await readFile(keys.publicKey, 'utf8');

    const source = join(root, 'source');
    await mkdir(source);
    await writeFile(join(source, 'plugin.json'), JSON.stringify({
      name: 'remote-bundle', displayName: 'Remote', description: 'r', version: '1.0.0',
      apiVersion: '1', main: 'index.mjs', type: 'business', enabled: true,
      dependencies: {}, children: [], permissions: ['route.register'],
    }));
    await writeFile(join(source, 'index.mjs'),
      "export default class { async register(c) { await c.routes.register([{ method: 'GET', url: '/bundle-ok', handler: async () => ({ remoteBundle: true }) }]); } }\n");
    await runCli(['plugin', 'sign', source, '--private-key', keys.privateKey, '--key-id', 'release'], localContext);
    const bundleFile = join(root, 'remote.bundle.json');
    expect(await runCli(['plugin', 'bundle', source, '--output', bundleFile], localContext)).toBe(0);

    const managerToken = '{{SECRET_o74zmizc}}';
    const kernel = createCoreKernel({
      logger: silentLogger,
      capabilityGrants: { manager: ['system.manage'] },
      packageStoreDirectory: join(root, 'store'),
      packageTrustedKeys: { release: publicKey },
      requirePackageSignatures: true,
      config: { manager: { token: managerToken } },
    });
    cleanupCallbacks.push(() => kernel.shutdown());
    const adapter = new FastifyAdapter(kernel);
    cleanupCallbacks.push(() => adapter.close());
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

    const denied = await adapter.server.inject({
      method: 'POST', url: '/system/packages/upload', payload: { bundle: JSON.parse(await readFile(bundleFile, 'utf8')) },
    });
    expect(denied.statusCode).toBe(401);

    expect(await runCli([
      'plugin', 'push', bundleFile, '--server', address, '--token', managerToken,
    ], localContext)).toBe(0);
    const route = await adapter.server.inject({ method: 'GET', url: '/api/bundle-ok' });
    expect(route.statusCode).toBe(200);
    expect(route.json()).toEqual({ remoteBundle: true });
    expect(await readdir(join(root, 'store', 'uploads'))).toEqual([]);

    // Remove signature from envelope: mandatory signature policy must reject unsigned upload.
    const unsigned = JSON.parse(await readFile(bundleFile, 'utf8')) as PackageBundle;
    const badBundleFile = join(root, 'unsigned.bundle.json');
    const cleanBundle = JSON.parse(JSON.stringify(unsigned)) as Record<string, unknown>;
    delete cleanBundle['signature'];
    delete cleanBundle['keyId'];
    await writeFile(badBundleFile, JSON.stringify(cleanBundle));
    expect(await runCli([
      'plugin', 'push', badBundleFile, '--server', address, '--token', managerToken,
    ], localContext)).toBe(1);
    expect(kernel.plugins.list().filter((plugin) => plugin.metadata.name === 'remote-bundle')).toHaveLength(1);
  });
});
