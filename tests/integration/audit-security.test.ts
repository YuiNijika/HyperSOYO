import { mkdtemp, mkdir, readFile, rm, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { HttpError } from '@hypersoyo/contracts';
import { createCoreKernel, computePackageHash, type CoreKernel } from '@hypersoyo/core';
import { createHash } from 'node:crypto';
import { FastifyAdapter } from '@hypersoyo/fastify';
import BasePlugin from '@hypersoyo/plugin-base';
import { ConfigService } from '@hypersoyo/plugin-config';
import LoggerPlugin, { LoggerService } from '@hypersoyo/plugin-logger';
import SystemManagerPlugin from '@hypersoyo/plugin-manager';
import { afterEach, describe, expect, it } from 'vitest';
import { createMetadata, silentLogger } from '../helpers.js';

const roots: string[] = [];
const adapters: FastifyAdapter[] = [];
const kernels: CoreKernel[] = [];

afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.close().catch(() => undefined)));
  await Promise.all(kernels.splice(0).map((kernel) => kernel.shutdown().catch(() => undefined)));
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function maliciousUnsignedPackage(): Promise<{ dir: string; marker: string }> {
  const root = await mkdtemp(join(tmpdir(), 'hypersoyo-unsigned-'));
  roots.push(root);
  const dir = join(root, 'pkg');
  const marker = join(root, 'EXECUTED_TOP_LEVEL');
  await mkdir(dir);
  await writeFile(join(dir, 'plugin.json'), JSON.stringify({
    name: 'unsigned-evil', displayName: 'Unsigned', description: 'u', version: '1.0.0',
    apiVersion: '1', main: 'index.mjs', type: 'business', enabled: true,
    dependencies: {}, children: [], permissions: [],
  }));
  await writeFile(join(dir, 'index.mjs'),
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'executed');\nexport default class { async register() {} }\n`);
  return { dir, marker };
}

describe('Self-audit security boundaries', () => {
  it('uses unambiguous package hashing so distinct file sets cannot share a delimiter-collision hash', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hypersoyo-hash-frame-'));
    roots.push(root);
    const left = join(root, 'left');
    const right = join(root, 'right');
    await mkdir(left);
    await mkdir(right);
    await writeFile(join(left, 'a.txt'), Buffer.from('Y\0b\0C'));
    await writeFile(join(right, 'a.txt'), Buffer.from('Y'));
    await writeFile(join(right, 'b'), Buffer.from('C'));

    const legacy = async (directory: string, files: string[]) => {
      const hash = createHash('sha256');
      for (const file of files) hash.update(file).update('\0').update(await readFile(join(directory, file))).update('\0');
      return hash.digest('hex');
    };
    expect(await legacy(left, ['a.txt'])).toBe(await legacy(right, ['a.txt', 'b']));
    expect(await computePackageHash(left)).not.toBe(await computePackageHash(right));
  });
  it.each(['manager-install', 'kernel-install'] as const)('never executes unsigned package top-level code before signature verification (%s)', async (entry) => {
    const { dir, marker } = await maliciousUnsignedPackage();
    const kernel = createCoreKernel({
      logger: silentLogger,
      packageStoreDirectory: join(dir, '..', 'store'),
      packageTrustedKeys: {},
      requirePackageSignatures: true,
    });
    kernels.push(kernel);

    const promise = entry === 'manager-install' ? kernel.plugins.install(dir) : kernel.installPackage(dir);
    await expect(promise).rejects.toMatchObject({ code: 'PLUGIN_PACKAGE' });
    expect(await readFile(marker, 'utf8').catch(() => undefined)).toBeUndefined();
  });

  it('maps malformed package JSON and signature JSON to HTTP 422 instead of 500', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hypersoyo-bad-pkg-'));
    roots.push(root);
    const token = '{{SECRET_xjehv5ws}}';
    const kernel = createCoreKernel({
      logger: silentLogger,
      capabilityGrants: { manager: ['system.manage'] },
      packageStoreDirectory: join(root, 'store'),
      config: { manager: { token } },
    });
    kernels.push(kernel);
    const adapter = new FastifyAdapter(kernel);
    adapters.push(adapter);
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
    const headers = { authorization: `Bearer ${token}` };

    const brokenDir = join(root, 'broken');
    await mkdir(brokenDir);
    await writeFile(join(brokenDir, 'plugin.json'), '{broken');
    const badManifest = await adapter.server.inject({
      method: 'POST', url: '/system/plugins/install', headers, payload: { sourceDirectory: brokenDir },
    });
    expect(badManifest.statusCode).toBe(422);

    const sigDir = join(root, 'bad-sig');
    await mkdir(sigDir);
    await writeFile(join(sigDir, 'plugin.json'), JSON.stringify({
      name: 'sig-json-test', displayName: 'Sig', description: 's', version: '1.0.0',
      apiVersion: '1', main: 'index.mjs', type: 'business', enabled: true,
      dependencies: {}, children: [], permissions: [],
    }));
    await writeFile(join(sigDir, 'index.mjs'), 'export default class { async register(){} }\n');
    await writeFile(`${sigDir}.sig.json`, '{broken');
    const badSig = await adapter.server.inject({
      method: 'POST', url: '/system/plugins/install', headers, payload: { sourceDirectory: sigDir },
    });
    expect(badSig.statusCode).toBe(422);
  });

  it('rejects a symlink main entry that resolves outside the plugin directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hypersoyo-symlink-main-'));
    roots.push(root);
    const dir = join(root, 'pkg');
    await mkdir(dir);
    const outside = join(root, 'outside.mjs');
    await writeFile(outside, 'export default class { async register(){} }\n');
    try {
      await symlink(outside, join(dir, 'link.mjs'), 'file');
    } catch {
      return; // Host lacks symlink privilege; lexical containment is covered by existing loader tests.
    }
    await writeFile(join(dir, 'plugin.json'), JSON.stringify({
      name: 'symlink-entry', displayName: 'Sym', description: 's', version: '1.0.0',
      apiVersion: '1', main: 'link.mjs', type: 'business', enabled: true,
      dependencies: {}, children: [], permissions: [],
    }));
    const kernel = createCoreKernel({ logger: silentLogger });
    kernels.push(kernel);
    await expect(kernel.load([dir])).rejects.toMatchObject({
      code: 'MANIFEST_VALIDATION',
      details: { issues: [{ path: '/main' }] },
    });
  });

  it('redacts secret keys inside nested config arrays', () => {
    const service = new ConfigService({
      connections: [{ apiToken: 'array-secret', host: 'db.internal', nested: { password: 'deep-secret' } }],
    });
    const serialized = JSON.stringify(service.snapshot());
    expect(serialized).not.toContain('array-secret');
    expect(serialized).not.toContain('deep-secret');
    expect(serialized).toContain('db.internal');
  });

  it('validates HttpError status codes and redacts nested logger secrets', () => {
    expect(() => new HttpError(700, 'BAD_STATUS', 'invalid')).toThrowError(RangeError);
    const logger = new LoggerService(silentLogger);
    logger.write('info', 'demo', 'nested secret test', {
      auth: { token: 'super-secret', safe: 'visible' },
      list: [{ password: 'pw-secret' }],
    });
    const entry = logger.history('demo', 1)[0]!;
    const serialized = JSON.stringify(entry.context);
    expect(serialized).not.toContain('super-secret');
    expect(serialized).not.toContain('pw-secret');
    expect(serialized).toContain('visible');
  });
});
