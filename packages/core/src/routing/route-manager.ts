import type {
  HttpMethod,
  RouteDefinition,
  RouteInfo,
  RouteDocument,
  RouteManager,
  RouteRegistry,
  RouteMiddleware,
} from '@hypersoyo/contracts';
import {
  HyperSOYOError,
  HyperSOYOErrorCode,
  RouteConflictError,
  RouteRegistrationError,
} from '@hypersoyo/contracts';
import Router from 'find-my-way';

type RouterInstance = Router.Instance<Router.HTTPVersion.V1>;
const noopHandler: Router.Handler<Router.HTTPVersion.V1> = () => undefined;
const HTTP_METHODS = new Set<HttpMethod>([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'HEAD',
]);

interface StoredRoute {
  readonly pluginName: string;
  readonly definition: RouteDefinition;
}

export interface RouteMatch extends StoredRoute {
  readonly params: Readonly<Record<string, string>>;
}

export class DefaultRouteManager implements RouteManager {
  private routes = new Map<string, readonly RouteDefinition[]>();
  private routeInstances = new Map<string, string>();
  private pluginMiddleware = new Map<string, readonly RouteMiddleware[]>();
  private router: RouterInstance = Router({
    allowUnsafeRegex: false,
    caseSensitive: true,
    ignoreTrailingSlash: true,
    ignoreDuplicateSlashes: true,
  });

  public async register(
    pluginName: string,
    routes: readonly RouteDefinition[],
  ): Promise<void> {
    return this.registerInstance(pluginName, pluginName, routes);
  }

  public async registerInstance(
    pluginName: string,
    instanceId: string,
    routes: readonly RouteDefinition[],
  ): Promise<void> {
    if (this.routes.has(pluginName)) {
      throw new RouteRegistrationError(`Routes already registered for plugin: ${pluginName}`, {
        pluginName,
      });
    }
    const next = new Map(this.routes);
    next.set(pluginName, this.validateRoutes(pluginName, routes));
    this.commit(next);
    this.routeInstances.set(pluginName, instanceId);
  }

  public async unregister(pluginName: string): Promise<void> {
    await this.removePluginRoutes(pluginName);
  }

  public async unregisterInstance(instanceId: string): Promise<void> {
    for (const [pluginName, ownerId] of this.routeInstances) {
      if (ownerId === instanceId) {
        await this.removePluginRoutes(pluginName);
      }
    }
  }

  private async removePluginRoutes(pluginName: string): Promise<void> {
    if (!this.routes.has(pluginName)) {
      return;
    }
    const next = new Map(this.routes);
    next.delete(pluginName);
    this.commit(next);
    this.pluginMiddleware.delete(pluginName);
    this.routeInstances.delete(pluginName);
  }

  public async use(pluginName: string, middleware: readonly RouteMiddleware[]): Promise<void> {
    return this.useInstance(pluginName, pluginName, middleware);
  }

  public async useInstance(
    pluginName: string,
    instanceId: string,
    middleware: readonly RouteMiddleware[],
  ): Promise<void> {
    if (this.routeInstances.get(pluginName) !== instanceId && this.routeInstances.has(pluginName)) {
      return;
    }
    if (middleware.some((handler) => typeof handler !== 'function')) {
      throw new RouteRegistrationError(`Invalid middleware for plugin: ${pluginName}`, {
        pluginName,
      });
    }
    this.pluginMiddleware.set(pluginName, Object.freeze([
      ...(this.pluginMiddleware.get(pluginName) ?? []),
      ...middleware,
    ]));
  }

  public middleware(pluginName: string): readonly RouteMiddleware[] {
    return Object.freeze([...(this.pluginMiddleware.get(pluginName) ?? [])]);
  }

  public async replace(pluginName: string, routes: readonly RouteDefinition[]): Promise<void> {
    return this.replaceInstance(pluginName, pluginName, routes);
  }

  public async replaceInstance(
    pluginName: string,
    instanceId: string,
    routes: readonly RouteDefinition[],
  ): Promise<void> {
    const current = this.routeInstances.get(pluginName);
    if (current !== undefined && current !== instanceId) {
      return;
    }
    const next = new Map(this.routes);
    next.set(pluginName, this.validateRoutes(pluginName, routes));
    this.commit(next);
    this.routeInstances.set(pluginName, instanceId);
  }

  public validateInstanceReplacement(pluginName: string, routes: readonly RouteDefinition[]): void {
    const next = new Map(this.routes);
    next.set(pluginName, this.validateRoutes(pluginName, routes));
    this.buildRouter(next);
  }

  public activateInstance(
    pluginName: string,
    instanceId: string,
    routes: readonly RouteDefinition[],
    middleware: readonly RouteMiddleware[],
  ): void {
    if (middleware.some((handler) => typeof handler !== 'function')) {
      throw new RouteRegistrationError(`Invalid middleware for plugin: ${pluginName}`, { pluginName });
    }
    const next = new Map(this.routes);
    next.set(pluginName, this.validateRoutes(pluginName, routes));
    const candidateRouter = this.buildRouter(next);
    const nextMiddleware = new Map(this.pluginMiddleware);
    nextMiddleware.set(pluginName, Object.freeze([...middleware]));
    this.routes = next;
    this.router = candidateRouter;
    this.routeInstances.set(pluginName, instanceId);
    this.pluginMiddleware = nextMiddleware;
  }

  public list(pluginName?: string): RouteInfo[] {
    return [...this.routes.entries()]
      .filter(([owner]) => pluginName === undefined || owner === pluginName)
      .flatMap(([owner, definitions]) =>
        definitions.map((definition) => ({
          pluginName: owner,
          method: definition.method,
          url: definition.url,
        })),
      )
      .sort((left, right) =>
        `${left.pluginName}:${left.method}:${left.url}`.localeCompare(
          `${right.pluginName}:${right.method}:${right.url}`,
        ),
      );
  }

  public document(pluginName?: string): RouteDocument[] {
    return [...this.routes.entries()]
      .filter(([owner]) => pluginName === undefined || owner === pluginName)
      .flatMap(([owner, definitions]) =>
        definitions.map((definition) => ({
          pluginName: owner,
          method: definition.method,
          url: definition.url,
          ...(definition.schema !== undefined ? { schema: structuredClone(definition.schema) } : {}),
          ...(definition.documentation !== undefined
            ? { documentation: structuredClone(definition.documentation) }
            : {}),
        })),
      );
  }

  public match(method: HttpMethod, path: string): RouteMatch | undefined {
    const result = this.router.find(method, path);
    if (result === null) {
      return undefined;
    }
    const stored = result.store as StoredRoute;
    const params = Object.fromEntries(
      Object.entries(result.params).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    );
    return { ...stored, params };
  }

  private commit(next: Map<string, readonly RouteDefinition[]>): void {
    const candidate = this.buildRouter(next);
    this.routes = next;
    this.router = candidate;
  }

  private buildRouter(routes: ReadonlyMap<string, readonly RouteDefinition[]>): RouterInstance {
    const candidate = Router({
      allowUnsafeRegex: false,
      caseSensitive: true,
      ignoreTrailingSlash: true,
      ignoreDuplicateSlashes: true,
    });
    const identities = new Set<string>();
    for (const [pluginName, definitions] of routes) {
      for (const definition of definitions) {
        const identity = `${definition.method} ${definition.url}`;
        if (identities.has(identity)) {
          throw new RouteConflictError(`Route conflict: ${identity}`, {
            pluginName,
            method: definition.method,
            url: definition.url,
          });
        }
        identities.add(identity);
        try {
          candidate.on(definition.method, definition.url, noopHandler, {
            pluginName,
            definition,
          } satisfies StoredRoute);
        } catch (error) {
          throw new RouteConflictError(`Route conflict: ${identity}`, {
            pluginName,
            method: definition.method,
            url: definition.url,
            cause: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    candidate.compile();
    return candidate;
  }

  private validateRoutes(
    pluginName: string,
    routes: readonly RouteDefinition[],
  ): readonly RouteDefinition[] {
    for (const route of routes) {
      if (!HTTP_METHODS.has(route.method)) {
        throw new RouteRegistrationError(`Unsupported HTTP method: ${String(route.method)}`, {
          pluginName,
          method: route.method,
        });
      }
      if (!route.url.startsWith('/') || route.url.includes('?') || route.url.includes('#')) {
        throw new RouteRegistrationError(`Invalid route URL: ${route.url}`, {
          pluginName,
          url: route.url,
        });
      }
      if (typeof route.handler !== 'function') {
        throw new RouteRegistrationError(`Route handler must be a function: ${route.url}`, {
          pluginName,
          url: route.url,
        });
      }
      for (const [label, list] of [
        ['preHandler', route.preHandler],
        ['middleware', route.middleware],
      ] as const) {
        if (list !== undefined && (!Array.isArray(list) || list.some((item) => typeof item !== 'function'))) {
          throw new RouteRegistrationError(`Route ${label} must be functions: ${route.url}`, {
            pluginName,
            url: route.url,
          });
        }
      }
    }
    return Object.freeze([...routes]);
  }
}

export class PluginRouteRegistry implements RouteRegistry {
  public constructor(
    private readonly manager: DefaultRouteManager,
    private readonly pluginName: string,
    private readonly prefix: string,
    private readonly instanceId: string = pluginName,
  ) {
    if (!prefix.startsWith('/') || prefix.includes('?') || prefix.includes('#')) {
      throw new HyperSOYOError(
        HyperSOYOErrorCode.ROUTE_REGISTRATION,
        `Invalid route prefix: ${prefix}`,
        { details: { pluginName, prefix } },
      );
    }
  }

  public async register(routes: readonly RouteDefinition[]): Promise<void> {
    await this.manager.registerInstance(this.pluginName, this.instanceId, this.applyPrefix(routes));
  }

  public async unregister(): Promise<void> {
    await this.manager.unregisterInstance(this.instanceId);
  }

  public async replace(routes: readonly RouteDefinition[]): Promise<void> {
    await this.manager.replaceInstance(this.pluginName, this.instanceId, this.applyPrefix(routes));
  }

  public async use(middleware: readonly RouteMiddleware[]): Promise<void> {
    await this.manager.useInstance(this.pluginName, this.instanceId, middleware);
  }

  public list(): RouteInfo[] {
    return this.manager.list(this.pluginName);
  }

  private applyPrefix(routes: readonly RouteDefinition[]): RouteDefinition[] {
    const prefix = this.prefix === '/' ? '' : this.prefix.replace(/\/$/, '');
    return routes.map((route) => {
      if (!route.url.startsWith('/')) {
        throw new RouteRegistrationError(`Plugin route URL must start with '/': ${route.url}`, {
          pluginName: this.pluginName,
          url: route.url,
        });
      }
      return { ...route, url: `${prefix}${route.url}` };
    });
  }
}
