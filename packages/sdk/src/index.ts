export * from '@hypersoyo/contracts';

import type {
  HyperPlugin,
  Migration,
  PluginMetadata,
  RouteDefinition,
} from '@hypersoyo/contracts';

/** Typed identity helper for object-style plugins. */
export function definePlugin<T extends HyperPlugin>(plugin: T): T {
  return plugin;
}

export function definePluginFactory<T extends HyperPlugin>(factory: () => T): () => T {
  return factory;
}

export function defineRoutes(
  routes: readonly RouteDefinition[],
): readonly RouteDefinition[] {
  return routes;
}

export function defineMigration<T extends Migration>(migration: T): T {
  return migration;
}

export function defineMetadata<T extends PluginMetadata>(metadata: T): T {
  return metadata;
}
