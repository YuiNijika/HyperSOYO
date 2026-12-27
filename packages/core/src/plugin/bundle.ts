import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import type {
  PackageBundle,
  PackageBundleFile,
  PackageBundleInstallOptions,
} from '@hypersoyo/contracts';
import { HyperSOYOError, HyperSOYOErrorCode } from '@hypersoyo/contracts';
import { parsePluginManifest } from './manifest.js';

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function bundleError(message: string, cause?: unknown): HyperSOYOError {
  return new HyperSOYOError(HyperSOYOErrorCode.PLUGIN_PACKAGE, message, { cause });
}

function normalizeBundlePath(value: string): string {
  if (value.length === 0 || value.includes('\\') || value.includes('\0') || value.startsWith('/')) {
    throw bundleError(`Unsafe bundle file path: ${value}`);
  }
  if (/^[A-Za-z]:/.test(value)) throw bundleError(`Drive-qualified path is not allowed: ${value}`);
  const segments = value.split('/');
  const reservedWindows = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
  if (segments.some((segment) =>
    segment.length === 0 || segment === '.' || segment === '..' || segment.length > 200 ||
    /[. ]$/.test(segment) || reservedWindows.test(segment)
  )) {
    throw bundleError(`Path traversal or non-portable path segment in bundle: ${value}`);
  }
  return segments.join('/');
}

function decodeBase64(value: string): Buffer {
  if (!BASE64.test(value)) throw bundleError('Bundle contains invalid base64 data');
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) throw bundleError('Bundle contains non-canonical base64 data');
  return decoded;
}

export interface MaterializedBundle {
  readonly directory: string;
  readonly cleanup: () => Promise<void>;
}

export async function createPackageBundle(
  sourceDirectory: string,
  signature?: { readonly signature: string; readonly keyId?: string },
): Promise<PackageBundle> {
  const root = resolve(sourceDirectory);
  const manifest = parsePluginManifest(
    JSON.parse(await readFile(join(root, 'plugin.json'), 'utf8')),
    'plugin.json',
  );
  const files: PackageBundleFile[] = [];
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      if (entry.isSymbolicLink()) throw bundleError(`Bundle source cannot contain symlinks: ${entry.name}`);
      const full = join(directory, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile()) {
        const relative = full.slice(root.length + 1).replace(/\\/g, '/');
        files.push({ path: normalizeBundlePath(relative), contentBase64: (await readFile(full)).toString('base64') });
      }
    }
  };
  await visit(root);
  return {
    format: 'hypersoyo-bundle-v1',
    name: manifest.name,
    version: manifest.version,
    files,
    ...(signature !== undefined ? {
      signature: signature.signature,
      ...(signature.keyId !== undefined ? { keyId: signature.keyId } : {}),
    } : {}),
  };
}

export async function materializePackageBundle(
  bundle: PackageBundle,
  incomingRoot: string,
  options: PackageBundleInstallOptions = {},
): Promise<MaterializedBundle> {
  const maxBytes = options.maxBundleBytes ?? 8 * 1024 * 1024;
  const maxFiles = 2000;
  if (typeof bundle !== 'object' || bundle === null || bundle.format !== 'hypersoyo-bundle-v1' ||
      !Array.isArray(bundle.files) || bundle.files.length > maxFiles) {
    throw bundleError(`Bundle format is invalid or exceeds ${maxFiles} files`);
  }
  const limit = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : 8 * 1024 * 1024;
  const baseLimit = Math.floor(limit / 3) * 4 + maxFiles * 4;
  if (bundle.files.reduce((sum, file) => sum + (typeof file?.contentBase64 === 'string' ? file.contentBase64.length : limit + 1), 0) > baseLimit) {
    throw bundleError(`Bundle exceeds decoded byte limit of ${limit} bytes`);
  }

  const seen = new Set<string>();
  const decodedFiles: Array<{ path: string; data: Buffer }> = [];
  let total = 0;
  for (const file of bundle.files) {
    if (typeof file !== 'object' || file === null || typeof file.path !== 'string' || typeof file.contentBase64 !== 'string') {
      throw bundleError('Bundle file entry is malformed');
    }
    const path = normalizeBundlePath(file.path);
    const canonicalKey = path.toLowerCase();
    if (seen.has(canonicalKey)) throw bundleError(`Duplicate bundle path: ${path}`);
    seen.add(canonicalKey);
    const data = decodeBase64(file.contentBase64);
    total += data.length;
    if (total > limit) throw bundleError(`Bundle exceeds decoded byte limit of ${limit} bytes`);
    decodedFiles.push({ path, data });
  }

  const manifestData = decodedFiles.find((file) => file.path === 'plugin.json');
  if (manifestData === undefined) throw bundleError('Bundle is missing plugin.json');
  let manifest: ReturnType<typeof parsePluginManifest>;
  try {
    manifest = parsePluginManifest(JSON.parse(manifestData.data.toString('utf8')), 'plugin.json');
  } catch (error) {
    if (error instanceof HyperSOYOError) throw error;
    throw bundleError('Bundle plugin.json is not valid JSON', error);
  }
  if (manifest.name !== bundle.name || manifest.version !== bundle.version) {
    throw bundleError('Bundle name/version does not match plugin.json');
  }

  const directory = join(resolve(incomingRoot), `bundle-${randomUUID()}`);
  await mkdir(directory, { recursive: true });
  try {
    for (const file of decodedFiles) {
      const target = join(directory, ...file.path.split('/'));
      if (!target.startsWith(`${directory}/`) && !target.startsWith(`${directory}\\`)) {
        throw bundleError(`Bundle path escaped materialization root: ${file.path}`);
      }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, file.data, { flag: 'wx', mode: 0o600 });
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return {
    directory,
    cleanup: async () => rm(directory, { recursive: true, force: true }),
  };
}
