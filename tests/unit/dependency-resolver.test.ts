import { CircularDependencyError, DependencyResolutionError } from '@hypersoyo/contracts';
import { DefaultDependencyResolver } from '@hypersoyo/core';
import { describe, expect, it } from 'vitest';
import { createMetadata } from '../helpers.js';

const resolver = new DefaultDependencyResolver();

describe('DefaultDependencyResolver', () => {
  it('initializes dependencies and parents before dependants', () => {
    const order = resolver.resolve([
      { metadata: createMetadata('user', { dependencies: { database: '^1.0.0' } }) },
      { metadata: createMetadata('profile'), parent: 'user' },
      { metadata: createMetadata('database') },
    ]);

    expect(order.indexOf('database')).toBeLessThan(order.indexOf('user'));
    expect(order.indexOf('user')).toBeLessThan(order.indexOf('profile'));
  });

  it('reports missing dependencies', () => {
    expect(() =>
      resolver.resolve([
        { metadata: createMetadata('user', { dependencies: { database: '^1.0.0' } }) },
      ]),
    ).toThrowError(DependencyResolutionError);
  });

  it('reports the complete circular dependency chain', () => {
    try {
      resolver.resolve([
        { metadata: createMetadata('a', { dependencies: { b: '^1.0.0' } }) },
        { metadata: createMetadata('b', { dependencies: { c: '^1.0.0' } }) },
        { metadata: createMetadata('c', { dependencies: { a: '^1.0.0' } }) },
      ]);
      throw new Error('Expected circular dependency detection');
    } catch (error) {
      expect(error).toBeInstanceOf(CircularDependencyError);
      expect((error as CircularDependencyError).dependencyChain).toEqual(['a', 'b', 'c', 'a']);
    }
  });

  it('rejects incompatible semantic versions', () => {
    expect(() =>
      resolver.resolve([
        { metadata: createMetadata('database', { version: '2.0.0' }) },
        { metadata: createMetadata('user', { dependencies: { database: '^1.0.0' } }) },
      ]),
    ).toThrowError(/Incompatible plugin dependency/);
  });
});
