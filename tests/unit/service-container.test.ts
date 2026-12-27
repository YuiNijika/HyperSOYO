import { ServiceAccessError, ServiceScope, PluginState } from '@hypersoyo/contracts';
import { BoundServiceContainer, DefaultServiceContainer, PluginRegistry } from '@hypersoyo/core';
import { beforeEach, describe, expect, it } from 'vitest';
import { createDefinition } from '../helpers.js';

let registry: PluginRegistry;
let container: DefaultServiceContainer;
let owner: BoundServiceContainer;
let consumer: BoundServiceContainer;
let outsider: BoundServiceContainer;

beforeEach(() => {
  registry = new PluginRegistry();
  registry.add(createDefinition('base', { register: async () => undefined }));
  registry.add(
    createDefinition(
      'user',
      { register: async () => undefined },
      { dependencies: { base: '^1.0.0' }, permissions: ['base.read'] },
    ),
  );
  registry.add(createDefinition('outsider', { register: async () => undefined }));
  for (const name of ['base', 'user', 'outsider']) {
    registry.get(name).state = PluginState.READY;
  }
  container = new DefaultServiceContainer(registry);
  const active = (): void => undefined;
  owner = new BoundServiceContainer(container, 'base', active);
  consumer = new BoundServiceContainer(container, 'user', active);
  outsider = new BoundServiceContainer(container, 'outsider', active);
});

describe('DefaultServiceContainer', () => {
  it('caches plugin-scoped factories and creates transient instances per resolution', () => {
    let scopedCount = 0;
    let transientCount = 0;
    owner.provideFactory('base.scoped', () => ({ id: ++scopedCount }));
    owner.provideFactory('base.transient', () => ({ id: ++transientCount }), {
      scope: ServiceScope.TRANSIENT,
    });

    expect(consumer.resolve<{ id: number }>('base.scoped').id).toBe(1);
    expect(consumer.resolve<{ id: number }>('base.scoped').id).toBe(1);
    expect(scopedCount).toBe(1);
    expect(consumer.resolve<{ id: number }>('base.transient').id).toBe(1);
    expect(consumer.resolve<{ id: number }>('base.transient').id).toBe(2);
  });

  it('requires a dependency declaration before cross-plugin resolution', () => {
    owner.provide('base.service', { value: 42 });

    expect(consumer.resolve<{ value: number }>('base.service').value).toBe(42);
    expect(() => outsider.resolve('base.service')).toThrowError(ServiceAccessError);
    expect(outsider.has('base.service')).toBe(false);
  });

  it('enforces service permission declarations', () => {
    owner.provide('base.secure', 'secret', { permissions: ['base.write'] });

    expect(() => consumer.resolve('base.secure')).toThrowError(/lacks service permissions/);
  });

  it('does not treat prototype properties as dependency declarations', () => {
    registry.add(createDefinition('constructor', { register: async () => undefined }));
    registry.get('constructor').state = PluginState.READY;
    const prototypeNamedOwner = new BoundServiceContainer(container, 'constructor', () => undefined);
    prototypeNamedOwner.provide('constructor.service', 'secret');

    expect(outsider.has('constructor.service')).toBe(false);
    expect(() => outsider.resolve('constructor.service')).toThrowError(ServiceAccessError);
  });

  it('only allows owners to remove services and clears services on unload', () => {
    owner.provide('base.service', 42);

    expect(() => consumer.remove('base.service')).toThrowError(ServiceAccessError);
    expect(consumer.resolve('base.service')).toBe(42);
    container.clear('base');
    expect(consumer.has('base.service')).toBe(false);
  });
});
