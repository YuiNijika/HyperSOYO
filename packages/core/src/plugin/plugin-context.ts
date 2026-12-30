import type {
  AsyncService,
  DatabaseService,
  EventBus,
  HttpFeatureRegistry,
  Logger,
  PermissionService,
  PluginConfig,
  PluginContext,
  PluginDefinition,
  PluginMetadata,
  RouteRegistry,
  ServiceBridge,
} from '@hypersoyo/contracts';
import {
  CapabilityUnavailableError,
  PermissionDeniedError,
  PluginContextDisposedError,
} from '@hypersoyo/contracts';
import type { DefaultServiceContainer, ContextServiceContainer, ServiceView } from '../container/service-container.js';
import { BoundServiceContainer } from '../container/service-container.js';
import { deepFreeze, immutableMetadata } from './immutable.js';

export interface PluginContextHost {
  reportFailure(pluginName: string, error: unknown, instanceId?: string): void;
  getDatabaseService(pluginName: string, assertActive?: () => void): DatabaseService;
  registerChild(parent: string, plugin: PluginDefinition): Promise<void>;
  getPlugin<T>(caller: string, name: string): T;
  hasPlugin(caller: string, name: string): boolean;
}

export interface PluginCapabilityAdapters {
  readonly defaultRouteManager?: import('../routing/route-manager.js').DefaultRouteManager;
  readonly events?: (pluginName: string, metadata: PluginMetadata, instanceId: string) => EventBus;
  readonly routes?: (pluginName: string, metadata: PluginMetadata, instanceId: string) => RouteRegistry;
  readonly http?: (
    pluginName: string,
    metadata: PluginMetadata,
    instanceId: string,
    assertActive: () => void,
    allowSecurityPhase: boolean,
  ) => HttpFeatureRegistry;
  readonly database?: DatabaseService;
}

class ManifestPermissionService implements PermissionService {
  public constructor(private readonly metadata: PluginMetadata) {}

  public has(permission: string): boolean {
    return this.metadata.permissions.includes(permission);
  }

  public require(permission: string): void {
    if (!this.has(permission)) {
      throw new PermissionDeniedError(this.metadata.name, permission);
    }
  }

  public list(): readonly string[] {
    return this.metadata.permissions;
  }
}

export class PluginContextImpl implements PluginContext {
  public readonly plugin: PluginMetadata;
  public readonly services: ContextServiceContainer;
  public readonly config: PluginConfig;
  public readonly logger: Logger;
  public readonly permissions: PermissionService;
  private readonly disposers: Array<() => void | Promise<void>> = [];
  private active = true;
  private disposePromise: Promise<void> | undefined;
  private eventBus: EventBus | undefined;
  private eventFacade: EventBus | undefined;
  private routeRegistry: RouteRegistry | undefined;
  private routeFacade: RouteRegistry | undefined;
  private httpFeatures?: HttpFeatureRegistry;
  private bridgeFacade: ServiceBridge | undefined;

  public constructor(
    metadata: PluginMetadata,
    services: DefaultServiceContainer,
    logger: Logger,
    config: PluginConfig,
    private readonly instanceId: string,
    private readonly host: PluginContextHost,
    private readonly adapters: PluginCapabilityAdapters,
    serviceContainer?: ContextServiceContainer,
    serviceViews: Readonly<Record<string, ServiceView>> = {},
  ) {
    this.plugin = immutableMetadata(metadata);
    this.services = serviceContainer ?? new BoundServiceContainer(
      services,
      this.plugin.name,
      () => this.assertActive(),
      instanceId,
      this.plugin,
      serviceViews,
    );
    this.logger = logger.child({ plugin: this.plugin.name });
    this.config = deepFreeze(structuredClone(config));
    this.permissions = new ManifestPermissionService(this.plugin);
  }

  public get events(): EventBus {
    this.assertActive();
    if (this.adapters.events === undefined) {
      throw new CapabilityUnavailableError('events', 'Phase 3');
    }
    if (this.eventBus === undefined) {
      const eventBus = this.adapters.events(this.plugin.name, this.plugin, this.instanceId);
      this.eventBus = eventBus;
      this.onDispose(() => {
        if ('dispose' in eventBus && typeof eventBus.dispose === 'function') {
          return eventBus.dispose();
        }
        return undefined;
      });
    }
    if (this.eventFacade === undefined) {
      const bus = this.eventBus;
      const active = this.assertActive.bind(this);
      this.eventFacade = {
        emit: async <T>(event: string, payload: T): Promise<void> => {
          active();
          this.permissions.require('event.publish');
          await bus.emit(event, payload);
        },
        on: <T>(event: string, handler: import('@hypersoyo/contracts').EventHandler<T>) => {
          active();
          this.permissions.require('event.subscribe');
          return bus.on(event, handler);
        },
        once: <T>(event: string, handler: import('@hypersoyo/contracts').EventHandler<T>) => {
          active();
          this.permissions.require('event.subscribe');
          return bus.once(event, handler);
        },
        off: (event: string, handler?: import('@hypersoyo/contracts').EventHandler<unknown>): void => {
          active();
          this.permissions.require('event.subscribe');
          bus.off(event, handler);
        },
      };
    }
    return this.eventFacade;
  }

  public get routes(): RouteRegistry {
    this.assertActive();
    this.permissions.require('route.register');
    if (this.adapters.routes === undefined) {
      throw new CapabilityUnavailableError('routes', 'Phase 2');
    }
    if (this.routeRegistry === undefined) {
      const registry = this.adapters.routes(this.plugin.name, this.plugin, this.instanceId);
      this.routeRegistry = registry;
      this.onDispose(async () => registry.unregister());
    }
    if (this.routeFacade === undefined) {
      const registry = this.routeRegistry;
      const facade: RouteRegistry = {
        register: async (routes) => {
          this.assertActive();
          this.permissions.require('route.register');
          await registry.register(routes);
        },
        unregister: async () => {
          this.assertActive();
          this.permissions.require('route.register');
          await registry.unregister();
        },
        replace: async (routes) => {
          this.assertActive();
          this.permissions.require('route.register');
          await registry.replace(routes);
        },
        use: async (middleware) => {
          this.assertActive();
          this.permissions.require('route.register');
          await registry.use(middleware);
        },
        list: () => {
          this.assertActive();
          return registry.list();
        },
      };
      this.routeFacade = facade;
    }
    return this.routeFacade;
  }

  public get http(): HttpFeatureRegistry {
    this.assertActive();
    this.permissions.require('http.register');
    if (this.adapters.http === undefined) {
      throw new CapabilityUnavailableError('http', 'an HTTP adapter with feature hooks');
    }
    if (this.httpFeatures === undefined) {
      const registry = this.adapters.http(
        this.plugin.name,
        this.plugin,
        this.instanceId,
        () => this.assertActive(),
        this.plugin.permissions.includes('http.security'),
      );
      this.httpFeatures = registry;
      this.onDispose(() => {
        if ('dispose' in registry && typeof registry.dispose === 'function') {
          registry.dispose();
        }
      });
    }
    return this.httpFeatures;
  }

  public get bridge(): ServiceBridge {
    this.assertActive();
    if (this.bridgeFacade === undefined) {
      this.bridgeFacade = {
        resolveService: async <T = unknown>(name: string): Promise<AsyncService<T>> => {
          this.assertActive();
          return this.services.resolve<T>(name) as unknown as AsyncService<T>;
        },
        hasService: async (name: string): Promise<boolean> => {
          this.assertActive();
          return this.services.has(name);
        },
        listServices: async (): Promise<readonly string[]> => {
          this.assertActive();
          return this.services.list();
        },
      };
    }
    return this.bridgeFacade;
  }

  public get database(): DatabaseService {
    this.assertActive();
    if (
      !this.permissions.has('database.read') &&
      !this.permissions.has('database.write')
    ) {
      throw new PermissionDeniedError(this.plugin.name, 'database.read|database.write');
    }
    if (this.adapters.database !== undefined) {
      return this.adapters.database;
    }
    return this.host.getDatabaseService(this.plugin.name, () => this.assertActive());
  }

  public async registerChild(plugin: PluginDefinition): Promise<void> {
    this.assertActive();
    await this.host.registerChild(this.plugin.name, plugin);
  }

  public getPlugin<T = unknown>(name: string): T {
    this.assertActive();
    return this.host.getPlugin<T>(this.plugin.name, name);
  }

  public hasPlugin(name: string): boolean {
    this.assertActive();
    return this.host.hasPlugin(this.plugin.name, name);
  }

  public onDispose(callback: () => void | Promise<void>): void {
    this.assertActive();
    this.disposers.push(callback);
  }

  public reportFailure(error: unknown): void {
    this.assertActive();
    this.host.reportFailure(this.plugin.name, error, this.instanceId);
  }

  public assertActive(): void {
    if (!this.active) {
      throw new PluginContextDisposedError(this.plugin.name);
    }
  }

  public dispose(): Promise<void> {
    if (this.disposePromise !== undefined) return this.disposePromise;
    this.disposePromise = this.performDispose();
    return this.disposePromise;
  }

  private async performDispose(): Promise<void> {
    if (!this.active) return;
    const errors: unknown[] = [];
    for (const dispose of this.disposers.splice(0).reverse()) {
      try {
        await dispose();
      } catch (error) {
        errors.push(error);
      }
    }
    this.active = false;
    if (errors.length > 0) {
      throw new AggregateError(errors, `Plugin context cleanup failed: ${this.plugin.name}`);
    }
  }
}
