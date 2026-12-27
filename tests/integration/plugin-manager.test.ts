import type { PluginContext } from '@hypersoyo/contracts';
import {
  DependencyResolutionError,
  HyperSOYOErrorCode,
  PluginBatchInitializationError,
  PluginContextDisposedError,
  PluginState,
} from '@hypersoyo/contracts';
import { DefaultPluginManager } from '@hypersoyo/core';
import { describe, expect, it } from 'vitest';
import { createDefinition, silentLogger } from '../helpers.js';

function createManager(): DefaultPluginManager {
  return new DefaultPluginManager({ logger: silentLogger });
}

describe('DefaultPluginManager', () => {
  it('loads dependencies first and exposes services only after the owner is ready', async () => {
    const calls: string[] = [];
    const manager = createManager();
    const base = createDefinition('base', {
      publicApi: { kind: 'base-api' },
      async register(context) {
        calls.push('base.register');
        context.services.provide('base.service', { value: 42 });
      },
      async ready() {
        calls.push('base.ready');
      },
    });
    const user = createDefinition(
      'user',
      {
        async register(context) {
          calls.push('user.register');
          expect(context.services.resolve<{ value: number }>('base.service').value).toBe(42);
          expect(context.getPlugin<{ kind: string }>('base').kind).toBe('base-api');
        },
      },
      { dependencies: { base: '^1.0.0' } },
    );

    await manager.register([user, base]);

    expect(calls).toEqual(['base.register', 'base.ready', 'user.register']);
    expect(manager.get('base').state).toBe(PluginState.READY);
    expect(manager.get('user').state).toBe(PluginState.READY);
  });

  it('marks initialization failures, cleans resources, and keeps unrelated plugins running', async () => {
    const events: string[] = [];
    let failedContext: PluginContext | undefined;
    const manager = createManager();
    const broken = createDefinition('broken', {
      async register(context) {
        failedContext = context;
        context.services.provide('broken.service', true);
        context.onDispose(() => {
          events.push('context.dispose');
        });
      },
      async bootstrap() {
        throw new Error('bootstrap exploded');
      },
      async dispose() {
        events.push('plugin.dispose');
      },
    });
    const healthy = createDefinition('healthy', { register: async () => undefined });

    await expect(manager.register([broken, healthy])).rejects.toMatchObject({
      code: HyperSOYOErrorCode.PLUGIN_BATCH_INITIALIZATION,
    });

    expect(manager.get('broken').state).toBe(PluginState.FAILED);
    expect(manager.get('broken').failure?.message).toBe('bootstrap exploded');
    expect(manager.get('healthy').state).toBe(PluginState.READY);
    expect(events).toEqual(['context.dispose', 'plugin.dispose']);
    expect(() => failedContext?.services.list()).toThrowError(PluginContextDisposedError);
  });

  it('fails dependants when a dependency cannot initialize', async () => {
    const manager = createManager();
    const broken = createDefinition('base', {
      async register() {
        throw new Error('cannot register');
      },
    });
    const dependent = createDefinition(
      'user',
      { register: async () => undefined },
      { dependencies: { base: '^1.0.0' } },
    );

    await expect(manager.register([dependent, broken])).rejects.toBeInstanceOf(
      PluginBatchInitializationError,
    );
    expect(manager.get('base').state).toBe(PluginState.FAILED);
    expect(manager.get('user').state).toBe(PluginState.FAILED);
    expect(manager.get('user').failure?.code).toBe(HyperSOYOErrorCode.DEPENDENCY_RESOLUTION);
  });

  it('keeps parent-child lifecycle separate from dependencies', async () => {
    const manager = createManager();
    let childContext: PluginContext | undefined;
    const child = createDefinition(
      'profile',
      {
        async register(context) {
          childContext = context;
          expect(context.services.resolve<string>('user.service')).toBe('parent-service');
        },
      },
      { dependencies: { user: '^1.0.0' } },
    );
    const parent = createDefinition('user', {
      async register(context) {
        context.services.provide('user.service', 'parent-service');
        await context.registerChild(child);
      },
    });

    await manager.register([parent]);
    expect(manager.get('user').state).toBe(PluginState.READY);
    expect(manager.get('profile').state).toBe(PluginState.READY);
    expect(manager.get('profile').parent).toBe('user');
    expect(manager.getChildren('user').map((plugin) => plugin.metadata.name)).toEqual(['profile']);

    await manager.disable('user');
    expect(manager.get('user').state).toBe(PluginState.DISABLED);
    expect(manager.get('profile').state).toBe(PluginState.DISABLED);
    expect(() => childContext?.services.list()).toThrowError(PluginContextDisposedError);

    await manager.enable('user');
    expect(manager.get('user').state).toBe(PluginState.READY);
    expect(manager.get('profile').state).toBe(PluginState.DISABLED);
    await manager.enable('profile');
    expect(manager.get('profile').state).toBe(PluginState.READY);

    await manager.disable('user');
    await expect(manager.enable('profile')).rejects.toMatchObject({
      code: HyperSOYOErrorCode.PLUGIN_INITIALIZATION,
    });
    expect(manager.get('profile').state).toBe(PluginState.FAILED);

    await manager.unload('user');
    expect(manager.get('user').state).toBe(PluginState.DISPOSED);
    expect(manager.get('profile').state).toBe(PluginState.DISPOSED);
  });

  it('rejects disabling a dependency while an external dependant is active', async () => {
    const manager = createManager();
    await manager.register([
      createDefinition('base', { register: async () => undefined }),
      createDefinition(
        'user',
        { register: async () => undefined },
        { dependencies: { base: '^1.0.0' } },
      ),
    ]);

    await expect(manager.disable('base')).rejects.toBeInstanceOf(DependencyResolutionError);
    expect(manager.get('base').state).toBe(PluginState.READY);
  });

  it('keeps discovered children disabled when their parent is initially disabled', async () => {
    const manager = createManager();
    const parent = createDefinition(
      'user',
      { register: async () => undefined },
      { enabled: false },
    );
    const child = createDefinition(
      'profile',
      { register: async () => undefined },
      { parent: 'user', dependencies: { user: '^1.0.0' } },
    );

    await manager.register([child, parent]);

    expect(manager.get('user').state).toBe(PluginState.DISABLED);
    expect(manager.get('profile').state).toBe(PluginState.DISABLED);
    await manager.enable('user');
    await manager.enable('profile');
    expect(manager.get('profile').state).toBe(PluginState.READY);
  });

  it('supports initially disabled plugins and explicit enable', async () => {
    const manager = createManager();
    let registrations = 0;
    const plugin = createDefinition(
      'optional',
      {
        async register() {
          registrations += 1;
        },
      },
      { enabled: false },
    );

    await manager.register([plugin]);
    expect(manager.get('optional').state).toBe(PluginState.DISABLED);
    expect(registrations).toBe(0);

    await manager.enable('optional');
    expect(manager.get('optional').state).toBe(PluginState.READY);
    expect(registrations).toBe(1);
  });
});
