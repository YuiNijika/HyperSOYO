import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type {
  EventBus,
  EventEnvelope,
  EventHandler,
  HttpFeatureRegistry,
  HyperPlugin,
  PermissionService,
  PluginContext,
  PluginMetadata,
  RouteDefinition,
  RouteRegistry,
  ServiceContainer,
  ServiceFactory,
  ServiceOptions,
} from '@hypersoyo/contracts';
import {
  CapabilityUnavailableError,
  DuplicateServiceError,
  PermissionDeniedError,
  ServiceAccessError,
  ServiceNotFoundError,
  ServiceScope,
} from '@hypersoyo/contracts';
import type { RpcEndpoint } from './rpc.js';
import { createWorkerRequestContext, toWireRoute, toWireResult, type WireRouteRequest } from './wire.js';

interface LocalService {
  readonly scope: ServiceScope;
  readonly factory?: ServiceFactory<unknown>;
  value?: unknown;
  initialized: boolean;
}

class WorkerLocalServices implements ServiceContainer {
  private readonly entries = new Map<string, LocalService>();
  private readonly constructing = new Set<string>();

  public provide<T>(name: string, service: T, options: ServiceOptions = {}): void {
    if (this.entries.has(name)) throw new DuplicateServiceError(name);
    const scope = options.scope ?? ServiceScope.PLUGIN;
    if (scope === ServiceScope.REQUEST) throw new ServiceAccessError('Request-scoped factory services use provideFactory in isolated workers');
    this.entries.set(name, { scope, value: service, initialized: true });
  }

  public provideFactory<T>(name: string, factory: ServiceFactory<T>, options: ServiceOptions = {}): void {
    if (this.entries.has(name)) throw new DuplicateServiceError(name);
    this.entries.set(name, {
      scope: options.scope ?? ServiceScope.PLUGIN,
      factory: factory as ServiceFactory<unknown>,
      initialized: false,
    });
  }

  public resolve<T>(name: string): T {
    const entry = this.entries.get(name);
    if (entry === undefined) {
      throw new ServiceNotFoundError(`${name} (isolated context resolves local services; use RPC bridge for host services)`);
    }
    if (entry.scope !== ServiceScope.TRANSIENT && entry.initialized) return entry.value as T;
    if (entry.factory === undefined) return entry.value as T;
    if (this.constructing.has(name)) throw new ServiceAccessError(`Circular local service: ${name}`);
    this.constructing.add(name);
    try {
      const value = entry.factory({ resolve: (dep) => this.resolve(dep), has: (dep) => this.has(dep) });
      if (entry.scope !== ServiceScope.TRANSIENT) {
        entry.value = value;
        entry.initialized = true;
      }
      return value as T;
    } finally {
      this.constructing.delete(name);
    }
  }

  public has(name: string): boolean { return this.entries.has(name); }
  public remove(name: string): void { this.entries.delete(name); }
  public list(): string[] { return [...this.entries.keys()].sort(); }

  public async invoke(name: string, method: string, args: unknown[]): Promise<unknown> {
    const service = this.entries.get(name)?.value as Record<string, unknown> | undefined;
    const fn = service?.[method];
    if (typeof fn !== 'function') throw new Error(`Isolated service method is not callable: ${name}.${method}`);
    return structuredClone(await Reflect.apply(fn, service, args));
  }
}

interface SubscriptionEntry {
  readonly id: string;
  readonly event: string;
  readonly handler: EventHandler<unknown>;
  readonly once: boolean;
}

class WorkerProxyEvents implements EventBus {
  public constructor(
    private readonly rpc: RpcEndpoint,
    private readonly permissions: readonly string[],
    private readonly subscriptions: Map<string, SubscriptionEntry>,
  ) {}

  public async emit<T>(event: string, payload: T): Promise<void> {
    this.require('event.publish');
    await this.rpc.request('host.events.emit', { event, payload: structuredClone(payload) });
  }

  public on<T>(event: string, handler: EventHandler<T>): () => void {
    this.require('event.subscribe');
    return this.subscribe(event, handler, false);
  }

  public once<T>(event: string, handler: EventHandler<T>): () => void {
    this.require('event.subscribe');
    return this.subscribe(event, handler, true);
  }

  public off(event: string, handler?: EventHandler<unknown>): void {
    for (const entry of Array.from(this.subscriptions.values())) {
      if (entry.event === event && (handler === undefined || entry.handler === handler)) {
        this.removeLocal(entry.id);
      }
    }
  }

  public dispose(): void {
    for (const id of Array.from(this.subscriptions.keys())) this.removeLocal(id);
  }

  private subscribe<T>(event: string, handler: EventHandler<T>, once: boolean): () => void {
    const id = randomUUID();
    this.subscriptions.set(id, { id, event, handler: handler as EventHandler<unknown>, once });
    this.rpc.notify('host.events.subscribe', { id, event, once });
    return () => this.removeLocal(id);
  }

  private removeLocal(id: string): void {
    if (!this.subscriptions.delete(id)) return;
    this.rpc.notify('host.events.unsubscribe', { id });
  }

  private require(permission: string): void {
    if (!this.permissions.includes(permission)) throw new PermissionDeniedError('isolated', permission);
  }
}

class WorkerProxyContext implements PluginContext {
  public readonly services = new WorkerLocalServices();
  public readonly permissions: PermissionService;
  public readonly events: EventBus;
  public readonly routes: RouteRegistry;
  public readonly http: HttpFeatureRegistry;
  public readonly logger: PluginContext['logger'];
  public readonly plugin: PluginMetadata;
  public readonly config: Readonly<Record<string, unknown>>;
  private readonly disposers: Array<() => void | Promise<void>> = [];
  private disposed = false;

  public constructor(
    rpc: RpcEndpoint,
    metadata: PluginMetadata,
    config: Readonly<Record<string, unknown>>,
    readonly routeMap: Map<string, RouteDefinition>,
    subscriptions: Map<string, SubscriptionEntry>,
    httpHandlers: Map<string, { kind: 'request' | 'send'; handler: (...args: never[]) => unknown }>,
    onRouteChange: () => Promise<void>,
  ) {
    this.plugin = structuredClone(metadata);
    this.config = Object.freeze(structuredClone(config));
    this.permissions = {
      has: (permission) => metadata.permissions.includes(permission),
      require: (permission) => { if (!metadata.permissions.includes(permission)) throw new PermissionDeniedError(metadata.name, permission); },
      list: () => [...metadata.permissions],
    };
    this.logger = {
      debug: (message, logContext = {}) => rpc.notify('host.log', { level: 'debug', message, context: logContext }),
      info: (message, logContext = {}) => rpc.notify('host.log', { level: 'info', message, context: logContext }),
      warn: (message, logContext = {}) => rpc.notify('host.log', { level: 'warn', message, context: logContext }),
      error: (message, logContext = {}) => rpc.notify('host.log', { level: 'error', message, context: logContext }),
      child: (bindings) => ({
        debug: (message, context = {}) => rpc.notify('host.log', { level: 'debug', message, context: { ...bindings, ...context } }),
        info: (message, context = {}) => rpc.notify('host.log', { level: 'info', message, context: { ...bindings, ...context } }),
        warn: (message, context = {}) => rpc.notify('host.log', { level: 'warn', message, context: { ...bindings, ...context } }),
        error: (message, context = {}) => rpc.notify('host.log', { level: 'error', message, context: { ...bindings, ...context } }),
        child: (more) => this.logger.child({ ...bindings, ...more }),
      }),
    };
    this.events = new WorkerProxyEvents(rpc, metadata.permissions, subscriptions);
    this.routes = {
      register: async (routes) => {
        this.permissions.require('route.register');
        for (const route of routes) routeMap.set(randomUUID(), route);
        await onRouteChange();
      },
      unregister: async () => {
        this.permissions.require('route.register');
        routeMap.clear();
        await onRouteChange();
      },
      replace: async (routes) => {
        this.permissions.require('route.register');
        routeMap.clear();
        for (const route of routes) routeMap.set(randomUUID(), route);
        await onRouteChange();
      },
      use: async (middleware) => {
        // Plugin-level middleware is represented as wrapper routes only if explicitly composed by the plugin.
        void middleware;
        throw new CapabilityUnavailableError('worker context.routes.use', 'compose middleware on route definitions for isolated plugins');
      },
      list: () => [...routeMap.values()].map((route) => ({
        pluginName: metadata.name, method: route.method, url: route.url,
      })),
    };
    this.http = {
      onRequest: (handler) => {
        this.permissions.require('http.register');
        const id = randomUUID();
        httpHandlers.set(id, { kind: 'request', handler: handler as (...args: never[]) => unknown });
        rpc.notify('host.http.register', { id, kind: 'request' });
      },
      onSend: (handler) => {
        this.permissions.require('http.register');
        const id = randomUUID();
        httpHandlers.set(id, { kind: 'send', handler: handler as (...args: never[]) => unknown });
        rpc.notify('host.http.register', { id, kind: 'send' });
      },
    };
  }

  public get database(): PluginContext['database'] {
    throw new CapabilityUnavailableError('isolated context.database', 'a serializable database RPC adapter');
  }

  public async registerChild(): Promise<void> {
    throw new CapabilityUnavailableError('isolated registerChild', 'host-managed child plugin descriptors');
  }

  public getPlugin<T>(): T {
    throw new ServiceAccessError('Synchronous getPlugin is not available across process isolation; use services with local APIs');
  }

  public hasPlugin(): boolean { return false; }

  public onDispose(callback: () => void | Promise<void>): void {
    if (this.disposed) throw new Error('Worker proxy context is disposed');
    this.disposers.push(callback);
  }

  public async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    (this.events as WorkerProxyEvents).dispose();
    for (const dispose of this.disposers.splice(0).reverse()) await dispose();
  }
}

export function startWorkerRuntime(rpc: RpcEndpoint): void {
  let instance: HyperPlugin | undefined;
  let context: WorkerProxyContext | undefined;
  let finalized = false;
  const routeMap = new Map<string, RouteDefinition>();
  const subscriptions = new Map<string, SubscriptionEntry>();
  const httpHandlers = new Map<string, { kind: 'request' | 'send'; handler: (...args: never[]) => unknown }>();

  const syncRoutes = async (): Promise<void> => {
    const wire = [...routeMap.entries()].map(([id, route]) => toWireRoute(id, route));
    await rpc.request('host.routes.sync', { routes: wire });
  };

  rpc.on('worker.initialize', async (params) => {
    const options = params as { pluginPath: string; metadata: PluginMetadata; config: Record<string, unknown> };
    const url = `${pathToFileURL(options.pluginPath).href}?isolated=${randomUUID()}`;
    const moduleNamespace = (await import(url)) as Record<string, unknown>;
    const exported = moduleNamespace['default'];
    const loaded: unknown = typeof exported === 'function' ? new (exported as new () => unknown)() : exported;
    if (typeof loaded !== 'object' || loaded === null || !('register' in loaded) || typeof loaded.register !== 'function') {
      throw new TypeError('Isolated plugin default export must implement HyperPlugin');
    }
    instance = loaded as HyperPlugin;
    context = new WorkerProxyContext(rpc, options.metadata, options.config, routeMap, subscriptions, httpHandlers, syncRoutes);
    await instance.register(context);
    return { ready: true };
  });

  rpc.on('worker.lifecycle', async (params) => {
    const { hook } = params as { hook: 'bootstrap' | 'mount' | 'ready' | 'onEnable' };
    const candidate = instance as Record<string, (() => Promise<void> | void) | undefined> | undefined;
    await candidate?.[hook]?.call(instance);
    return undefined;
  });

  rpc.on('worker.route.invoke', async (params) => {
    if (context === undefined) throw new Error('Worker plugin is not initialized');
    const { id, request } = params as { id: string; request: WireRouteRequest };
    const route = routeMap.get(id);
    if (route === undefined) throw new Error(`Isolated route not found: ${id}`);
    const requestContext = createWorkerRequestContext(request.context, context.plugin.name, context.logger, context.services);
    const routeRequest = {
      params: request.params, query: request.query, body: request.body,
      headers: request.headers, context: requestContext,
    };
    const middleware = route.middleware ?? [];
    let index = -1;
    const run = async (position: number): Promise<unknown> => {
      if (position <= index) throw new Error('Middleware next() called more than once');
      index = position;
      const handler = middleware[position];
      if (handler !== undefined) return handler(routeRequest, () => run(position + 1));
      for (const pre of route.preHandler ?? []) await pre(routeRequest);
      return route.handler(routeRequest);
    };
    return toWireResult(await run(0));
  });

  rpc.on('worker.event.invoke', async (params) => {
    const { id, event } = params as { id: string; event: EventEnvelope<unknown> };
    const subscription = subscriptions.get(id);
    if (subscription !== undefined) {
      await subscription.handler(event);
      if (subscription.once) {
        subscriptions.delete(id);
        rpc.notify('host.events.unsubscribe', { id });
      }
    }
    return undefined;
  });

  rpc.on('worker.service.invoke', async (params) => {
    const { serviceName, method, args } = params as { serviceName: string; method: string; args: unknown[] };
    const container = context?.services as unknown as WorkerLocalServices;
    return container.invoke(serviceName, method, args);
  });

  rpc.on('worker.http.invoke', async (params) => {
    const { id, request, response } = params as {
      id: string;
      request: Parameters<Parameters<HttpFeatureRegistry['onRequest']>[0]>[0];
      response?: { statusCode: number };
    };
    const entry = httpHandlers.get(id);
    if (entry === undefined) return undefined;
    if (entry.kind === 'request') return entry.handler(request as never);
    const headers: Record<string, string> = {};
    await entry.handler(request as never, { statusCode: response?.statusCode ?? 200, setHeader: (name: string, value: string) => { headers[name] = value; } } as never);
    return headers;
  });

  rpc.on('worker.finalize', async (params) => {
    if (finalized) return undefined;
    finalized = true;
    const mode = (params as { mode: 'disable' | 'dispose' }).mode;
    if (mode === 'disable' && instance !== undefined) await instance.onDisable?.();
    if (instance !== undefined) await instance.dispose?.();
    await context?.dispose();
    return undefined;
  });
}
