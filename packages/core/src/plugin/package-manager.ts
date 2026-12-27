import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile, lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import semver from 'semver';
import {
  HyperSOYOError,
  HyperSOYOErrorCode,
  type PluginDefinition,
  type PluginMetadata,
} from '@hypersoyo/contracts';
import { parsePluginManifest } from './manifest.js';
import { FilePluginLoader } from './file-plugin-loader.js';
import { verifyPackageSignature, type PackageSignature } from './package-signing.js';

interface ActivePackageEntry {
  readonly version: string;
  readonly sha256: string;
}

export interface PreparedPackage {
  readonly name: string;
  readonly version: string;
  readonly directory: string;
  readonly metadata: PluginMetadata;
  readonly sha256: string;
}

export interface PackagePrepareOptions {
  readonly expectedName?: string;
  readonly currentVersion?: string;
  readonly allowSameVersion?: boolean;
  readonly expectedSha256?: string;
  readonly signature?: string;
  readonly keyId?: string;
}

export interface PackageManagerOptions {
  readonly trustedKeys?: Readonly<Record<string, string>>;
  readonly requireSignatures?: boolean;
}

function packageError(message: string, cause?: unknown): HyperSOYOError {
  return new HyperSOYOError(HyperSOYOErrorCode.PLUGIN_PACKAGE, message, { cause });
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function walkFiles(root: string, current = root, result: string[] = []): Promise<string[]> {
  const entries = await readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = join(current, entry.name);
    if (entry.isSymbolicLink()) throw packageError(`Symlink is not allowed in plugin packages: ${full}`);
    if (entry.isDirectory()) await walkFiles(root, full, result);
    else if (entry.isFile()) result.push(full);
    else throw packageError(`Special file is not allowed in plugin packages: ${full}`);
  }
  return result.sort((left, right) => left.localeCompare(right));
}

export async function computePackageHash(directory: string): Promise<string> {
  const root = resolve(directory);
  const files = await walkFiles(root);
  // Canonical per-file digests avoid variable-length delimiter framing collisions.
  const entries = await Promise.all(files.map(async (file) => {
    const relativePath = relative(root, file).replace(/\\/g, '/');
    const content = await readFile(file);
    return [relativePath, createHash('sha256').update(content).digest('hex')] as const;
  }));
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

export class PluginPackageManager {
  private readonly store: string;
  private readonly active = new Map<string, ActivePackageEntry>();
  private initialization?: Promise<void>;
  private queue: Promise<void> = Promise.resolve();

  public constructor(
    storeDirectory: string,
    private readonly options: PackageManagerOptions = {},
  ) {
    this.store = resolve(storeDirectory);
  }

  public initialize(): Promise<void> {
    if (this.initialization === undefined) this.initialization = this.loadIndex();
    return this.initialization;
  }

  public getStoreDirectory(): string {
    return this.store;
  }

  public activeNames(): string[] {
    return [...this.active.keys()].sort();
  }

  public activeVersion(name: string): string | undefined {
    return this.active.get(name)?.version;
  }

  public activeDirectory(name: string): string | undefined {
    const entry = this.active.get(name);
    return entry === undefined ? undefined : this.versionDirectory(name, entry.version);
  }

  public async prepare(sourceDirectory: string, options: PackagePrepareOptions = {}): Promise<PreparedPackage> {
    await this.initialize();
    const source = resolve(sourceDirectory);
    try {
      const sourceStat = await lstat(source);
      if (!sourceStat.isDirectory()) throw new TypeError('Package source must be a directory');
    } catch (error) {
      throw packageError(`Package source is not a directory: ${source}`, error);
    }

    const metadata = await this.readManifest(source);
    if (options.expectedName !== undefined && metadata.name !== options.expectedName) {
      throw packageError(`Package name ${metadata.name} does not match target plugin ${options.expectedName}`);
    }
    if (options.currentVersion !== undefined) {
      const comparison = semver.compare(metadata.version, options.currentVersion);
      if (comparison < 0 || (comparison === 0 && options.allowSameVersion !== true)) {
        throw packageError(
          `Package version ${metadata.version} must be newer than ${options.currentVersion}`,
        );
      }
    }
    const sourceHash = await computePackageHash(source);
    const signatureFile = await this.readSignatureFile(`${source}.sig.json`);
    const signature = options.signature ?? signatureFile?.signature;
    const keyId = options.keyId ?? signatureFile?.keyId;
    if (this.options.requireSignatures || signature !== undefined) {
      const publicKey = keyId === undefined ? undefined : this.options.trustedKeys?.[keyId];
      if (signature === undefined || keyId === undefined || publicKey === undefined ||
          !verifyPackageSignature(metadata, sourceHash, signature, publicKey)) {
        throw packageError(`Package signature verification failed for ${metadata.name} (keyId: ${keyId ?? 'missing'})`);
      }
    }
    if (options.expectedSha256 !== undefined) {
      const expected = options.expectedSha256.toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(expected) || expected !== sourceHash) {
        throw packageError(`Package SHA-256 verification failed for ${metadata.name}`);
      }
    }

    const target = this.versionDirectory(metadata.name, metadata.version);
    if (await exists(target)) {
      throw packageError(`Version directory already exists and will not be overwritten: ${target}`);
    }
    const staging = join(this.store, '.staging', `${metadata.name}-${metadata.version}-${randomUUID()}`);
    await mkdir(join(this.store, '.staging'), { recursive: true });
    try {
      await cp(source, staging, {
        recursive: true,
        force: false,
        errorOnExist: true,
        filter: (path) => !relative(source, path).split(/[\\/]/).includes('node_modules') &&
          !relative(source, path).split(/[\\/]/).includes('.git'),
      });
      const stagedHash = await computePackageHash(staging);
      if (stagedHash !== sourceHash) throw packageError(`Package changed or was corrupted during staging: ${metadata.name}`);
      await mkdir(dirname(target), { recursive: true });
      await this.assertContainedVersionTarget(target);
      await rename(staging, target);
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      if (error instanceof HyperSOYOError) throw error;
      throw packageError(`Failed to stage package ${metadata.name}@${metadata.version}`, error);
    }

    return {
      name: metadata.name,
      version: metadata.version,
      directory: target,
      metadata,
      sha256: sourceHash,
    };
  }

  public async activate(prepared: PreparedPackage): Promise<void> {
    await this.initialize();
    const operation = this.queue.then(async () => {
      const next = new Map(this.active);
      next.set(prepared.name, { version: prepared.version, sha256: prepared.sha256 });
      await this.writeIndex(next);
      this.replaceActiveMap(next);
    });
    this.queue = operation.catch(() => undefined);
    return operation;
  }

  public async discard(prepared: PreparedPackage): Promise<void> {
    const expectedDirectory = this.versionDirectory(prepared.name, prepared.version);
    if (resolve(prepared.directory) !== expectedDirectory) {
      throw packageError('Refusing to discard a package outside its exact version directory');
    }
    const active = this.active.get(prepared.name);
    if (active?.version === prepared.version) return;
    if (!(await exists(expectedDirectory))) return;
    await this.assertContainedVersionTarget(expectedDirectory);
    await rm(expectedDirectory, { recursive: true, force: true });
  }

  public async verifyActive(name: string): Promise<boolean> {
    await this.initialize();
    const entry = this.active.get(name);
    const directory = this.activeDirectory(name);
    if (entry === undefined || directory === undefined || !(await exists(directory))) return false;
    const hash = await computePackageHash(directory);
    return hash === entry.sha256;
  }

  private async readSignatureFile(path: string): Promise<PackageSignature | undefined> {
    if (!(await exists(path))) return undefined;
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
      throw packageError(`Invalid package signature JSON: ${path}`, error);
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw packageError(`Invalid package signature file: ${path}`);
    }
    const item = raw as { signature?: unknown; keyId?: unknown; algorithm?: unknown };
    if (typeof item.signature !== 'string' ||
        (item.keyId !== undefined && typeof item.keyId !== 'string') ||
        (item.algorithm !== undefined && item.algorithm !== 'Ed25519')) {
      throw packageError(`Invalid package signature fields: ${path}`);
    }
    return {
      signature: item.signature,
      keyId: typeof item.keyId === 'string' ? item.keyId : 'default',
      algorithm: 'Ed25519',
    };
  }

  public async loadDefinition(directory: string, expectedName?: string): Promise<PluginDefinition> {
    const loader = new FilePluginLoader();
    try {
      const discovered = (await loader.discover(directory)).find(
        (item) => expectedName === undefined || item.metadata.name === expectedName,
      );
      if (discovered === undefined) throw new Error('Plugin manifest was not found in package directory');
      return await loader.load(discovered);
    } catch (error) {
      if (error instanceof HyperSOYOError) throw error;
      throw packageError(`Unable to load packaged plugin from ${directory}`, error);
    }
  }

  private versionDirectory(name: string, version: string): string {
    if (semver.valid(version) === null || name.includes('/') || name.includes('\\') || name.includes('..')) {
      throw packageError(`Unsafe package name or version: ${name}@${version}`);
    }
    const base = resolve(this.store, name);
    const target = resolve(base, version);
    if (!target.startsWith(`${base}\\`) && !target.startsWith(`${base}/`)) {
      throw packageError(`Package path escapes package store: ${name}@${version}`);
    }
    return target;
  }

  public async inspectManifest(directory: string): Promise<PluginMetadata> {
    await this.initialize();
    return this.readManifest(resolve(directory));
  }

  private async readManifest(directory: string): Promise<PluginMetadata> {
    const manifestPath = join(directory, 'plugin.json');
    try {
      const raw: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
      return parsePluginManifest(raw, manifestPath);
    } catch (error) {
      throw packageError(`Invalid package manifest in ${directory}`, error);
    }
  }

  private async assertContainedVersionTarget(target: string): Promise<void> {
    const storeReal = await realpath(this.store);
    const parentReal = await realpath(dirname(target));
    const relativeParent = relative(storeReal, parentReal);
    if (relativeParent.startsWith('..') || isAbsolute(relativeParent)) {
      throw packageError('Package version parent resolves outside package store');
    }
    const linkStat = await lstat(target).catch((error: unknown) => {
      if (isNodeNotFound(error)) return undefined;
      throw error;
    });
    if (linkStat?.isSymbolicLink()) throw packageError('Package version directory cannot be a symlink');
  }

  private async loadIndex(): Promise<void> {
    const path = join(this.store, 'index.json');
    if (!(await exists(path))) return;
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
      throw packageError('Invalid plugin package index.json JSON', error);
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw) ||
        typeof (raw as { packages?: unknown }).packages !== 'object') {
      throw packageError('Invalid plugin package index.json');
    }
    const entries = (raw as { packages: Record<string, unknown> }).packages;
    for (const [name, value] of Object.entries(entries)) {
      const entry = value as { version?: unknown; sha256?: unknown };
      if (!/^[a-z][a-z0-9-]*$/.test(name) || typeof entry.version !== 'string' || semver.valid(entry.version) === null ||
          typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
        throw packageError(`Invalid active package entry: ${name}`);
      }
      this.active.set(name, { version: entry.version, sha256: entry.sha256 });
    }
  }

  private async writeIndex(next: ReadonlyMap<string, ActivePackageEntry>): Promise<void> {
    await mkdir(this.store, { recursive: true });
    const document = {
      version: 1,
      packages: Object.fromEntries([...next.entries()].sort(([left], [right]) => left.localeCompare(right))),
    };
    const temporary = join(this.store, `.index-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(document, null, 2), { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, join(this.store, 'index.json'));
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw packageError('Failed to persist plugin package index', error);
    }
  }

  private replaceActiveMap(next: ReadonlyMap<string, ActivePackageEntry>): void {
    this.active.clear();
    for (const [name, entry] of next) this.active.set(name, entry);
  }
}

function isNodeNotFound(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}
