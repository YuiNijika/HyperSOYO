#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const coreDist = join(root, 'packages', 'core', 'dist', 'index.js');
const fastifyDist = join(root, 'packages', 'adapters', 'fastify', 'dist', 'index.js');
for (const artifact of [coreDist, fastifyDist]) {
  if (!existsSync(artifact)) {
    console.error(`缺少构建产物 ${artifact}，请先执行 pnpm build`);
    process.exit(1);
  }
}
const { createCoreKernel } = await import(pathToFileURL(coreDist).href);
const { FastifyAdapter } = await import(pathToFileURL(fastifyDist).href);

const quick = process.argv.includes('--quick');
const scale = quick ? 0.25 : 1;
const silentLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child() { return this; },
};

const isolatedSource = `
export default class BenchPlugin {
  async register(context) {
    await context.routes.register([
      { method: 'GET', url: '/ping', handler: () => ({ ok: true }) },
      { method: 'GET', url: '/crash', handler: () => { setTimeout(() => process.exit(23), 10); return { exiting: true }; } },
      { method: 'GET', url: '/hang', handler: () => new Promise(() => {}) },
    ]);
  }
}
`;

async function createIsolatedDirectory(name) {
  const rootDirectory = await mkdtemp(join(tmpdir(), 'hypersoyo-bench-'));
  const directory = join(rootDirectory, 'plugin');
  await mkdir(directory);
  await writeFile(join(directory, 'plugin.json'), JSON.stringify({
    name,
    displayName: name,
    description: 'benchmark isolated plugin',
    version: '1.0.0',
    apiVersion: '1',
    main: 'index.mjs',
    type: 'business',
    enabled: true,
    dependencies: {},
    children: [],
    permissions: ['route.register'],
  }));
  await writeFile(join(directory, 'index.mjs'), isolatedSource);
  return { rootDirectory, directory };
}

function quantile(sorted, ratio) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return sorted[index];
}

async function measure(name, iterations, operation) {
  const warmup = Math.max(10, Math.floor(iterations / 5));
  for (let index = 0; index < warmup; index += 1) await operation(index);
  const samples = [];
  const startedAt = performance.now();
  for (let index = 0; index < iterations; index += 1) {
    const before = performance.now();
    await operation(index);
    samples.push(performance.now() - before);
  }
  const elapsedMs = performance.now() - startedAt;
  samples.sort((left, right) => left - right);
  return {
    scenario: name,
    requests: iterations,
    'ops/sec': Number((iterations / (elapsedMs / 1000)).toFixed(1)),
    'p50 ms': Number(quantile(samples, 0.5).toFixed(3)),
    'p95 ms': Number(quantile(samples, 0.95).toFixed(3)),
    'max ms': Number(quantile(samples, 1).toFixed(3)),
  };
}

async function setupKernel(config = {}) {
  const kernel = createCoreKernel({ logger: silentLogger, ...config });
  const adapter = new FastifyAdapter(kernel);
  return { kernel, adapter };
}

async function injectOk(adapter, url) {
  const response = await adapter.server.inject({ method: 'GET', url });
  if (response.statusCode !== 200) {
    throw new Error(`Benchmark request ${url} failed with ${response.statusCode}`);
  }
}

async function waitFor(check, timeoutMs) {
  const startedAt = performance.now();
  while (performance.now() - startedAt < timeoutMs) {
    if (await check()) return performance.now() - startedAt;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

const results = [];
const chaos = [];
const tempDirectories = [];

try {
  {
    const { kernel, adapter } = await setupKernel();
    try {
      await kernel.register([{
        metadata: {
          name: 'bench-plain',
          displayName: 'Bench Plain',
          description: 'benchmark route',
          version: '1.0.0',
          apiVersion: '1',
          main: 'index.js',
          type: 'business',
          enabled: true,
          dependencies: {},
          children: [],
          permissions: ['route.register'],
        },
        instance: {
          async register(context) {
            await context.routes.register([{ method: 'GET', url: '/ping', handler: () => ({ ok: true }) }]);
          },
        },
      }]);
      results.push(await measure('plain route', Math.round(3000 * scale), async () => {
        await injectOk(adapter, '/api/ping');
      }));
    } finally {
      await adapter.close().catch(() => undefined);
    }
  }

  for (const kind of ['worker', 'process']) {
    const fixture = await createIsolatedDirectory(`bench-${kind}`);
    tempDirectories.push(fixture.rootDirectory);
    const { kernel, adapter } = await setupKernel();
    try {
      await kernel.loadIsolated(fixture.directory, { kind, rpcTimeoutMs: 5000 });
      const iterations = Math.round((kind === 'worker' ? 800 : 400) * scale);
      results.push(await measure(`${kind} RPC route`, iterations, async () => {
        await injectOk(adapter, '/api/ping');
      }));
    } finally {
      await adapter.close().catch(() => undefined);
    }
  }

  {
    const fixture = await createIsolatedDirectory('bench-chaos');
    tempDirectories.push(fixture.rootDirectory);
    const { kernel, adapter } = await setupKernel();
    try {
      await kernel.loadIsolated(fixture.directory, { kind: 'worker', rpcTimeoutMs: 3000 });
      await injectOk(adapter, '/api/ping');
      const crashRequest = adapter.server.inject({ method: 'GET', url: '/api/crash' }).catch(() => undefined);
      const detectionMs = await waitFor(() => kernel.plugins.get('bench-chaos').state === 'failed', 5000);
      void crashRequest;
      const recoverStartedAt = performance.now();
      await kernel.plugins.enable('bench-chaos');
      await injectOk(adapter, '/api/ping');
      const recoveryMs = performance.now() - recoverStartedAt;
      chaos.push({ scenario: 'worker crash detection', 'duration ms': Number(detectionMs.toFixed(1)), detail: 'state -> failed' });
      chaos.push({ scenario: 'worker crash recovery', 'duration ms': Number(recoveryMs.toFixed(1)), detail: 'enable + first 200' });
    } finally {
      await adapter.close().catch(() => undefined);
    }
  }

  {
    const fixture = await createIsolatedDirectory('bench-timeout');
    tempDirectories.push(fixture.rootDirectory);
    const { kernel, adapter } = await setupKernel();
    try {
      await kernel.loadIsolated(fixture.directory, { kind: 'worker', rpcTimeoutMs: 200 });
      const startedAt = performance.now();
      const response = await adapter.server.inject({ method: 'GET', url: '/api/hang' });
      const responseMs = performance.now() - startedAt;
      const failedMs = await waitFor(() => kernel.plugins.get('bench-timeout').state === 'failed', 5000);
      chaos.push({
        scenario: 'worker RPC hang',
        'duration ms': Number(Math.max(responseMs, failedMs).toFixed(1)),
        detail: `response=${response.statusCode}, state -> failed`,
      });
    } finally {
      await adapter.close().catch(() => undefined);
    }
  }
} finally {
  await Promise.all(tempDirectories.map((directory) => rm(directory, { recursive: true, force: true })));
}

console.log(`HyperSOYO benchmark (node ${process.version}, ${process.platform}/${process.arch}, ${quick ? 'quick' : 'full'})`);
console.table(results);
console.log('Chaos scenarios');
console.table(chaos);
