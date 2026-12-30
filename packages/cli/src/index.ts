import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  cp,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  FilePluginLoader,
  computePackageHash,
  parsePluginManifest,
  generatePackageKeyPair,
  signPackage,
  verifyPackageSignature,
  createPackageBundle,
} from '@hypersoyo/core';

const BOOLEAN_FLAGS = new Set(['help', 'version', 'json']);
const VALUE_FLAGS = new Set([
  'server', 'token', 'directory', 'output', 'sha256',
  'private-key', 'public-key', 'key-id',
]);
const PLUGIN_NAME = /^[a-z][a-z0-9-]*$/;

interface ParsedArgs {
  readonly positional: string[];
  readonly flags: Readonly<Record<string, string | boolean>>;
}

export interface CliContext {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly spawn?: (
    command: string,
    args: readonly string[],
    options: { readonly cwd: string },
  ) => Promise<number>;
}

class CliError extends Error {
  public constructor(message: string, public readonly exitCode = 1) {
    super(message);
    this.name = 'CliError';
  }
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const name = token.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) throw new CliError(`Unknown option: ${token}`, 2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new CliError(`Option ${token} requires a value`, 2);
    }
    flags[name] = value;
    index += 1;
  }
  return { positional, flags };
}

function flagString(flags: ParsedArgs['flags'], name: string): string | undefined {
  const value = flags[name];
  return typeof value === 'string' ? value : undefined;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: { readonly cwd: string },
): Promise<number> {
  return new Promise((resolveSpawn, reject) => {
    const child = nodeSpawn(command, [...args], {
      cwd: options.cwd,
      stdio: 'inherit',
      shell: false,
    });
    child.once('error', reject);
    child.once('close', (code) => resolveSpawn(code ?? 1));
  });
}

export async function runCli(
  argv: readonly string[],
  context: CliContext = {},
): Promise<number> {
  const stdout = context.stdout ?? ((text: string) => process.stdout.write(`${text}\n`));
  const stderr = context.stderr ?? ((text: string) => process.stderr.write(`${text}\n`));
  try {
    const parsed = parseArgs(argv);
    const result = await execute(parsed, context);
    if (result !== undefined) stdout(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr(`hypersoyo: ${message}`);
    return error instanceof CliError ? error.exitCode : 1;
  }
}

async function execute(
  parsed: ParsedArgs,
  context: CliContext,
): Promise<unknown | undefined> {
  const { positional, flags } = parsed;
  const cwd = resolve(context.cwd ?? process.cwd());
  const env = context.env ?? process.env;
  if (flags['help'] || positional.length === 0) return helpText();
  const [command, subcommand, argument] = positional;

  if (command === 'info') {
    return {
      framework: 'HyperSOYO',
      version: '0.1.0',
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cwd,
    };
  }
  if (command === 'dev' || command === 'start') {
    const runner = context.spawn ?? defaultSpawn;
    const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
    const code = await runner(pnpm, [command], { cwd });
    if (code !== 0) throw new CliError(`${command} exited with code ${code}`);
    return undefined;
  }
  if (command === 'create') return createProject(subcommand, flags, cwd);
  if (command !== 'plugin') throw new CliError(`Unknown command: ${String(command)}`, 2);

  switch (subcommand) {
    case 'create':
      return createPlugin(argument, flags, cwd);
    case 'inspect':
      return flagString(flags, 'server') !== undefined || env['HYPERSOYO_SERVER'] !== undefined
        ? remoteRequest('GET', `/plugins/${encodeURIComponent(requiredName(argument))}`, undefined, flags, env, context)
        : inspectLocal(argument, flags, cwd);
    case 'pack':
      return packPlugin(argument, flags, cwd);
    case 'verify':
      return verifyPlugin(argument, flags);
    case 'keygen':
      return generateKeys(flags, cwd);
    case 'sign':
      return signPackageDirectory(argument, flags);
    case 'bundle':
      return bundlePlugin(argument, flags, cwd);
    case 'push':
      return pushBundle(argument, flags, env, context);
    case 'list':
      return remoteRequest('GET', '/plugins', undefined, flags, env, context);
    case 'install':
      return remoteRequest('POST', '/plugins/install', {
        sourceDirectory: requiredPath(argument, 'install requires a source directory'),
        ...(flagString(flags, 'sha256') !== undefined ? { expectedSha256: flagString(flags, 'sha256') } : {}),
      }, flags, env, context);
    case 'enable':
    case 'disable':
    case 'reload':
      return remoteRequest('POST', `/plugins/${encodeURIComponent(requiredName(argument))}/${subcommand}`, undefined, flags, env, context);
    case 'update':
      return remoteRequest('POST', `/plugins/${encodeURIComponent(requiredName(argument))}/update`, {
        sourceDirectory: requiredPath(positional[3], 'update requires: plugin update <name> <source-directory>'),
        ...(flagString(flags, 'sha256') !== undefined ? { expectedSha256: flagString(flags, 'sha256') } : {}),
      }, flags, env, context);
    case 'uninstall':
      return remoteRequest('DELETE', `/plugins/${encodeURIComponent(requiredName(argument))}`, undefined, flags, env, context);
    default:
      throw new CliError(`Unknown plugin command: ${String(subcommand)}`, 2);
  }
}

async function createProject(
  rawName: string | undefined,
  flags: ParsedArgs['flags'],
  cwd: string,
): Promise<string> {
  const name = requiredName(rawName);
  if (!PLUGIN_NAME.test(name)) throw new CliError('Project name must be lowercase kebab-case', 2);
  const target = join(resolve(flagString(flags, 'directory') ?? cwd), name);
  if (await pathExists(target)) throw new CliError(`Target already exists: ${target}`);
  await mkdir(join(target, 'src'), { recursive: true });
  const server = `import { createCoreKernel, createDefaultLogger } from '@hypersoyo/core';
import { FastifyAdapter } from '@hypersoyo/fastify';

// Place official plugins in the plugins directory and grant their privileged
// capabilities via capabilityGrants (e.g. manager: ['system.manage']).
const kernel = createCoreKernel({ logger: createDefaultLogger() });
const http = new FastifyAdapter(kernel);
await kernel.load([process.env['HYPERSOYO_PLUGINS_DIR'] ?? './plugins']);
await http.listen({ port: Number(process.env['PORT'] ?? 3000), host: process.env['HOST'] ?? '127.0.0.1' });
`;
  await Promise.all([
    writeFile(join(target, 'package.json'), JSON.stringify({
      name, version: '0.1.0', private: true, type: 'module',
      scripts: { build: 'tsc -p tsconfig.json', dev: 'tsx src/server.ts', start: 'node dist/server.js' },
      dependencies: { '@hypersoyo/core': '*', '@hypersoyo/fastify': '*' },
      devDependencies: { typescript: '^6.0.3', tsx: '^4.23.16' },
    }, null, 2)),
    writeFile(join(target, 'src', 'server.ts'), server),
    writeFile(join(target, '.env.example'), 'PORT=3000\nHOST=127.0.0.1\n# HYPERSOYO_PLUGINS_DIR=./plugins\n'),
    writeFile(join(target, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, outDir: 'dist', rootDir: 'src', skipLibCheck: true },
      include: ['src/**/*.ts'],
    }, null, 2)),
  ]);
  return target;
}

function requiredName(value: string | undefined): string {
  if (value === undefined || value.trim().length === 0) throw new CliError('Plugin name is required', 2);
  return value;
}

function requiredPath(value: string | undefined, message: string): string {
  if (value === undefined || value.trim().length === 0) throw new CliError(message, 2);
  return value;
}

async function createPlugin(
  rawName: string | undefined,
  flags: ParsedArgs['flags'],
  cwd: string,
): Promise<string> {
  const name = requiredName(rawName);
  if (!PLUGIN_NAME.test(name)) {
    throw new CliError('Plugin name must be lowercase kebab-case, e.g. user-profile', 2);
  }
  const parent = resolve(flagString(flags, 'directory') ?? cwd);
  const target = join(parent, name);
  if (await pathExists(target)) {
    throw new CliError(`Target already exists: ${target}`);
  }
  await mkdir(target, { recursive: true });

  const manifest = {
    $schema: 'https://hypersoyo.dev/schemas/plugin.json',
    name,
    displayName: name.split('-').map((part) => part[0]!.toUpperCase() + part.slice(1)).join(' '),
    description: `${name} HyperSOYO plugin`,
    version: '0.1.0',
    apiVersion: '1',
    main: 'dist/index.js',
    type: 'business',
    enabled: true,
    dependencies: {},
    children: [],
    permissions: ['route.register'],
    routes: { prefix: '/api' },
  };
  const source = `import type { HyperPlugin } from '@hypersoyo/sdk';

const plugin: HyperPlugin = {
  async register(context) {
    context.logger.info('${name} registered');
    await context.routes.register([
      {
        method: 'GET',
        url: '/${name}/hello',
        handler: async () => ({
          code: 200,
          message: 'success',
          data: { plugin: '${name}' },
        }),
      },
    ]);
  },
};

export default plugin;
`;

  const sdkSource = fileURLToPath(new URL('../../sdk/dist/index.d.ts', import.meta.url));
  const contractsSource = fileURLToPath(new URL('../../contracts/dist/index.d.ts', import.meta.url));
  const tsconfig: Record<string, unknown> = {
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      noEmit: false,
      outDir: 'dist',
      rootDir: 'src',
      types: [],
      skipLibCheck: true,
      ...(existsSync(sdkSource) && existsSync(contractsSource)
        ? { paths: { '@hypersoyo/sdk': [sdkSource], '@hypersoyo/contracts': [contractsSource] } }
        : {}),
    },
    include: ['src/**/*.ts'],
  };
  const packageJson = {
    name: `@hypersoyo-plugin/${name}`,
    version: '0.1.0',
    private: true,
    type: 'module',
    scripts: { build: 'tsup src/index.ts --format esm --clean --out-dir dist' },
    dependencies: {},
    devDependencies: { '@hypersoyo/sdk': '*', tsup: '^9.0.0', typescript: '^6.0.3' },
  };
  await mkdir(join(target, 'src'), { recursive: true });
  await Promise.all([
    writeFile(join(target, 'plugin.json'), JSON.stringify(manifest, null, 2)),
    writeFile(join(target, 'src', 'index.ts'), source),
    writeFile(join(target, 'package.json'), JSON.stringify(packageJson, null, 2)),
    writeFile(join(target, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2)),
  ]);
  return target;
}

async function inspectLocal(
  name: string | undefined,
  flags: ParsedArgs['flags'],
  cwd: string,
): Promise<unknown[]> {
  const directory = resolve(flagString(flags, 'directory') ?? join(cwd, 'plugins'));
  const discovered = await new FilePluginLoader().discover(directory);
  const filtered = name === undefined ? discovered : discovered.filter((item) => item.metadata.name === name);
  if (name !== undefined && filtered.length === 0) throw new CliError(`Plugin not found locally: ${name}`);
  return filtered.map((item) => ({
    ...item.metadata,
    directory: item.directory,
    entryPath: item.entryPath,
  }));
}

async function packPlugin(
  rawDirectory: string | undefined,
  flags: ParsedArgs['flags'],
  cwd: string,
): Promise<Record<string, unknown>> {
  const source = resolve(requiredPath(rawDirectory, 'pack requires a plugin directory'));
  const rawManifest = JSON.parse(await readFile(join(source, 'plugin.json'), 'utf8')) as unknown;
  const metadata = parsePluginManifest(rawManifest, 'plugin.json');
  const mainPath = resolve(source, metadata.main);
  if (!(await pathExists(mainPath))) {
    throw new CliError(`Build output is missing: ${mainPath}. Run the package build first.`);
  }
  const output = resolve(flagString(flags, 'output') ?? join(cwd, 'dist-packages'));
  const finalName = `${metadata.name}-${metadata.version}`;
  const target = join(output, finalName);
  if (await pathExists(target)) throw new CliError(`Artifact directory already exists: ${target}`);
  await mkdir(output, { recursive: true });
  const staging = join(output, `.pack-${randomUUID()}`);
  try {
    await cp(source, staging, {
      recursive: true,
      force: false,
      errorOnExist: true,
      filter: (path) => {
        const relativeParts = path.slice(source.length).split(/[\\/]/).filter(Boolean);
        return !['node_modules', '.git', 'src', 'tests', 'coverage'].includes(relativeParts[0] ?? '');
      },
    });
    const sha256 = await computePackageHash(staging);
    await rename(staging, target);
    const artifactFile = join(output, `${finalName}.json`);
    await writeFile(artifactFile, JSON.stringify({
      name: metadata.name,
      version: metadata.version,
      sha256,
      directory: finalName,
    }, null, 2));
    return { directory: target, manifest: artifactFile, sha256 };
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function bundlePlugin(
  rawDirectory: string | undefined,
  flags: ParsedArgs['flags'],
  cwd: string,
): Promise<Record<string, string>> {
  const source = resolve(requiredPath(rawDirectory, 'bundle requires a package directory'));
  const signaturePath = `${source}.sig.json`;
  let signature: { signature: string; keyId?: string } | undefined;
  if (await pathExists(signaturePath)) {
    const raw = JSON.parse(await readFile(signaturePath, 'utf8')) as { signature: string; keyId?: string };
    signature = {
      signature: raw.signature,
      ...(raw.keyId !== undefined ? { keyId: raw.keyId } : {}),
    };
  }
  const bundle = await createPackageBundle(source, signature);
  const output = resolve(flagString(flags, 'output') ?? join(cwd, `${basename(source)}.bundle.json`));
  await writeFile(output, JSON.stringify(bundle));
  return { bundle: output };
}

async function pushBundle(
  rawFile: string | undefined,
  flags: ParsedArgs['flags'],
  env: Readonly<Record<string, string | undefined>>,
  context: CliContext,
): Promise<unknown> {
  const file = resolve(requiredPath(rawFile, 'push requires a .bundle.json file'));
  const bundle: unknown = JSON.parse(await readFile(file, 'utf8'));
  return remoteRequest('POST', '/packages/upload', { bundle }, flags, env, context);
}

async function generateKeys(
  flags: ParsedArgs['flags'],
  cwd: string,
): Promise<Record<string, string>> {
  const directory = resolve(flagString(flags, 'directory') ?? cwd);
  const privatePath = join(directory, 'package-signing.private.pem');
  const publicPath = join(directory, 'package-signing.public.pem');
  if (await pathExists(privatePath) || await pathExists(publicPath)) {
    throw new CliError('Key files already exist; refusing to overwrite');
  }
  await mkdir(directory, { recursive: true });
  const pair = generatePackageKeyPair();
  await writeFile(privatePath, pair.privateKey, { encoding: 'utf8', mode: 0o600 });
  await writeFile(publicPath, pair.publicKey, { encoding: 'utf8' });
  return { privateKey: privatePath, publicKey: publicPath };
}

async function signPackageDirectory(
  rawDirectory: string | undefined,
  flags: ParsedArgs['flags'],
): Promise<Record<string, unknown>> {
  const target = resolve(requiredPath(rawDirectory, 'sign requires a plugin directory'));
  const privateKeyPath = flagString(flags, 'private-key');
  if (privateKeyPath === undefined) throw new CliError('sign requires --private-key <path>', 2);
  const metadata = parsePluginManifest(
    JSON.parse(await readFile(join(target, 'plugin.json'), 'utf8')),
    'plugin.json',
  );
  const sha256 = await computePackageHash(target);
  const signature = signPackage(
    metadata,
    sha256,
    await readFile(resolve(privateKeyPath), 'utf8'),
    flagString(flags, 'key-id') ?? 'default',
  );
  const signatureFile = `${target}.sig.json`;
  await writeFile(signatureFile, JSON.stringify(signature, null, 2));
  return { signatureFile, sha256, keyId: signature.keyId };
}

async function verifyPlugin(
  rawDirectory: string | undefined,
  flags: ParsedArgs['flags'],
): Promise<Record<string, unknown>> {
  const target = resolve(requiredPath(rawDirectory, 'verify requires an artifact directory'));
  const sha256 = await computePackageHash(target);
  let expected = flagString(flags, 'sha256');
  const companion = join(dirname(target), `${basename(target)}.json`);
  if (expected === undefined && await pathExists(companion)) {
    const metadata = JSON.parse(await readFile(companion, 'utf8')) as { sha256?: unknown };
    if (typeof metadata.sha256 === 'string') expected = metadata.sha256;
  }
  const signaturePath = `${target}.sig.json`;
  const hasSignature = await pathExists(signaturePath);
  if (expected === undefined && !hasSignature) {
    throw new CliError('No expected SHA-256 supplied or companion file found');
  }
  if (expected !== undefined && sha256 !== expected.toLowerCase()) {
    throw new CliError(`SHA-256 mismatch: expected ${expected}, got ${sha256}`);
  }

  let signatureVerified = false;
  if (hasSignature) {
    const publicKeyPath = flagString(flags, 'public-key');
    if (publicKeyPath === undefined) throw new CliError('Signed artifact requires --public-key <path>');
    const signature = JSON.parse(await readFile(signaturePath, 'utf8')) as { signature?: string };
    const manifest = parsePluginManifest(
      JSON.parse(await readFile(join(target, 'plugin.json'), 'utf8')),
      'plugin.json',
    );
    signatureVerified = signature.signature !== undefined && verifyPackageSignature(
      manifest,
      sha256,
      signature.signature,
      await readFile(resolve(publicKeyPath), 'utf8'),
    );
    if (!signatureVerified) throw new CliError('Package Ed25519 signature is invalid');
  }
  return { directory: target, sha256, verified: true, signatureVerified };
}

async function remoteRequest(
  method: string,
  path: string,
  body: unknown,
  flags: ParsedArgs['flags'],
  env: Readonly<Record<string, string | undefined>>,
  context: CliContext,
): Promise<unknown> {
  const base = (flagString(flags, 'server') ?? env['HYPERSOYO_SERVER'] ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
  const token = flagString(flags, 'token') ?? env['SYSTEM_MANAGER_TOKEN'];
  if (token === undefined || token.length < 16) {
    throw new CliError('SYSTEM_MANAGER_TOKEN or --token with at least 16 characters is required');
  }
  const fetchImpl = context.fetch ?? fetch;
  const response = await fetchImpl(`${base}/system${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const payload: unknown = await response.json().catch(() => ({ message: 'Non-JSON response' }));
  if (!response.ok) {
    throw new CliError(`Remote request failed (${response.status}): ${JSON.stringify(payload)}`);
  }
  return payload;
}

function helpText(): string {
  return [
    'HyperSOYO CLI',
    '  hypersoyo info',
    '  hypersoyo create <project-name> [--directory <parent>]  (minimal runtime; add official plugins and capabilityGrants)',
    '  hypersoyo dev | start',
    '  hypersoyo plugin create <name> [--directory <parent>]',
    '  hypersoyo plugin inspect [name] [--directory <root>]',
    '  hypersoyo plugin pack <directory> [--output <dir>]',
    '  hypersoyo plugin verify <artifact-directory> [--sha256 <hash>] [--public-key <pem>]',
    '  hypersoyo plugin keygen [--directory <dir>] | sign <dir> --private-key <pem> [--key-id <id>]',
    '  hypersoyo plugin bundle <dir> [--output <file.json>] | push <file.json>',
    '  hypersoyo plugin list | install <dir> | enable|disable|reload <name> | update <name> <dir> | uninstall <name>',
    'Remote options: --server <url> --token <token> (or HYPERSOYO_SERVER and SYSTEM_MANAGER_TOKEN)',
  ].join('\n');
}
