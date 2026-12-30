import type {
  RequestContext,
  RouteDefinition,
  RouteInfo,
  RouteMiddleware,
  RouteRegistry,
  ServiceContainer,
  ServiceFactory,
  ServiceOptions,
  ServiceResolver,
} from '@hypersoyo/contracts';
import {
  DuplicateServiceError,
  RouteRegistrationError,
  ServiceAccessError,
  ServiceScope,
} from '@hypersoyo/contracts';
import type { BoundServiceContainer, ContextServiceContainer, PromotedServiceDefinition } from '../container/service-container.js';

export class StagedRouteRegistry implements RouteRegistry {
  private stagedRoutes: RouteDefinition[] = [];
  private stagedMiddleware: RouteMiddleware[] = [];
  private live?: RouteRegistry;

  public constructor(
    private readonly pluginName: string,
    private readonly prefix: string,
  ) {
    if (!prefix.startsWith('/') || prefix.includes('?') || prefix.includes('#')) {
      throw new RouteRegistrationError(`Invalid route prefix: ${prefix}`, { pluginName });
    }
  }

  public async register(routes: readonly RouteDefinition[]): Promise<void> {
    if (this.live !== undefined) return this.live.register(routes);
    for (const route of this.applyPrefix(routes)) {
      if (this.stagedRoutes.some((item) => item.method === route.method && item.url === route.url)) {
        throw new RouteRegistrationError(`Duplicate candidate route: ${route.method} ${route.url}`, { pluginName: this.pluginName });
      }
      this.stagedRoutes.push(route);
    }
  }

  public async unregister(): Promise<void> {
    if (this.live !== undefined) return this.live.unregister();
    this.stagedRoutes = [];
    this.stagedMiddleware = [];
  }

  public async replace(routes: readonly RouteDefinition[]): Promise<void> {
    if (this.live !== undefined) return this.live.replace(routes);
    this.stagedRoutes = this.applyPrefix(routes);
  }

  public async use(middleware: readonly RouteMiddleware[]): Promise<void> {
    if (this.live !== undefined) return this.live.use(middleware);
    this.stagedMiddleware.push(...middleware);
  }

  public list(): RouteInfo[] {
    if (this.live !== undefined) return this.live.list();
    return this.stagedRoutes.map((route) => ({ pluginName: this.pluginName, method: route.method, url: route.url }));
  }

  public currentRoutes(): readonly RouteDefinition[] {
    return this.stagedRoutes;
  }

  public currentMiddleware(): readonly RouteMiddleware[] {
    return this.stagedMiddleware;
  }

  public promote(live: RouteRegistry): void {
    this.live = live;
  }

  private applyPrefix(routes: readonly RouteDefinition[]): RouteDefinition[] {
    const prefix = this.prefix === '/' ? '' : this.prefix.replace(/\/$/, '');
    return routes.map((route) => {
      if (!route.url.startsWith('/')) {
        throw new RouteRegistrationError(`Candidate route URL must start with '/': ${route.url}`, {
          pluginName: this.pluginName,
        });
      }
      return { ...route, url: `${prefix}${route.url}` };
    });
  }
}

interface CandidateService {
  readonly name: string;
  readonly scope: ServiceScope;
  readonly permissions: readonly string[];
  readonly internal: boolean;
  readonly factory?: ServiceFactory<unknown>;
  value?: unknown;
  initialized: boolean;
}

export class CandidateServiceContainer implements ContextServiceContainer {
  private readonly definitions = new Map<string, CandidateService>();
  private readonly constructing = new Set<string>();
  private readonly requestInstances = new WeakMap<RequestContext, Map<string, unknown>>();
  private promoted?: BoundServiceContainer;

  public constructor(private readonly fallback: ServiceContainer) {}

  public provide<T>(name: string, service: T, options: ServiceOptions = {}): void {
    if (this.promoted !== undefined) return this.promoted.provide(name, service, options);
    const scope = options.scope ?? ServiceScope.PLUGIN;
    if (scope === ServiceScope.TRANSIENT || scope === ServiceScope.REQUEST) {
      throw new ServiceAccessError('Transient and request services require provideFactory()');
    }
    if (this.definitions.has(name)) throw new DuplicateServiceError(name);
    this.definitions.set(name, {
      name,
      scope,
      permissions: options.permissions ?? [],
      internal: options.internal ?? false,
      value: service,
      initialized: true,
    });
  }

  public provideFactory<T>(name: string, factory: ServiceFactory<T>, options: ServiceOptions = {}): void {
    if (this.promoted !== undefined) return this.promoted.provideFactory(name, factory, options);
    if (this.definitions.has(name)) throw new DuplicateServiceError(name);
    this.definitions.set(name, {
      name,
      scope: options.scope ?? ServiceScope.PLUGIN,
      permissions: options.permissions ?? [],
      internal: options.internal ?? false,
      factory: factory as ServiceFactory<unknown>,
      initialized: false,
    });
  }

  public resolve<T>(name: string): T {
    if (this.promoted !== undefined) return this.promoted.resolve<T>(name);
    return this.resolveLocal<T>(name);
  }

  public has(name: string): boolean {
    if (this.promoted !== undefined) return this.promoted.has(name);
    return this.definitions.has(name) || this.fallback.has(name);
  }

  public hasDefinition(name: string): boolean {
    if (this.promoted !== undefined) return this.promoted.hasDefinition(name);
    const fallback = this.fallback as ServiceContainer & { hasDefinition?: (value: string) => boolean };
    return this.definitions.has(name) || fallback.hasDefinition?.(name) === true;
  }

  public remove(name: string): void {
    if (this.promoted !== undefined) return this.promoted.remove(name);
    this.definitions.delete(name);
  }

  public list(): string[] {
    if (this.promoted !== undefined) return this.promoted.list();
    return [...new Set([...this.definitions.keys(), ...this.fallback.list()])].sort();
  }

  public forRequest(request: RequestContext): ServiceResolver {
    if (this.promoted !== undefined) return this.promoted.forRequest(request);
    return {
      resolve: <T>(name: string): T => this.resolveForRequest<T>(name, request),
      has: (name: string): boolean => this.has(name),
    };
  }

  public exportDefinitions(): readonly PromotedServiceDefinition[] {
    return [...this.definitions.values()].map((entry) => ({
      name: entry.name,
      scope: entry.scope,
      permissions: entry.permissions,
      internal: entry.internal,
      ...(entry.initialized ? { value: entry.value, initialized: true } : { initialized: false }),
      ...(entry.factory !== undefined ? { factory: entry.factory } : {}),
    }));
  }

  public promote(target: BoundServiceContainer): void {
    this.promoted = target;
  }

  public clearLocal(): void {
    this.definitions.clear();
  }

  private resolveLocal<T>(name: string): T {
    const definition = this.definitions.get(name);
    if (definition === undefined) return this.fallback.resolve<T>(name);
    return this.construct<T>(definition, undefined, <R>(dependency: string) => this.resolveLocal<R>(dependency));
  }

  private resolveForRequest<T>(name: string, request: RequestContext): T {
    const definition = this.definitions.get(name);
    if (definition === undefined) {
      const target = this.fallback as ServiceContainer & { forRequest?: (value: RequestContext) => ServiceResolver };
      return target.forRequest !== undefined ? target.forRequest(request).resolve<T>(name) : target.resolve<T>(name);
    }
    let cache = this.requestInstances.get(request);
    if (cache === undefined) {
      cache = new Map();
      this.requestInstances.set(request, cache);
    }
    if (definition.scope === ServiceScope.REQUEST && cache.has(name)) return cache.get(name) as T;
    const instance = this.construct<T>(definition, request, <R>(dependency: string) => this.resolveForRequest<R>(dependency, request));
    if (definition.scope === ServiceScope.REQUEST) cache.set(name, instance);
    return instance;
  }

  private construct<T>(
    definition: CandidateService,
    request: RequestContext | undefined,
    resolve: <R>(name: string) => R,
  ): T {
    if (definition.scope === ServiceScope.REQUEST && request === undefined) {
      throw new ServiceAccessError(`Request service requires a request: ${definition.name}`);
    }
    if (definition.scope !== ServiceScope.TRANSIENT && definition.scope !== ServiceScope.REQUEST && definition.initialized) {
      return definition.value as T;
    }
    if (definition.factory === undefined) return definition.value as T;
    if (this.constructing.has(definition.name)) {
      throw new ServiceAccessError(`Circular candidate service: ${definition.name}`);
    }
    this.constructing.add(definition.name);
    try {
      const resolver: ServiceResolver = { resolve, has: (dependency) => this.has(dependency) };
      const instance = definition.factory(resolver, request);
      if (definition.scope !== ServiceScope.TRANSIENT) {
        definition.value = instance;
        definition.initialized = true;
      }
      return instance as T;
    } finally {
      this.constructing.delete(definition.name);
    }
  }
}
