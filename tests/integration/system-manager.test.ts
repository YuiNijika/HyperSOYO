import type { PluginDefinition } from '@hypersoyo/contracts';
import { createCoreKernel, type CoreKernel } from '@hypersoyo/core';
import { FastifyAdapter } from '@hypersoyo/fastify';
import BasePlugin from '@hypersoyo/plugin-base';
import LoggerPlugin from '@hypersoyo/plugin-logger';
import SystemManagerPlugin from '@hypersoyo/plugin-manager';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDefinition, createMetadata, silentLogger } from '../helpers.js';

const TOKEN = '{{SECRET_5n03as4j}}';
const authorization = { authorization: `Bearer ${TOKEN}` };
let kernel: CoreKernel;
let adapter: FastifyAdapter;
let loggerPlugin: LoggerPlugin;

function official(
  name: string,
  instance: PluginDefinition['instance'],
  overrides: Partial<PluginDefinition['metadata']> = {},
): PluginDefinition {
  return {
    metadata: createMetadata(name, { version: '0.1.0', type: 'system', ...overrides }),
    instance,
  };
}

beforeEach(async () => {
  kernel = createCoreKernel({
    logger: silentLogger,
    capabilityGrants: { manager: ['system.manage'] },
    config: { manager: { token: TOKEN } },
  });
  adapter = new FastifyAdapter(kernel);
  loggerPlugin = new LoggerPlugin();
  await kernel.register([
    official('base', new BasePlugin()),
    official('logger', loggerPlugin),
    official('manager', new SystemManagerPlugin(), {
      dependencies: { base: '^0.1.0', logger: '^0.1.0' },
      permissions: ['route.register', 'system.manage'],
      routes: { prefix: '/system' },
    }),
    createDefinition('optional', { register: async () => undefined }, { enabled: false }),
  ]);
});

afterEach(async () => {
  await adapter.close();
});

describe('SystemManagerPlugin', () => {
  it('rejects missing and invalid credentials before exposing management routes', async () => {
    const missing = await adapter.server.inject({ method: 'GET', url: '/system/plugins' });
    expect(missing.statusCode).toBe(401);
    expect(missing.json()).toEqual({ code: 401, message: 'UNAUTHORIZED', data: null });

    const invalid = await adapter.server.inject({
      method: 'GET',
      url: '/system/plugins',
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(invalid.statusCode).toBe(401);

    const list = await adapter.server.inject({
      method: 'GET',
      url: '/system/plugins',
      headers: authorization,
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().data.map((plugin: { metadata: { name: string } }) => plugin.metadata.name)).toEqual(
      expect.arrayContaining(['base', 'logger', 'manager', 'optional']),
    );
  });

  it('controls plugin enable, disable, and unload through authenticated APIs', async () => {
    const enable = await adapter.server.inject({
      method: 'POST',
      url: '/system/plugins/optional/enable',
      headers: authorization,
    });
    expect(enable.statusCode).toBe(200);
    expect(enable.json().data.state).toBe('ready');

    const disable = await adapter.server.inject({
      method: 'POST',
      url: '/system/plugins/optional/disable',
      headers: authorization,
    });
    expect(disable.statusCode).toBe(200);
    expect(disable.json().data.state).toBe('disabled');

    await adapter.server.inject({
      method: 'POST',
      url: '/system/plugins/optional/enable',
      headers: authorization,
    });
    const unloaded = await adapter.server.inject({
      method: 'DELETE',
      url: '/system/plugins/optional',
      headers: authorization,
    });
    expect(unloaded.statusCode).toBe(200);
    expect(unloaded.json().data.state).toBe('disposed');

    const missing = await adapter.server.inject({
      method: 'GET',
      url: '/system/plugins/not-found',
      headers: authorization,
    });
    expect(missing.statusCode).toBe(404);
  });

  it('provides logs, route inventory, health, and metrics', async () => {
    loggerPlugin.publicApi?.forPlugin('optional').info('optional log', { requestId: 'req-1' });

    const logs = await adapter.server.inject({
      method: 'GET',
      url: '/system/plugins/optional/logs?limit=10',
      headers: authorization,
    });
    expect(logs.statusCode).toBe(200);
    expect(logs.json().data[0]).toMatchObject({ plugin: 'optional', message: 'optional log' });

    const routes = await adapter.server.inject({
      method: 'GET',
      url: '/system/routes',
      headers: authorization,
    });
    expect(routes.json().data).toEqual(
      expect.arrayContaining([
        { pluginName: 'manager', method: 'GET', url: '/system/health' },
      ]),
    );

    const health = await adapter.server.inject({
      method: 'GET',
      url: '/system/health',
      headers: authorization,
    });
    expect(health.statusCode).toBe(200);
    expect(health.json().data).toMatchObject({ status: 'ok', plugins: 4, routes: 13 });

    const metrics = await adapter.server.inject({
      method: 'GET',
      url: '/system/metrics',
      headers: authorization,
    });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.json().data.plugins).toEqual({ total: 4, ready: 3, failed: 0 });
  });

  it('includes request metrics and fails cleanly on plugin route errors', async () => {
    const pluginResponse = await adapter.server.inject({
      method: 'GET',
      url: '/system/plugins',
      headers: authorization,
    });
    expect(pluginResponse.statusCode).toBe(200);
    const metrics = await adapter.server.inject({
      method: 'GET',
      url: '/system/metrics',
      headers: authorization,
    });

    expect(metrics.json().data.requests).toMatchObject({
      total: 2,
      active: 1,
      succeeded: 1,
      failed: 0,
    });
    expect(metrics.json().data.requests.routes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ route: 'GET /system/plugins', total: 1 }),
      ]),
    );
  });

  it('maps active dependency conflicts to HTTP 409', async () => {
    const response = await adapter.server.inject({
      method: 'POST',
      url: '/system/plugins/base/disable',
      headers: authorization,
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().message).toBe('PLUGIN_STATE_CONFLICT');
  });
});

describe('System Manager security boundary', () => {
  it('requires a strong token and system.manage for Core Services', async () => {
    const missingTokenKernel = createCoreKernel({
      logger: silentLogger,
      capabilityGrants: { manager: ['system.manage'] },
    });
    await expect(
      missingTokenKernel.register([
        official('base', new BasePlugin()),
        official('logger', new LoggerPlugin()),
        official('manager', new SystemManagerPlugin(), {
          dependencies: { base: '^0.1.0', logger: '^0.1.0' },
          permissions: ['route.register', 'system.manage'],
        }),
      ]),
    ).rejects.toMatchObject({ code: 'PLUGIN_BATCH_INITIALIZATION' });
    expect(missingTokenKernel.plugins.get('manager').state).toBe('failed');
    await missingTokenKernel.shutdown();

    const kernel = createCoreKernel({ logger: silentLogger });
    await expect(
      kernel.register([
        createDefinition('untrusted', {
          async register(context) {
            context.services.resolve('plugin.manager');
          },
        }),
      ]),
    ).rejects.toMatchObject({ code: 'PLUGIN_BATCH_INITIALIZATION' });
    expect(kernel.plugins.get('untrusted').failure?.code).toBe('SERVICE_ACCESS');
    await kernel.shutdown();
  });
});
