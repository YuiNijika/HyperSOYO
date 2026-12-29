import type {
  HyperPlugin,
  PluginContext,
  PluginDefinition,
  RouteRegistry,
} from '@hypersoyo/contracts';
import { createCoreKernel, type CoreKernel } from '@hypersoyo/core';
import { FastifyAdapter } from '@hypersoyo/fastify';
import BasePlugin, { type BaseService } from '@hypersoyo/plugin-base';
import { Type } from '@sinclair/typebox';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import ExamplePlugin from '../../examples/basic/plugins/example/src/index.js';
import { createDefinition, createMetadata, silentLogger } from '../helpers.js';

let kernel: CoreKernel;
let adapter: FastifyAdapter;

beforeEach(() => {
  kernel = createCoreKernel({ logger: silentLogger });
  adapter = new FastifyAdapter(kernel);
});

afterEach(async () => {
  await adapter.close();
});

function exampleDefinition(): PluginDefinition {
  return {
    metadata: createMetadata('example', {
      permissions: ['route.register'],
      routes: { prefix: '/api' },
    }),
    instance: new ExamplePlugin(),
  };
}

function routedDefinition(name: string, instance: HyperPlugin): PluginDefinition {
  return createDefinition(name, instance, { permissions: ['route.register'] });
}

describe('FastifyAdapter', () => {
  it('serves the real Example Plugin and removes its route while disabled', async () => {
    await kernel.register([exampleDefinition()]);

    const response = await adapter.server.inject({ method: 'GET', url: '/api/hello' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      code: 200,
      message: 'Hello HyperSOYO',
      data: { framework: 'HyperSOYO' },
    });

    await kernel.plugins.disable('example');
    expect((await adapter.server.inject({ method: 'GET', url: '/api/hello' })).statusCode).toBe(404);

    await kernel.plugins.enable('example');
    expect((await adapter.server.inject({ method: 'GET', url: '/api/hello' })).statusCode).toBe(200);
  });

  it('honors trustProxy for request.ip behind a trusted reverse proxy', async () => {
    await adapter.close();
    kernel = createCoreKernel({ logger: silentLogger });
    adapter = new FastifyAdapter(kernel, { trustProxy: true });
    await kernel.register([
      routedDefinition('client-ip', {
        async register(context) {
          await context.routes.register([
            { method: 'GET', url: '/ip', handler: (request) => ({ ip: request.context.ip }) },
          ]);
        },
      }),
    ]);
    const response = await adapter.server.inject({
      method: 'GET',
      url: '/api/ip',
      headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' },
    });
    expect(response.json()).toEqual({ ip: '203.0.113.9' });
  });

  it('validates and converts inputs, then runs middleware in order', async () => {
    const calls: string[] = [];
    await kernel.register([
      routedDefinition('validated', {
        async register(context) {
          await context.routes.register([
            {
              method: 'POST',
              url: '/echo/:id',
              schema: {
                params: Type.Object({ id: Type.String({ pattern: '^[0-9]+$' }) }),
                query: Type.Object({ verbose: Type.Optional(Type.Boolean()) }),
                body: Type.Object({ name: Type.String({ minLength: 1 }) }),
                response: Type.Object({
                  code: Type.Literal(200),
                  data: Type.Object({
                    id: Type.String(),
                    name: Type.String(),
                    verbose: Type.Boolean(),
                  }),
                }),
              },
              preHandler: [
                () => {
                  calls.push('first');
                },
                () => {
                  calls.push('second');
                },
              ],
              handler: (request) => {
                calls.push('handler');
                return {
                  code: 200,
                  data: {
                    id: request.params['id'],
                    name: (request.body as { name: string }).name,
                    verbose: request.query['verbose'] === true,
                  },
                };
              },
            },
          ]);
        },
      }),
    ]);

    const invalid = await adapter.server.inject({
      method: 'POST',
      url: '/api/echo/not-a-number',
      payload: { name: 'soyo' },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().message).toBe('VALIDATION_ERROR');

    const valid = await adapter.server.inject({
      method: 'POST',
      url: '/api/echo/42?verbose=true',
      payload: { name: 'soyo' },
    });
    expect(valid.statusCode).toBe(200);
    expect(valid.json()).toEqual({
      code: 200,
      data: { id: '42', name: 'soyo', verbose: true },
    });
    expect(calls).toEqual(['first', 'second', 'handler']);
  });

  it('isolates plugin route exceptions from other plugins', async () => {
    await kernel.register([
      routedDefinition('broken', {
        async register(context) {
          await context.routes.register([
            {
              method: 'GET',
              url: '/broken',
              handler: () => {
                throw new Error('route exploded');
              },
            },
          ]);
        },
      }),
      routedDefinition('healthy', {
        async register(context) {
          await context.routes.register([
            { method: 'GET', url: '/healthy', handler: () => ({ code: 200, data: 'ok' }) },
          ]);
        },
      }),
    ]);

    const broken = await adapter.server.inject({ method: 'GET', url: '/api/broken' });
    expect(broken.statusCode).toBe(500);
    expect(broken.json()).toEqual({ code: 500, message: 'PLUGIN_ROUTE_ERROR', data: null });
    expect((await adapter.server.inject({ method: 'GET', url: '/api/healthy' })).statusCode).toBe(
      200,
    );
  });

  it('replaces plugin routes without touching other plugins', async () => {
    let registry: RouteRegistry | undefined;
    await kernel.register([
      routedDefinition('replaceable', {
        async register(context: PluginContext) {
          registry = context.routes;
          await registry.register([
            { method: 'GET', url: '/old', handler: () => ({ code: 200, data: 'old' }) },
          ]);
        },
      }),
    ]);

    await registry!.replace([
      { method: 'GET', url: '/new', handler: () => ({ code: 200, data: 'new' }) },
    ]);
    expect((await adapter.server.inject({ method: 'GET', url: '/api/old' })).statusCode).toBe(404);
    expect((await adapter.server.inject({ method: 'GET', url: '/api/new' })).json().data).toBe('new');
  });

  it('cleans routes when plugin initialization fails', async () => {
    await expect(
      kernel.register([
        routedDefinition('failed', {
          async register(context) {
            await context.routes.register([
              { method: 'GET', url: '/failed', handler: () => ({ code: 200 }) },
            ]);
          },
          async bootstrap() {
            throw new Error('failed after route registration');
          },
        }),
      ]),
    ).rejects.toMatchObject({ code: 'PLUGIN_BATCH_INITIALIZATION' });

    expect((await adapter.server.inject({ method: 'GET', url: '/api/failed' })).statusCode).toBe(404);
    expect(kernel.routes.list()).toEqual([]);
  });

  it('rejects invalid plugin responses', async () => {
    await kernel.register([
      routedDefinition('invalid-response', {
        async register(context) {
          await context.routes.register([
            {
              method: 'GET',
              url: '/invalid-response',
              schema: { response: Type.Object({ ok: Type.Boolean() }) },
              handler: () => ({ ok: 'not-a-boolean' }),
            },
          ]);
        },
      }),
    ]);

    const response = await adapter.server.inject({ method: 'GET', url: '/api/invalid-response' });
    expect(response.statusCode).toBe(500);
    expect(response.json().message).toBe('RESPONSE_VALIDATION_ERROR');
  });

  it('serializes unified responses with real status codes, headers, and custom methods', async () => {
    await kernel.register([
      {
        metadata: createMetadata('base', { version: '0.1.0', type: 'system' }),
        instance: new BasePlugin(),
      },
      createDefinition('responses', {
        async register(context) {
          const base = context.services.resolve<BaseService>('base.service');
          const responses = base.extend('cached', function (value: string) {
            return this.success({ value, cached: true });
          });
          await context.routes.register([
            {
              method: 'POST',
              url: '/resources',
              schema: {
                response: Type.Object({
                  code: Type.Literal(201),
                  message: Type.Literal('created'),
                  data: Type.Object({ id: Type.Number() }),
                }),
              },
              handler: () => responses.created({ id: 1 }, { location: '/api/resources/1' }),
            },
            { method: 'GET', url: '/accepted', handler: () => responses.accepted({ queued: true }) },
            { method: 'DELETE', url: '/resources/1', handler: () => responses.noContent() },
            { method: 'GET', url: '/cached', handler: () => responses.cached('soyo') },
            { method: 'GET', url: '/teapot', handler: () => responses.error('teapot', 418) },
          ]);
        },
      }, {
        dependencies: { base: '^0.1.0' },
        permissions: ['route.register'],
      }),
    ]);

    const created = await adapter.server.inject({ method: 'POST', url: '/api/resources' });
    expect(created.statusCode).toBe(201);
    expect(created.headers.location).toBe('/api/resources/1');
    expect(created.json()).toEqual({ code: 201, message: 'created', data: { id: 1 } });

    const accepted = await adapter.server.inject({ method: 'GET', url: '/api/accepted' });
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json().data).toEqual({ queued: true });

    const noContent = await adapter.server.inject({ method: 'DELETE', url: '/api/resources/1' });
    expect(noContent.statusCode).toBe(204);
    expect(noContent.body).toBe('');

    const custom = await adapter.server.inject({ method: 'GET', url: '/api/cached' });
    expect(custom.statusCode).toBe(200);
    expect(custom.json().data).toEqual({ value: 'soyo', cached: true });

    const error = await adapter.server.inject({ method: 'GET', url: '/api/teapot' });
    expect(error.statusCode).toBe(418);
    expect(error.json()).toEqual({ code: 418, message: 'teapot', data: null });
  });

  it('enforces the route.register permission', async () => {
    await expect(
      kernel.register([
        createDefinition('unauthorized', {
          async register(context) {
            await context.routes.register([
              { method: 'GET', url: '/unauthorized', handler: () => ({ code: 200 }) },
            ]);
          },
        }),
      ]),
    ).rejects.toMatchObject({ code: 'PLUGIN_BATCH_INITIALIZATION' });

    expect(kernel.plugins.get('unauthorized').failure?.code).toBe('PERMISSION_DENIED');
    expect((await adapter.server.inject({ method: 'GET', url: '/api/unauthorized' })).statusCode).toBe(
      404,
    );
  });

});
