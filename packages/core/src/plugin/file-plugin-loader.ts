import type {
  DiscoveredPlugin,
  HyperPlugin,
  PluginDefinition,
  PluginLoader,
} from '@hypersoyo/contracts';
import { ManifestValidationError, PluginLoadError } from '@hypersoyo/contracts';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parsePluginManifest } from './manifest.js';

const IGNORED_DIRECTORIES = new Set(['node_modules', 'dist', 'coverage', '.git']);

export class FilePluginLoader implements PluginLoader {
  public async discover(directory: string, parent?: string): Promise<DiscoveredPlugin[]> {
    const discovered: DiscoveredPlugin[] = [];
    await this.scan(resolve(directory), discovered, parent);
    return discovered.sort((left, right) =>
      left.metadata.name.localeCompare(right.metadata.name),
    );
  }

  public async load(plugin: DiscoveredPlugin): Promise<PluginDefinition> {
    try {
      await stat(plugin.entryPath);
      const module: Record<string, unknown> = await import(
        `${pathToFileURL(plugin.entryPath).href}?hypersoyoLoad=${randomUUID()}`
      );
      const exported = module['default'];
      const instance = await this.createInstance(exported);
      return {
        metadata: plugin.metadata,
        instance,
        instanceFactory: async () => {
          const url = `${pathToFileURL(plugin.entryPath).href}?hypersoyoInstance=${randomUUID()}`;
          const fresh = (await import(url)) as Record<string, unknown>;
          return this.createInstance(fresh['default']);
        },
        directory: plugin.directory,
        ...(plugin.parent !== undefined ? { parent: plugin.parent } : {}),
      };
    } catch (error) {
      if (error instanceof PluginLoadError) {
        throw error;
      }
      throw new PluginLoadError(plugin.metadata.name, error);
    }
  }

  private async scan(
    directory: string,
    discovered: DiscoveredPlugin[],
    parent?: string,
  ): Promise<void> {
    const manifestPath = join(directory, 'plugin.json');
    const hasManifest = await this.exists(manifestPath);

    if (hasManifest) {
      let raw: unknown;
      try {
        raw = JSON.parse(await readFile(manifestPath, 'utf8'));
      } catch (error) {
        throw new ManifestValidationError(manifestPath, ['Invalid JSON'], error);
      }
      const metadata = parsePluginManifest(raw, manifestPath);
      const entryPath = resolve(directory, metadata.main);
      const relativeEntry = relative(directory, entryPath);
      if (
        relativeEntry.length === 0 ||
        relativeEntry.startsWith('..') ||
        isAbsolute(relativeEntry)
      ) {
        throw new ManifestValidationError(manifestPath, [
          { path: '/main', message: 'Entry point must stay inside the plugin directory' },
        ]);
      }
      try {
        const realDirectory = await realpath(directory);
        const realEntry = await realpath(entryPath);
        const realRelative = relative(realDirectory, realEntry);
        if (realRelative.length === 0 || realRelative.startsWith('..') || isAbsolute(realRelative)) {
          throw new Error('Entry point resolves outside plugin directory');
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'Entry point resolves outside plugin directory') {
          throw new ManifestValidationError(manifestPath, [
            { path: '/main', message: 'Entry point must stay inside the plugin directory' },
          ], error);
        }
        // Missing entry files are reported by load(); only existing symlinks can violate realpath containment.
      }
      discovered.push({
        metadata,
        directory,
        entryPath,
        ...(parent !== undefined ? { parent } : {}),
      });
      parent = metadata.name;
    }

    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      throw new PluginLoadError(parent ?? directory, error);
    }

    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isDirectory() || IGNORED_DIRECTORIES.has(entry.name)) {
        continue;
      }
      await this.scan(join(directory, entry.name), discovered, parent);
    }
  }

  private async createInstance(exported: unknown): Promise<HyperPlugin> {
    let instance: unknown = exported;
    if (typeof exported === 'function') {
      try {
        const PluginConstructor = exported as new () => unknown;
        instance = new PluginConstructor();
      } catch (error) {
        throw new TypeError('Unable to construct the default plugin export', { cause: error });
      }
    }

    if (
      typeof instance !== 'object' ||
      instance === null ||
      !('register' in instance) ||
      typeof instance.register !== 'function'
    ) {
      throw new TypeError('Default export must implement HyperPlugin');
    }
    return instance as HyperPlugin;
  }

  private async exists(path: string): Promise<boolean> {
    try {
      await stat(path);
      return true;
    } catch {
      return false;
    }
  }
}
