import type { RouteDefinition } from '@hypersoyo/contracts';
import { RouteConflictError, RouteRegistrationError } from '@hypersoyo/contracts';
import { DefaultRouteManager, PluginRouteRegistry } from '@hypersoyo/core';
import { describe, expect, it } from 'vitest';
import { createTestRequest } from '../helpers.js';

function route(url: string, value: string): RouteDefinition {
  return {
    method: 'GET',
    url,
    handler: () => ({ value }),
  };
}

describe('DefaultRouteManager', () => {
  it('applies plugin prefixes and extracts route parameters', async () => {
    const manager = new DefaultRouteManager();
    const routes = new PluginRouteRegistry(manager, 'user', '/api');
    await routes.register([route('/users/:id', 'user')]);

    const match = manager.match('GET', '/api/users/42');
    expect(match?.pluginName).toBe('user');
    expect(match?.params).toEqual({ id: '42' });
    expect(match?.definition.handler(createTestRequest())).toEqual({
      value: 'user',
    });
    expect(routes.list()).toEqual([{ pluginName: 'user', method: 'GET', url: '/api/users/:id' }]);
  });

  it('exposes documentation and security metadata without changing public route inventory', async () => {
    const manager = new DefaultRouteManager();
    const routes = new PluginRouteRegistry(manager, 'user', '/api');
    await routes.register([{
      ...route('/users', 'users'),
      documentation: {
        operationId: 'listUsers',
        tags: ['user'],
        security: [{ scheme: 'bearerAuth' }],
      },
    }]);

    expect(manager.list()).toEqual([
      { pluginName: 'user', method: 'GET', url: '/api/users' },
    ]);
    expect(manager.document('user')).toEqual([
      {
        pluginName: 'user',
        method: 'GET',
        url: '/api/users',
        documentation: {
          operationId: 'listUsers',
          tags: ['user'],
          security: [{ scheme: 'bearerAuth' }],
        },
      },
    ]);
  });

  it('rejects non-function middleware and preHandler entries at registration time', async () => {
    const manager = new DefaultRouteManager();
    const registry = new PluginRouteRegistry(manager, 'user', '/api');
    await expect(registry.register([{
      method: 'GET',
      url: '/bad-pre',
      handler: () => ({ ok: true }),
      preHandler: ['not-a-function' as unknown as () => void],
    }])).rejects.toBeInstanceOf(RouteRegistrationError);
    await expect(registry.register([{
      method: 'GET',
      url: '/bad-middleware',
      handler: () => ({ ok: true }),
      middleware: [null as unknown as () => void],
    }])).rejects.toBeInstanceOf(RouteRegistrationError);
    expect(manager.list('user')).toEqual([]);
  });

  it('rejects cross-plugin conflicts without changing the committed route table', async () => {
    const manager = new DefaultRouteManager();
    await new PluginRouteRegistry(manager, 'user', '/api').register([route('/users', 'old')]);

    await expect(
      new PluginRouteRegistry(manager, 'admin', '/api').register([route('/users', 'new')]),
    ).rejects.toBeInstanceOf(RouteConflictError);

    expect(manager.list()).toHaveLength(1);
    expect(manager.match('GET', '/api/users')?.pluginName).toBe('user');
  });

  it('atomically replaces routes and unregisters them', async () => {
    const manager = new DefaultRouteManager();
    const routes = new PluginRouteRegistry(manager, 'user', '/api');
    await routes.register([route('/old', 'old')]);
    await routes.replace([route('/new', 'new')]);

    expect(manager.match('GET', '/api/old')).toBeUndefined();
    expect(manager.match('GET', '/api/new')?.pluginName).toBe('user');
    await routes.unregister();
    expect(manager.match('GET', '/api/new')).toBeUndefined();
  });

  it('keeps the previous generation when replacement contains a conflict', async () => {
    const manager = new DefaultRouteManager();
    const routes = new PluginRouteRegistry(manager, 'user', '/api');
    await routes.register([route('/stable', 'stable')]);

    await expect(
      routes.replace([route('/duplicate', 'one'), route('/duplicate', 'two')]),
    ).rejects.toBeInstanceOf(RouteConflictError);
    expect(manager.match('GET', '/api/stable')?.pluginName).toBe('user');
    expect(manager.match('GET', '/api/duplicate')).toBeUndefined();
  });

  it('rejects malformed route definitions', async () => {
    const manager = new DefaultRouteManager();
    const routes = new PluginRouteRegistry(manager, 'user', '/api');

    await expect(routes.register([route('users', 'invalid')])).rejects.toBeInstanceOf(
      RouteRegistrationError,
    );
  });
});
