import { InvalidPluginStateError, PluginState } from '@hypersoyo/contracts';
import { DefaultLifecycleManager, PluginRegistry } from '@hypersoyo/core';
import { describe, expect, it } from 'vitest';
import { createDefinition } from '../helpers.js';

describe('DefaultLifecycleManager', () => {
  it('controls valid transitions and exposes current state', () => {
    const registry = new PluginRegistry();
    registry.add(createDefinition('example', { register: async () => undefined }));
    const lifecycle = new DefaultLifecycleManager(registry);

    lifecycle.transition('example', PluginState.RESOLVING);
    lifecycle.transition('example', PluginState.REGISTERING);
    lifecycle.transition('example', PluginState.BOOTSTRAPPING);
    lifecycle.transition('example', PluginState.MOUNTING);
    lifecycle.transition('example', PluginState.READY);

    expect(lifecycle.getState('example')).toBe(PluginState.READY);
  });

  it('rejects invalid transitions', () => {
    const registry = new PluginRegistry();
    registry.add(createDefinition('example', { register: async () => undefined }));
    const lifecycle = new DefaultLifecycleManager(registry);

    expect(() => lifecycle.transition('example', PluginState.READY)).toThrowError(
      InvalidPluginStateError,
    );
  });
});
