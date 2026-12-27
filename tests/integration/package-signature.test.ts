import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCoreKernel, type CoreKernel } from '@hypersoyo/core';
import { runCli, type CliContext } from '@hypersoyo/cli';
import { afterEach, describe, expect, it } from 'vitest';
import { silentLogger } from '../helpers.js';

let root: string;
const kernels: CoreKernel[] = [];

afterEach(async () => {
  await Promise.all(kernels.splice(0).map((kernel) => kernel.shutdown().catch(() => undefined)));
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

async function writePlugin(version: string, label: string): Promise<string> {
  const directory = join(root, `source-${version}-${label}`);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'plugin.json'), JSON.stringify({
    name: 'signed-plugin', displayName: 'Signed', description: 's', version,
    apiVersion: '1', main: 'index.mjs', type: 'business', enabled: true,
    dependencies: {}, children: [], permissions: [],
  }));
  await writeFile(join(directory, 'index.mjs'), `export default class { async register() {} }\n`);
  return directory;
}

describe('Ed25519 package signatures and at-rest integrity', () => {
  it('verifies trusted publisher keys and refuses unsigned or wrong-key packages', async () => {
    root = await mkdtemp(join(tmpdir(), 'hypersoyo-sign-'));
    const logs: string[] = [];
    const errors: string[] = [];
    const context: CliContext = { stdout: (text) => logs.push(text), stderr: (text) => errors.push(text) };
    const keysDir = join(root, 'keys');
    expect(await runCli(['plugin', 'keygen', '--directory', keysDir], context)).toBe(0);
    const keys = JSON.parse(logs.at(-1)!) as { privateKey: string; publicKey: string };
    const publicKey = await readFile(keys.publicKey, 'utf8');

    const sourceV1 = await writePlugin('1.0.0', 'v1');
    const unsignedV2 = await writePlugin('1.1.0', 'unsigned');
    expect(await runCli([
      'plugin', 'sign', sourceV1, '--private-key', keys.privateKey, '--key-id', 'ci',
    ], context)).toBe(0);
    expect(await runCli([
      'plugin', 'verify', sourceV1, '--public-key', keys.publicKey,
    ], context)).toBe(0);

    const store = join(root, 'store');
    const options = {
      logger: silentLogger,
      packageStoreDirectory: store,
      packageTrustedKeys: { ci: publicKey },
      requirePackageSignatures: true,
    };
    const kernel = createCoreKernel(options);
    kernels.push(kernel);
    await expect(kernel.installPackage(unsignedV2)).rejects.toMatchObject({ code: 'PLUGIN_PACKAGE' });
    await kernel.installPackage(sourceV1);
    expect(kernel.plugins.get('signed-plugin').metadata.version).toBe('1.0.0');

    const attackerKey = await import('node:crypto').then(({ generateKeyPairSync }) => generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    }));
    const wrongSource = await writePlugin('1.1.0', 'wrong2');
    expect(await runCli([
      'plugin', 'sign', wrongSource, '--private-key', join(root, 'attacker.pem'), '--key-id', 'ci',
    ], context)).toBe(1);
    await writeFile(join(root, 'attacker.pem'), attackerKey.privateKey);
    expect(await runCli([
      'plugin', 'sign', wrongSource, '--private-key', join(root, 'attacker.pem'), '--key-id', 'ci',
    ], context)).toBe(0);
    await expect(kernel.plugins.update('signed-plugin', wrongSource)).rejects.toMatchObject({
      code: 'PLUGIN_PACKAGE',
    });

    const signedV2 = await writePlugin('1.2.0', 'good');
    await runCli(['plugin', 'sign', signedV2, '--private-key', keys.privateKey, '--key-id', 'ci'], context);
    await kernel.plugins.update('signed-plugin', signedV2);
    expect(kernel.plugins.get('signed-plugin').metadata.version).toBe('1.2.0');

    // Tamper with the installed immutable version directory; restart must refuse to load it.
    const activeIndex = join(store, 'signed-plugin', '1.2.0', 'index.mjs');
    await writeFile(activeIndex, `${await readFile(activeIndex, 'utf8')}\n// tampered\n`);
    const restarted = createCoreKernel(options);
    kernels.push(restarted);
    await expect(restarted.load([sourceV1])).rejects.toMatchObject({ code: 'PLUGIN_PACKAGE' });
  });
});
