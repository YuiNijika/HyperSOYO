import type { PluginDefinition, RouteDefinition } from '@hypersoyo/contracts';
import { createCoreKernel, type CoreKernel } from '@hypersoyo/core';
import { FastifyAdapter } from '@hypersoyo/fastify';
import { Type } from '@sinclair/typebox';
import OpenApiPlugin from '@hypersoyo/plugin-openapi';
import AuthPlugin, { type AuthService } from '@hypersoyo/plugin-auth';
import SecurityPlugin, { resolveSecurityOptions } from '@hypersoyo/plugin-security';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefinition, createMetadata, silentLogger } from '../helpers.js';

let adapter: FastifyAdapter | undefined;

afterEach(async () => {
  await adapter?.close();
  adapter = undefined;
});

function official(
  name: string,
  instance: PluginDefinition['instance'],
  permissions: readonly string[],
  dependencies: Readonly<Record<string, string>> = {},
  prefix = '/',
): PluginDefinition {
  return {
    metadata: createMetadata(name, {
      version: '0.1.0',
      type: 'system',
      permissions: [...permissions],
      dependencies: { ...dependencies },
      routes: { prefix },
    }),
    instance,
  };
}

function routed(
  name: string,
  routes: readonly RouteDefinition[],
  options: { dependencies?: Readonly<Record<string, string>>; permissions?: readonly string[] } = {},
): PluginDefinition {
  return createDefinition(name, {
    async register(context) {
      await context.routes.register(routes);
    },
  }, options);
}

async function setup(config: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {}): Promise<CoreKernel> {
  const kernel = createCoreKernel({
    logger: silentLogger,
    capabilityGrants: { security: ['http.security'] },
    config,
  });
  adapter = new FastifyAdapter(kernel);
  return kernel;
}

describe('OpenAPI official plugin', () => {
  it('generates protected OpenAPI 3.1 docs and reflects route lifecycle dynamically', async () => {
    const token = 'openapi-test-token-2026';
    const headers = { authorization: `Bearer ${token}` };
    const kernel = await setup({
      openapi: { token, info: { title: 'Plugin API', version: '2.0.0' } },
    });
    await kernel.register([
      official('openapi', new OpenApiPlugin(), ['route.register', 'route.read']),
      routed('users', [{
        method: 'GET',
        url: '/users/:id',
        schema: {
          params: Type.Object({ id: Type.String() }),
          response: Type.Object({ code: Type.Number() }),
        },
        documentation: {
          operationId: 'getUser',
          summary: 'Get user',
          tags: ['users'],
          security: [{ scheme: 'bearerAuth' }],
        },
        handler: () => ({ code: 200 }),
      }], { permissions: ['route.register'] }),
    ]);
    expect((await adapter!.server.inject({ method: 'GET', url: '/openapi.json' })).statusCode).toBe(401);
    expect((await adapter!.server.inject({
      method: 'GET', url: '/openapi.json', headers: { authorization: 'Bearer wrong-token' },
    })).statusCode).toBe(401);

    const first = await adapter!.server.inject({ method: 'GET', url: '/openapi.json', headers });
    expect(first.statusCode).toBe(200);
    const document = first.json();
    expect(document.openapi).toBe('3.1.0');
    expect(document.info).toEqual({ title: 'Plugin API', version: '2.0.0' });
    expect(document.paths['/api/users/{id}'].get).toMatchObject({
      operationId: 'getUser',
      security: [{ bearerAuth: [] }],
    });
    expect(document.paths['/openapi.json']).toBeDefined();

    await kernel.register([routed('dynamic-docs', [{
      method: 'POST',
      url: '/dynamic-docs',
      handler: () => ({ ok: true }),
    }], { permissions: ['route.register'] })]);
    const added = await adapter!.server.inject({ method: 'GET', url: '/openapi.json', headers });
    expect(added.json().paths['/api/dynamic-docs'].post).toBeDefined();

    await kernel.plugins.disable('users');
    const disabled = await adapter!.server.inject({ method: 'GET', url: '/openapi.json', headers });
    expect(disabled.json().paths['/api/users/{id}']).toBeUndefined();
    expect((await adapter!.server.inject({ method: 'GET', url: '/api/users/1' })).statusCode).toBe(404);

    const ui = await adapter!.server.inject({ method: 'GET', url: '/docs', headers });
    expect(ui.statusCode).toBe(200);
    expect(ui.headers['content-type']).toContain('text/html');
    expect(ui.body).toContain('/openapi.json');
  });
});

describe('Auth official plugin', () => {
  it('supports custom bearer verifiers, permissions and principal propagation', async () => {
    const kernel = await setup();
    await kernel.register([
      official('auth', new AuthPlugin(), [], {}, '/api'),
      createDefinition('protected', {
        async register(context) {
          const auth = context.services.resolve<AuthService>('auth.service');
          const verifier = async (token: string) => {
            if (token === 'admin-token') {
              return { subject: 'user-1', roles: ['admin'], permissions: ['users.read'] };
            }
            if (token === 'limited-token') {
              return { subject: 'user-2', roles: ['guest'], permissions: [] };
            }
            return undefined;
          };
          await context.routes.register([
            {
              method: 'GET',
              url: '/me',
              middleware: [auth.bearer(verifier, { permissions: ['users.read'] })],
              handler: (request) => ({ subject: request.context.principal?.subject }),
            },
          ]);
        },
      }, {
        dependencies: { auth: '^0.1.0' },
        permissions: ['route.register'],
      }),
    ]);

    expect((await adapter!.server.inject({ method: 'GET', url: '/api/me' })).statusCode).toBe(401);
    expect((await adapter!.server.inject({
      method: 'GET', url: '/api/me', headers: { authorization: 'Bearer invalid' },
    })).statusCode).toBe(401);
    expect((await adapter!.server.inject({
      method: 'GET', url: '/api/me', headers: { authorization: 'Bearer limited-token' },
    })).statusCode).toBe(403);
    const valid = await adapter!.server.inject({
      method: 'GET', url: '/api/me', headers: { authorization: 'Bearer admin-token' },
    });
    expect(valid.statusCode).toBe(200);
    expect(valid.json()).toEqual({ subject: 'user-1' });
  });
});

describe('Security official plugin and HTTP feature hooks', () => {
  it('handles CORS preflight without hitting route handlers and writes headers to 404', async () => {
    const kernel = await setup({
      security: { cors: { origins: ['https://app.example.com'] } },
    });
    await kernel.register([official('security', new SecurityPlugin(), ['http.register', 'http.security'])]);

    const preflight = await adapter!.server.inject({
      method: 'OPTIONS',
      url: '/anything',
      headers: {
        origin: 'https://app.example.com',
        'access-control-request-method': 'POST',
      },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('https://app.example.com');

    const forbidden = await adapter!.server.inject({
      method: 'OPTIONS',
      url: '/anything',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.headers['access-control-allow-origin']).toBeUndefined();

    const missing = await adapter!.server.inject({
      method: 'GET',
      url: '/missing',
      headers: { origin: 'https://app.example.com' },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(missing.headers['x-content-type-options']).toBe('nosniff');

    await kernel.plugins.disable('security');
    const afterDisable = await adapter!.server.inject({
      method: 'OPTIONS',
      url: '/anything',
      headers: { origin: 'https://app.example.com', 'access-control-request-method': 'POST' },
    });
    expect(afterDisable.statusCode).not.toBe(204);
    expect(afterDisable.headers['x-content-type-options']).toBeUndefined();
  });

  it('enforces fixed-window rate limits after preflight', async () => {
    const kernel = await setup({
      security: {
        cors: { origins: ['https://app.example.com'] },
        rateLimit: { enabled: true, limit: 2, windowSeconds: 60 },
      },
    });
    await kernel.register([
      official('security', new SecurityPlugin(), ['http.register', 'http.security']),
      routed('ping', [{ method: 'GET', url: '/ping', handler: () => ({ ok: true }) }], {
        permissions: ['route.register'],
      }),
    ]);

    const preflight = await adapter!.server.inject({
      method: 'OPTIONS',
      url: '/api/ping',
      headers: { origin: 'https://app.example.com', 'access-control-request-method': 'GET' },
    });
    expect(preflight.statusCode).toBe(204);
    expect((await adapter!.server.inject({ method: 'GET', url: '/api/ping' })).statusCode).toBe(200);
    expect((await adapter!.server.inject({ method: 'GET', url: '/api/ping' })).statusCode).toBe(200);
    const limited = await adapter!.server.inject({ method: 'GET', url: '/api/ping' });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().message).toBe('RATE_LIMITED');
    expect(limited.headers['retry-after']).toBeDefined();
    expect(limited.headers['x-content-type-options']).toBe('nosniff');
  });

  it('rejects wildcard CORS arrays with credentials and echoes origins for wildcard arrays', async () => {
    expect(() => resolveSecurityOptions({ cors: { origins: '*', credentials: true } }))
      .toThrowError(/wildcard/);
    expect(() => resolveSecurityOptions({ cors: { origins: ['https://app.example.com', '*'], credentials: true } }))
      .toThrowError(/wildcard/);

    const kernel = await setup({
      security: { cors: { origins: ['*'] } },
    });
    await kernel.register([
      official('security', new SecurityPlugin(), ['http.register', 'http.security']),
      routed('ping', [{ method: 'GET', url: '/ping', handler: () => ({ ok: true }) }], {
        permissions: ['route.register'],
      }),
    ]);
    const response = await adapter!.server.inject({
      method: 'GET',
      url: '/api/ping',
      headers: { origin: 'https://any.example' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBe('https://any.example');
    expect(response.headers.vary).toBe('Origin');
  });

  it('rejects http.register abuse without leaking pre-route handlers', async () => {
    const kernel = await setup();
    await expect(kernel.register([
      createDefinition('untrusted-http', {
        async register(context) {
          context.http.onRequest(() => ({ statusCode: 200, headers: {}, body: 'pwned' }));
        },
      }),
    ])).rejects.toMatchObject({ code: 'PLUGIN_BATCH_INITIALIZATION' });
    expect(kernel.plugins.get('untrusted-http').failure?.code).toBe('PERMISSION_DENIED');
    expect(await kernel.http.runRequest({
      method: 'GET',
      url: '/',
      path: '/',
      headers: {},
      ip: '127.0.0.1',
      secure: false,
    })).toBeUndefined();
  });
});
