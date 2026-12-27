import { ManifestValidationError } from '@hypersoyo/contracts';
import { FilePluginLoader } from '@hypersoyo/core';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createMetadata } from '../helpers.js';

const temporaryDirectories: string[] = [];

async function createTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'hypersoyo-'));
  temporaryDirectories.push(directory);
  return directory;
}

async function writePlugin(
  root: string,
  name: string,
  entry = 'export default class ExamplePlugin { async register() {} }\n',
): Promise<void> {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, 'plugin.json'),
    JSON.stringify(createMetadata(name, { main: 'index.mjs' })),
    'utf8',
  );
  await writeFile(join(directory, 'index.mjs'), entry, 'utf8');
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(async (directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe('FilePluginLoader', () => {
  it('discovers manifests, derives nested parent relationships, and loads ESM plugins', async () => {
    const root = await createTemporaryDirectory();
    await writePlugin(root, 'user');
    await writePlugin(join(root, 'user'), 'profile');
    const loader = new FilePluginLoader();

    const discovered = await loader.discover(root);
    expect(discovered.map((plugin) => plugin.metadata.name)).toEqual(['profile', 'user']);
    expect(discovered.find((plugin) => plugin.metadata.name === 'profile')?.parent).toBe('user');

    const parent = discovered.find((plugin) => plugin.metadata.name === 'user');
    expect(parent).toBeDefined();
    const definition = await loader.load(parent!);
    expect(definition.metadata.name).toBe('user');
    expect(definition.instance.register).toBeTypeOf('function');
  });

  it('rejects invalid manifests with schema issues', async () => {
    const root = await createTemporaryDirectory();
    const directory = join(root, 'broken');
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'plugin.json'),
      JSON.stringify({ ...createMetadata('broken'), enabled: 'yes' }),
      'utf8',
    );

    await expect(new FilePluginLoader().discover(root)).rejects.toBeInstanceOf(
      ManifestValidationError,
    );
  });

  it('rejects entry points outside the plugin directory', async () => {
    const root = await createTemporaryDirectory();
    const directory = join(root, 'unsafe');
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'plugin.json'),
      JSON.stringify(createMetadata('unsafe', { main: '../outside.mjs' })),
      'utf8',
    );

    await expect(new FilePluginLoader().discover(root)).rejects.toMatchObject({
      details: {
        issues: [{ path: '/main', message: 'Entry point must stay inside the plugin directory' }],
      },
    });
  });
});
