import type {
  HyperPlugin,
  Logger,
  LogContext,
  RouteMiddleware,
} from '@hypersoyo/contracts';
import { createRouteResponse, ServiceScope } from '@hypersoyo/contracts';
import { createCoreKernel, type CoreKernel } from '@hypersoyo/core';
import { FastifyAdapter } from '@hypersoyo/fastify';
import { Type } from '@sinclair/typebox';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefinition, silentLogger } from '../helpers.js';

let kernel: CoreKernel | undefined;
let adapter: FastifyAdapter | undefined;

afterEach(async () => {
  await adapter?.close();
  adapter = undefined;
  kernel = undefined;
});

function plugin(register: HyperPlugin['register']): HyperPlugin {
  return { register };
}

async function registerPlugin(
  instance: HyperPlugin,
  middleware: readonly RouteMiddleware[] = [],
): Promise<CoreKernel> {
  kernel = createCoreKernel({ logger: silentLogger });
  adapter = new FastifyAdapter(kernel, { middleware });
  await kernel.register([
    createDefinition('request-plugin', instance, {
      permissions: ['route.register'],
    }),
  ]);
  return kernel;
}

describe('Request Context and middleware pipeline', () => {
  it('runs global, plugin, route middleware and legacy preHandler in order', async () => {
    const calls: string[] = [];
    const wrap = (name: string) => async (_request: unknown, next: () => Promise<unknown>) => {
      calls.push(`${name}:before`);
      const result = await next();
      calls.push(`${name}:after`);
      return result;
    };
    const globalMiddleware = wrap('global');

    await registerPlugin(plugin(async (context) => {
      await context.routes.use([
        async (request, next) => {
          calls.push('plugin:before');
          request.context.set('plugin-state', 'ready');
          const result = await next();
          calls.push('plugin:after');
          return result;
        },
      ]);
      await context.routes.register([{
        method: 'GET',
        url: '/order',
        middleware: [
          async (request, next) => {
            calls.push('route:before');
            const result = await next();
            calls.push('route:after');
            return result;
          },
        ],
        preHandler: [(request) => {
          calls.push('legacy');
          request.context.set('legacy-state', 'present');
        }],
        handler: (request) => {
          calls.push('handler');
          return {
            state: request.context.require('plugin-state'),
            legacy: request.context.require('legacy-state'),
            id: request.context.id,
            path: request.context.path,
            signalAborted: request.context.signal.aborted,
          };
        },
      }]);
    }), [globalMiddleware]);

    const callsBeforeRequest = calls.length;
    const response = await adapter!.server.inject({
      method: 'GET',
      url: '/api/order?verbose=1',
      headers: { 'x-request-id': 'req-order' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-request-id']).toBe('req-order');
    expect(response.json()).toEqual({
      state: 'ready',
      legacy: 'present',
      id: 'req-order',
      path: '/api/order',
      signalAborted: false,
    });
    expect(calls.slice(callsBeforeRequest)).toEqual([
      'global:before', 'plugin:before', 'route:before', 'legacy', 'handler',
      'route:after', 'plugin:after', 'global:after',
    ]);
  });

  it('isolates request-scoped services, state, identity and response log context', async () => {
    let outsideRequestRejected = false;
    const logContexts: LogContext[] = [];
    const recordingLogger: Logger = {
      debug: () => undefined,
      info: (_message, context = {}) => logContexts.push(context),
      warn: () => undefined,
      error: () => undefined,
      child: (bindings) => ({
        debug: recordingLogger.debug,
        info: (message, context = {}) => logContexts.push({ ...bindings, ...context }),
        warn: recordingLogger.warn,
        error: recordingLogger.error,
        child: (more) => recordingLogger.child({ ...bindings, ...more }),
      }),
    };
    kernel = createCoreKernel({ logger: recordingLogger });
    adapter = new FastifyAdapter(kernel);
    await kernel.register([createDefinition('request-plugin', plugin(async (context) => {
      context.services.provideFactory('request.stamp', (_services, request) => ({
        id: request?.id,
        marker: Symbol('request-instance'),
      }), { scope: ServiceScope.REQUEST });
      context.services.provideFactory('request.pair', (services) => {
        const first = services.resolve<{ marker: symbol }>('request.stamp');
        const second = services.resolve<{ marker: symbol }>('request.stamp');
        return { same: first.marker === second.marker };
      }, { scope: ServiceScope.REQUEST });
      try {
        context.services.resolve('request.stamp');
      } catch {
        outsideRequestRejected = true;
      }
      await context.routes.use([async (request, next) => {
        request.context.setPrincipal({ subject: 'authenticated-user' });
        return next();
      }]);
      await context.routes.register([{
        method: 'GET',
        url: '/scoped',
        handler: (request) => {
          const service = request.context.services.resolve<{ id: string }>('request.stamp');
          const pair = request.context.services.resolve<{ same: boolean }>('request.pair');
          request.context.logger.info('handled');
          return {
            requestId: request.context.id,
            serviceId: service.id,
            same: pair.same,
            subject: request.context.principal?.subject,
          };
        },
      }]);
    }), { permissions: ['route.register'] })]);

    const [left, right] = await Promise.all([
      adapter.server.inject({ method: 'GET', url: '/api/scoped', headers: { 'x-request-id': 'left' } }),
      adapter.server.inject({ method: 'GET', url: '/api/scoped', headers: { 'x-request-id': 'right' } }),
    ]);
    expect(left.json()).toEqual({
      requestId: 'left', serviceId: 'left', same: true, subject: 'authenticated-user',
    });
    expect(right.json()).toEqual({
      requestId: 'right', serviceId: 'right', same: true, subject: 'authenticated-user',
    });
    expect(outsideRequestRejected).toBe(true);
    const requestLogs = logContexts.filter((entry) => entry['requestId'] !== undefined);
    expect(requestLogs).toHaveLength(2);
    expect(requestLogs.at(-1)).toMatchObject({ plugin: 'request-plugin' });
    expect(new Set(requestLogs.map((entry) => entry['requestId']))).toEqual(new Set(['left', 'right']));
  });

  it('supports short-circuit responses, rejects double next(), and validates status schemas', async () => {
    let handlerCalls = 0;
    await registerPlugin(plugin(async (context) => {
      await context.routes.register([
        {
          method: 'GET',
          url: '/short',
          middleware: [async () => createRouteResponse(202, { short: true })],
          handler: () => {
            handlerCalls += 1;
            return { short: false };
          },
        },
        {
          method: 'GET',
          url: '/double',
          middleware: [async (_request, next) => {
            await next();
            return next();
          }],
          handler: () => ({ ok: true }),
        },
        {
          method: 'POST',
          url: '/created-schema',
          schema: {
            response: Type.Object({ code: Type.Literal(200) }),
            responses: { 201: Type.Object({ code: Type.Literal(201), id: Type.Number() }) },
          },
          handler: () => createRouteResponse(201, { code: 201, id: 7 }),
        },
      ]);
    }));

    const short = await adapter!.server.inject({ method: 'GET', url: '/api/short' });
    expect(short.statusCode).toBe(202);
    expect(short.json()).toEqual({ short: true });
    expect(handlerCalls).toBe(0);
    expect((await adapter!.server.inject({ method: 'GET', url: '/api/double' })).statusCode).toBe(500);
    const created = await adapter!.server.inject({ method: 'POST', url: '/api/created-schema' });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toEqual({ code: 201, id: 7 });
  });

  it('aborts request context signal when a real client disconnects', async () => {
    let onObserved: (() => void) | undefined;
    const observed = new Promise<void>((resolve) => {
      onObserved = resolve;
    });
    await registerPlugin(plugin(async (context) => {
      await context.routes.register([{
        method: 'GET',
        url: '/slow',
        handler: async (request) => {
          if (request.context.signal.aborted) {
            onObserved?.();
            return { aborted: true };
          }
          await new Promise<void>((resolve) => {
            request.context.signal.addEventListener('abort', () => {
              onObserved?.();
              resolve();
            }, { once: true });
          });
          return { aborted: true };
        },
      }]);
    }));
    const address = await adapter!.listen({ port: 0 });
    const client = new AbortController();
    const timeout = setTimeout(() => client.abort(), 50);

    try {
      await fetch(`${address}/api/slow`, { signal: client.signal }).catch(() => undefined);
      await observed;
      expect(client.signal.aborted).toBe(true);
    } finally {
      clearTimeout(timeout);
    }
  });

  it('expires captured request services after plugin disable and removes plugin middleware', async () => {
    let capturedServices: { resolve(name: string): unknown } | undefined;
    await registerPlugin(plugin(async (context) => {
      context.services.provideFactory('request.value', () => ({ ok: true }), {
        scope: ServiceScope.REQUEST,
      });
      await context.routes.use([async (request, next) => {
        request.context.set('plugin-middleware', true);
        return next();
      }]);
      await context.routes.register([{
        method: 'GET',
        url: '/capture',
        handler: (request) => {
          capturedServices = request.context.services;
          return { state: request.context.get('plugin-middleware') };
        },
      }]);
    }));

    expect((await adapter!.server.inject({ method: 'GET', url: '/api/capture' })).json()).toEqual({
      state: true,
    });
    await kernel!.plugins.disable('request-plugin');
    expect((await adapter!.server.inject({ method: 'GET', url: '/api/capture' })).statusCode).toBe(404);
    expect(capturedServices).toBeDefined();
    expect(() => capturedServices!.resolve('request.value')).toThrowError();
    expect(kernel!.routes.middleware('request-plugin')).toEqual([]);
  });
});
