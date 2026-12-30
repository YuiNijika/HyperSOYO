import type { RequestContext } from '@hypersoyo/contracts';
import type {
  PluginMetadata,
  ServiceContainer,
  ServiceFactory,
  ServiceOptions,
  ServiceResolver,
} from '@hypersoyo/contracts';
import {
  DuplicateServiceError,
  ServiceAccessError,
  ServiceNotFoundError,
  ServiceScope,
  PluginState,
} from '@hypersoyo/contracts';
import type { PluginRegistry } from '../plugin/plugin-registry.js';

export const CORE_SERVICE_OWNER = '@hypersoyo/core';

interface ServiceDefinition {
  readonly name: string;
  readonly owner: string;
  readonly scope: ServiceScope;
  readonly permissions: readonly string[];
  readonly internal: boolean;
  readonly value?: unknown;
  readonly factory?: ServiceFactory<unknown>;
  initialized: boolean;
  instance?: unknown;
  readonly instanceId: string;
}

export interface ContextServiceContainer extends ServiceContainer {
  forRequest(request: RequestContext): ServiceResolver;
  /** Read-only definition existence check without invoking service factories. */
  hasDefinition(name: string): boolean;
}

/** Caller-scoped service view applied on resolve without mutating the shared service. */
export type ServiceView = (service: unknown, metadata: PluginMetadata) => unknown;

export interface PromotedServiceDefinition {
  readonly name: string;
  readonly scope: ServiceScope;
  readonly permissions: readonly string[];
  readonly internal: boolean;
  readonly value?: unknown;
  readonly factory?: ServiceFactory<unknown>;
  readonly initialized: boolean;
}

export class BoundServiceContainer implements ContextServiceContainer {
  public constructor(
    private readonly container: DefaultServiceContainer,
    private readonly caller: string,
    private readonly assertActive: () => void,
    private readonly instanceId: string = caller,
    private readonly metadataOverride?: PluginMetadata,
    private readonly serviceViews: Readonly<Record<string, ServiceView>> = {},
  ) {}

  private view<T>(name: string, service: unknown): T {
    const view = this.serviceViews[name];
    if (view === undefined) return service as T;
    const metadata = this.metadataOverride ?? this.container.getCallerMetadata(this.caller);
    return view(service, metadata) as T;
  }

  public provide<T>(name: string, service: T, options: ServiceOptions = {}): void {
    this.assertActive();
    this.container.provide(this.caller, name, service, options, this.instanceId);
  }

  public provideFactory<T>(
    name: string,
    factory: ServiceFactory<T>,
    options: ServiceOptions = {},
  ): void {
    this.assertActive();
    this.container.provideFactory(this.caller, name, factory, options, this.instanceId);
  }

  public resolve<T>(name: string): T {
    this.assertActive();
    return this.view<T>(name, this.container.resolve<T>(this.caller, name, undefined, this.metadataOverride));
  }

  public has(name: string): boolean {
    this.assertActive();
    return this.container.has(this.caller, name, this.metadataOverride);
  }

  /** @internal Existence check without factory side effects, used by the isolation bridge. */
  public hasDefinition(name: string): boolean {
    this.assertActive();
    return this.container.hasDefinition(name);
  }

  public forRequest(request: RequestContext): ServiceResolver {
    return {
      resolve: <T>(name: string): T => {
        this.assertActive();
        return this.view<T>(name, this.container.resolve<T>(this.caller, name, request, this.metadataOverride));
      },
      has: (name: string): boolean => {
        this.assertActive();
        return this.container.has(this.caller, name, this.metadataOverride);
      },
    };
  }

  public remove(name: string): void {
    this.assertActive();
    this.container.remove(this.caller, name);
  }

  public list(): string[] {
    this.assertActive();
    return this.container.list(this.caller);
  }
}

export class DefaultServiceContainer {
  private definitions = new Map<string, ServiceDefinition>();
  private readonly constructing = new Set<string>();
  private readonly requestInstances = new WeakMap<RequestContext, Map<string, unknown>>();

  public constructor(private readonly registry: PluginRegistry) {}

  public provide<T>(
    owner: string,
    name: string,
    service: T,
    options: ServiceOptions = {},
    instanceId = owner,
  ): void {
    this.assertName(name);
    this.assertUnique(name);
    const scope = options.scope ?? ServiceScope.PLUGIN;
    if (scope === ServiceScope.TRANSIENT || scope === ServiceScope.REQUEST) {
      throw new ServiceAccessError('Transient and request services require provideFactory()', {
        serviceName: name,
      });
    }
    this.definitions.set(name, {
      name,
      owner,
      scope,
      permissions: options.permissions ?? [],
      internal: options.internal ?? false,
      value: service,
      initialized: true,
      instance: service,
      instanceId,
    });
  }

  public provideFactory<T>(
    owner: string,
    name: string,
    factory: ServiceFactory<T>,
    options: ServiceOptions = {},
    instanceId = owner,
  ): void {
    this.assertName(name);
    this.assertUnique(name);
    this.definitions.set(name, {
      name,
      owner,
      scope: options.scope ?? ServiceScope.PLUGIN,
      permissions: options.permissions ?? [],
      internal: options.internal ?? false,
      factory: factory as ServiceFactory<unknown>,
      initialized: false,
      instanceId,
    });
  }

  public resolve<T>(caller: string, name: string, request?: RequestContext, callerMetadata?: PluginMetadata): T {
    const definition = this.definitions.get(name);
    if (definition === undefined) {
      throw new ServiceNotFoundError(name);
    }
    this.assertAccess(caller, definition, callerMetadata);
    if (definition.scope === ServiceScope.REQUEST && request === undefined) {
      throw new ServiceAccessError(`Request service requires a request context: ${name}`, {
        caller,
        serviceName: name,
      });
    }

    if (
      definition.scope !== ServiceScope.TRANSIENT &&
      definition.scope !== ServiceScope.REQUEST &&
      definition.initialized
    ) {
      return definition.instance as T;
    }
    const requestCache = definition.scope === ServiceScope.REQUEST && request !== undefined
      ? this.requestInstances.get(request) ?? new Map<string, unknown>()
      : undefined;
    if (request !== undefined && requestCache !== undefined) {
      this.requestInstances.set(request, requestCache);
      if (requestCache.has(name)) {
        return requestCache.get(name) as T;
      }
    }
    if (definition.factory === undefined) {
      return definition.value as T;
    }
    const constructionKey = definition.scope === ServiceScope.REQUEST && request !== undefined
      ? `${request.id}:${name}`
      : name;
    if (this.constructing.has(constructionKey)) {
      throw new ServiceAccessError(`Circular service resolution detected: ${name}`, {
        serviceName: name,
      });
    }

    this.constructing.add(constructionKey);
    try {
      const factoryRequest = definition.scope === ServiceScope.REQUEST ? request : undefined;
      const resolver: ServiceResolver = {
        resolve: <R>(dependency: string): R =>
          this.resolve<R>(definition.owner, dependency, factoryRequest),
        has: (dependency: string): boolean => this.has(definition.owner, dependency),
      };
      const instance = definition.factory(resolver, factoryRequest);
      if (requestCache !== undefined) {
        requestCache.set(name, instance);
      } else if (definition.scope !== ServiceScope.TRANSIENT) {
        definition.instance = instance;
        definition.initialized = true;
      }
      return instance as T;
    } finally {
      this.constructing.delete(constructionKey);
    }
  }

  /** Internal host lookup for Core-bound capability services; bypasses caller permission checks. */
  public directValue(name: string): unknown {
    const definition = this.definitions.get(name);
    if (definition === undefined || !definition.initialized) {
      throw new ServiceNotFoundError(name);
    }
    return definition.instance ?? definition.value;
  }

  /** Read-only existence check that never invokes a service factory. */
  public hasDefinition(name: string): boolean {
    return this.definitions.has(name);
  }

  /** Metadata of a registered caller, used by scoped service views. */
  public getCallerMetadata(caller: string): PluginMetadata {
    return this.registry.get(caller).metadata;
  }

  public has(caller: string, name: string, callerMetadata?: PluginMetadata): boolean {
    const definition = this.definitions.get(name);
    if (definition === undefined) {
      return false;
    }
    try {
      this.assertAccess(caller, definition, callerMetadata);
      return true;
    } catch (error) {
      if (error instanceof ServiceAccessError) {
        return false;
      }
      throw error;
    }
  }

  public remove(caller: string, name: string): void {
    const definition = this.definitions.get(name);
    if (definition === undefined) {
      throw new ServiceNotFoundError(name);
    }
    if (caller !== CORE_SERVICE_OWNER && caller !== definition.owner) {
      throw new ServiceAccessError(`Plugin ${caller} cannot remove service ${name}`, {
        caller,
        serviceName: name,
      });
    }
    this.definitions.delete(name);
  }

  public list(caller: string): string[] {
    return [...this.definitions.values()]
      .filter((definition) => this.has(caller, definition.name))
      .map((definition) => definition.name)
      .sort();
  }

  public assertCanPromote(owner: string, services: readonly PromotedServiceDefinition[]): void {
    for (const service of services) {
      const existing = this.definitions.get(service.name);
      if (existing !== undefined && existing.owner !== owner) {
        throw new ServiceAccessError(`Candidate service conflicts with another owner: ${service.name}`, {
          owner,
          serviceName: service.name,
          existingOwner: existing.owner,
        });
      }
    }
  }

  public promoteServices(
    owner: string,
    instanceId: string,
    services: readonly PromotedServiceDefinition[],
  ): void {
    this.assertCanPromote(owner, services);
    const next = new Map(this.definitions);
    for (const [name, definition] of next) {
      if (definition.owner === owner) next.delete(name);
    }
    for (const service of services) {
      next.set(service.name, {
        name: service.name,
        owner,
        scope: service.scope,
        permissions: [...service.permissions],
        internal: service.internal,
        ...(service.value !== undefined ? { value: service.value, instance: service.value } : {}),
        ...(service.factory !== undefined ? { factory: service.factory } : {}),
        initialized: service.initialized,
        instanceId,
      });
    }
    this.definitions = next;
  }

  public clearInstance(instanceId: string): void {
    for (const [name, definition] of this.definitions) {
      if (definition.instanceId === instanceId) {
        this.definitions.delete(name);
      }
    }
  }

  public clear(owner: string): void {
    for (const [name, definition] of this.definitions) {
      if (definition.owner === owner) {
        this.definitions.delete(name);
      }
    }
  }

  private assertAccess(caller: string, definition: ServiceDefinition, callerMetadata?: PluginMetadata): void {
    if (definition.internal && caller !== definition.owner && caller !== CORE_SERVICE_OWNER) {
      throw new ServiceAccessError(`Service ${definition.name} is internal`, {
        caller,
        serviceName: definition.name,
      });
    }
    if (caller === CORE_SERVICE_OWNER || caller === definition.owner) {
      return;
    }
    const callerPlugin = this.registry.get(caller);
    if (definition.owner !== CORE_SERVICE_OWNER) {
      const ownerPlugin = this.registry.get(definition.owner);
      if (ownerPlugin.state !== PluginState.READY) {
        throw new ServiceAccessError(`Service owner is not ready: ${definition.owner}`, {
          caller,
          owner: definition.owner,
          serviceName: definition.name,
        });
      }
      if (!Object.hasOwn((callerMetadata ?? callerPlugin.metadata).dependencies, definition.owner)) {
        throw new ServiceAccessError(
          `Plugin ${caller} must declare dependency on ${definition.owner} to resolve ${definition.name}`,
          { caller, owner: definition.owner, serviceName: definition.name },
        );
      }
    }
    const missing = definition.permissions.filter(
      (permission) => !(callerMetadata ?? callerPlugin.metadata).permissions.includes(permission),
    );
    if (missing.length > 0) {
      throw new ServiceAccessError(`Plugin ${caller} lacks service permissions: ${missing.join(', ')}`, {
        caller,
        serviceName: definition.name,
        missingPermissions: missing,
      });
    }
  }

  private assertName(name: string): void {
    if (name.trim().length === 0) {
      throw new ServiceAccessError('Service name cannot be empty');
    }
  }

  private assertUnique(name: string): void {
    if (this.definitions.has(name)) {
      throw new DuplicateServiceError(name);
    }
  }
}
