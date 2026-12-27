import type {
  HyperPlugin,
  Logger,
  PluginDefinition,
  PluginMetadata,
  RouteRequest,
} from '@hypersoyo/contracts';
import { DefaultRequestContext } from '@hypersoyo/core';

export const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child() {
    return this;
  },
};

export function createMetadata(
  name: string,
  overrides: Partial<PluginMetadata> = {},
): PluginMetadata {
  return {
    name,
    displayName: name,
    description: `${name} test plugin`,
    version: '1.0.0',
    apiVersion: '1',
    main: 'index.js',
    type: 'business',
    enabled: true,
    dependencies: {},
    children: [],
    permissions: [],
    ...overrides,
  };
}

export function createTestRequest(overrides: Partial<RouteRequest> = {}): RouteRequest {
  const context = new DefaultRequestContext({
    id: 'test-request',
    method: 'GET',
    path: '/test',
    url: '/test',
    ip: '127.0.0.1',
    plugin: 'test',
    signal: new AbortController().signal,
  }, silentLogger, () => ({
    resolve: <T>(): T => {
      throw new Error('No request services in test request');
    },
    has: () => false,
  }));
  return {
    params: {},
    query: {},
    body: null,
    headers: {},
    context,
    ...overrides,
  };
}

export interface DefinitionOptions {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly permissions?: readonly string[];
  readonly enabled?: boolean;
  readonly parent?: string;
}

export function createDefinition(
  name: string,
  instance: HyperPlugin,
  options: DefinitionOptions = {},
): PluginDefinition {
  return {
    metadata: createMetadata(name, {
      dependencies: options.dependencies ?? {},
      permissions: options.permissions ?? [],
      enabled: options.enabled ?? true,
    }),
    instance,
    ...(options.parent !== undefined ? { parent: options.parent } : {}),
  };
}
