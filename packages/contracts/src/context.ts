import type { DatabaseService, PermissionService } from './capabilities.js';
import type { EventBus } from './events.js';
import type { HttpFeatureRegistry } from './http-features.js';
import type { Logger } from './logger.js';
import type { PluginDefinition, PluginMetadata } from './plugin.js';
import type { RouteRegistry } from './routing.js';
import type { ServiceBridge, ServiceContainer } from './services.js';

export type PluginConfig = Readonly<Record<string, unknown>>;

export interface PluginContext {
  readonly plugin: PluginMetadata;
  readonly services: ServiceContainer;
  readonly bridge: ServiceBridge;
  readonly config: PluginConfig;
  readonly logger: Logger;
  readonly events: EventBus;
  readonly routes: RouteRegistry;
  readonly http: HttpFeatureRegistry;
  readonly database: DatabaseService;
  readonly permissions: PermissionService;
  registerChild(plugin: PluginDefinition): Promise<void>;
  getPlugin<T = unknown>(name: string): T;
  hasPlugin(name: string): boolean;
  onDispose(callback: () => void | Promise<void>): void;
}
