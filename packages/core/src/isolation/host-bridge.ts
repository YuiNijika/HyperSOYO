import { existsSync } from 'node:fs';
import type { ResourceLimits } from 'node:worker_threads';
import type {
  DatabaseConnection,
  DatabaseParameters,
  HttpFeatureResponse,
  HyperPlugin,
  PluginDefinition,
  PluginContext,
  RouteDefinition,
  Unsubscribe,
} from '@hypersoyo/contracts';
import {
  ServiceAccessError,
  ServiceNotFoundError,
} from '@hypersoyo/contracts';
import type { PluginContextImpl } from '../plugin/plugin-context.js';
import { FilePluginLoader } from '../plugin/file-plugin-loader.js';
import { RpcEndpoint } from './rpc.js';
import {
  ChildProcessTransport,
  WorkerThreadTransport,
  type TransportSandboxOptions,
} from './transport.js';
import type { WireDatabaseConnection, WireDatabaseInfo, WireRoute } from './wire.js';
import { fromWireResult, toWireRequest } from './wire.js';
import type { HttpFeatureRequest } from '@hypersoyo/contracts';

export type IsolationKind = 'worker' | 'process';

export type IsolationDatabaseAccess = Readonly<Record<string, 'read' | 'write'>>;

export interface IsolationSandboxOptions {
  /** Explicit environment variables handed to the isolated runtime. */
  readonly env?: Readonly<Record<string, string>>;
  /** Names copied from the host environment before applying env. */
  readonly envAllowlist?: readonly string[];
  /** Working directory for process isolation only. */
  readonly cwd?: string;
  /** Lower-privilege OS user for process isolation only, requires host privileges. */
  readonly uid?: number;
  /** Lower-privilege OS group for process isolation only, requires host privileges. */
  readonly gid?: number;
  /** Worker thread resource limits; ignored options are rejected for process isolation. */
  readonly resourceLimits?: ResourceLimits;
  /** Shorthand heap cap: Worker maxOldGenerationSizeMb or child --max-old-space-size. */
  readonly maxOldSpaceSizeMb?: number;
}

export interface IsolatedPluginOptions {
  readonly kind?: IsolationKind;
  readonly rpcTimeoutMs?: number;
  readonly entryPath?: string;
  readonly sandbox?: IsolationSandboxOptions;
  /** Per-connection database access granted to the isolated plugin; omitted connections stay unreachable. */
  readonly database?: IsolationDatabaseAccess;
  /** Explicit host services exposed over the RPC bridge; defaults to none (deny by default). */
  readonly bridgeServices?: readonly string[];
}

/** Core management services are never exposed across the isolation RPC boundary. */
const CORE_BRIDGE_DENYLIST: ReadonlySet<string> = new Set([
  'plugin.manager',
  'route.manager',
  'route.reader',
  'request.metrics',
]);

function assertSandboxOptions(
  kind: IsolationKind,
  sandbox: IsolationSandboxOptions | undefined,
): TransportSandboxOptions {
  if (sandbox === undefined) return {};
  if (sandbox.uid !== undefined || sandbox.gid !== undefined || sandbox.cwd !== undefined) {
    if (kind !== 'process') {
      throw new TypeError('sandbox cwd, uid and gid are only supported by process isolation');
    }
  }
  if (sandbox.resourceLimits !== undefined && kind !== 'worker') {
    throw new TypeError('sandbox resourceLimits is only supported by worker isolation');
  }
  for (const field of ['uid', 'gid'] as const) {
    const value = sandbox[field];
    if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
      throw new TypeError(`sandbox ${field} must be a non-negative integer`);
    }
  }
  if (sandbox.maxOldSpaceSizeMb !== undefined && (!Number.isInteger(sandbox.maxOldSpaceSizeMb) || sandbox.maxOldSpaceSizeMb <= 0)) {
    throw new TypeError('sandbox maxOldSpaceSizeMb must be a positive integer');
  }
  if (sandbox.cwd !== undefined && (typeof sandbox.cwd !== 'string' || sandbox.cwd.trim() === '')) {
    throw new TypeError('sandbox cwd must be a non-empty string');
  }
  let env: Record<string, string> | undefined;
  if (sandbox.envAllowlist !== undefined) {
    env = {};
    for (const name of sandbox.envAllowlist) {
      if (typeof name !== 'string' || name.trim() === '') {
        throw new TypeError('sandbox envAllowlist entries must be non-empty strings');
      }
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
  }
  if (sandbox.env !== undefined) {
    env ??= {};
    for (const [name, value] of Object.entries(sandbox.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new TypeError(`sandbox env contains an invalid variable name: ${name}`);
      }
      if (typeof value !== 'string') {
        throw new TypeError(`sandbox env value for ${name} must be a string`);
      }
      env[name] = value;
    }
  }
  return {
    ...(env !== undefined ? { env } : {}),
    ...(sandbox.cwd !== undefined ? { cwd: sandbox.cwd } : {}),
    ...(sandbox.uid !== undefined ? { uid: sandbox.uid } : {}),
    ...(sandbox.gid !== undefined ? { gid: sandbox.gid } : {}),
    ...(sandbox.resourceLimits !== undefined ? { resourceLimits: sandbox.resourceLimits } : {}),
    ...(sandbox.maxOldSpaceSizeMb !== undefined ? { maxOldSpaceSizeMb: sandbox.maxOldSpaceSizeMb } : {}),
  };
}

function resolveWireDatabase(
  hostContext: PluginContextImpl,
  access: IsolationDatabaseAccess | undefined,
): WireDatabaseInfo {
  if (access === undefined) return { connections: {} };
  const connections: Record<string, WireDatabaseConnection> = {};
  for (const [name, level] of Object.entries(access)) {
    if (name.trim() === '') throw new TypeError('database connection name cannot be empty');
    if (level !== 'read' && level !== 'write') {
      throw new TypeError(`Invalid database access level for ${name}: ${String(level)}`);
    }
    const connection = hostContext.database.connection(name);
    connections[name] = { driver: connection.driver, access: level };
  }
  return { connections };
}

function collectServiceMethods(service: unknown): string[] {
  if (service === null || (typeof service !== 'object' && typeof service !== 'function')) return [];
  const methods = new Set<string>();
  let current: object | null = service as object;
  while (current !== null && current !== Object.prototype) {
    for (const key of Object.getOwnPropertyNames(current)) {
      if (key === 'constructor' || key === 'then' || methods.has(key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (descriptor !== undefined && typeof descriptor.value === 'function') methods.add(key);
    }
    current = Object.getPrototypeOf(current) as object | null;
  }
  return [...methods].sort();
}

function readServiceName(params: unknown): string {
  const value = (params as { service?: unknown }).service;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ServiceAccessError('Bridge service name must be a non-empty string');
  }
  return value;
}

function readString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ServiceAccessError(`Database bridge ${field} must be a non-empty string`);
  }
  return value;
}

function readParameters(value: unknown): DatabaseParameters {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ServiceAccessError('Database bridge params must be an array');
  return value as DatabaseParameters;
}

function readRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ServiceAccessError(`Database bridge ${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function defaultIsolationEntryPath(): string {
  const candidates = [
    new URL('./isolation-entry.js', import.meta.url),
    new URL('../../dist/isolation-entry.js', import.meta.url),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate.pathname.startsWith('/') && /^\/[A-Za-z]:/.test(candidate.pathname)
      ? candidate.pathname.slice(1).replace(/\//g, '\\')
      : candidate.pathname;
  }
  throw new Error('Isolation entry is not built. Run pnpm build before loading isolated plugins.');
}

export class IsolatedPluginBridge implements HyperPlugin {
  private rpc: RpcEndpoint | undefined;
  private context: PluginContextImpl | undefined;
  private running = false;
  private stopping = false;
  private workerInitialized = false;
  private hostRoutesSynced = false;
  private readonly unsubscribers = new Map<string, Unsubscribe>();
  private options: IsolatedPluginOptions;
  private readonly pluginPath: string;
  private readonly metadata: PluginDefinition['metadata'];

  public constructor(
    pluginPath: string,
    metadata: PluginDefinition['metadata'],
    options: IsolatedPluginOptions = {},
  ) {
    this.pluginPath = pluginPath;
    this.metadata = structuredClone(metadata);
    this.options = options;
  }

  public async register(context: PluginContext): Promise<void> {
    await this.terminate();
    const hostContext = context as PluginContextImpl;
    this.context = hostContext;
    this.hostRoutesSynced = false;
    this.workerInitialized = false;
    this.stopping = false;
    const kind = this.options.kind ?? 'worker';
    const entryPath = this.options.entryPath ?? defaultIsolationEntryPath();
    const sandbox = assertSandboxOptions(kind, this.options.sandbox);
    const databaseInfo = resolveWireDatabase(hostContext, this.options.database);
    const transport = kind === 'worker'
      ? new WorkerThreadTransport(entryPath, sandbox)
      : new ChildProcessTransport(entryPath, sandbox);
    const timeout = this.options.rpcTimeoutMs ?? 10_000;
    const rpc = new RpcEndpoint(transport, timeout, (error) => {
      const unexpected = !this.stopping;
      this.running = false;
      if (unexpected) hostContext.reportFailure(error);
    }, (error) => {
      hostContext.logger.error('Isolated notification failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    this.rpc = rpc;
    this.running = true;

    const databaseAccess = this.options.database ?? {};
    const requireDatabaseAccess = (connectionName: string, level: 'read' | 'write'): void => {
      if (!Object.hasOwn(databaseAccess, connectionName)) {
        throw new ServiceAccessError(`Isolated plugin has no database access to connection: ${connectionName}`);
      }
      if (level === 'write' && databaseAccess[connectionName] !== 'write') {
        throw new ServiceAccessError(`Isolated plugin has read-only access to database connection: ${connectionName}`);
      }
    };

    rpc.on('host.routes.sync', async (params) => {
      const routes = (params as { routes: readonly WireRoute[] }).routes;
      const definitions: RouteDefinition[] = routes.map((route) => ({
        method: route.method,
        url: route.url,
        ...(route.schema !== undefined ? { schema: route.schema } : {}),
        ...(route.documentation !== undefined ? { documentation: route.documentation } : {}),
        ...(route.config !== undefined ? { config: route.config } : {}),
        handler: async (request) => {
          const requestId = request.context.id;
          const signal = request.context.signal;
          const notifyAbort = (): void => {
            rpc.notify('worker.request.abort', { requestId });
          };
          if (signal.aborted) notifyAbort();
          else signal.addEventListener('abort', notifyAbort, { once: true });
          try {
            const result = await rpc.request(
              'worker.route.invoke',
              { id: route.id, request: toWireRequest(request) },
              timeout,
            );
            return fromWireResult(result);
          } finally {
            signal.removeEventListener('abort', notifyAbort);
          }
        },
      }));
      if (!this.hostRoutesSynced) {
        this.hostRoutesSynced = true;
        await hostContext.routes.register(definitions);
      } else {
        await hostContext.routes.replace(definitions);
      }
      return undefined;
    });

    const bridgeAllowlist = new Set(this.options.bridgeServices ?? []);
    const assertBridgeAllowed = (serviceName: string): void => {
      if (CORE_BRIDGE_DENYLIST.has(serviceName) || !bridgeAllowlist.has(serviceName)) {
        throw new ServiceAccessError(`Isolated plugin bridge cannot access host service: ${serviceName}`, {
          serviceName,
        });
      }
    };
    const precheckBridgeService = (serviceName: string): void => {
      hostContext.assertActive();
      if (!hostContext.services.hasDefinition(serviceName)) {
        throw new ServiceNotFoundError(serviceName);
      }
      assertBridgeAllowed(serviceName);
    };

    rpc.on('host.bridge.resolve', (params) => {
      const serviceName = readServiceName(params);
      precheckBridgeService(serviceName);
      const service = hostContext.services.resolve<unknown>(serviceName);
      return { methods: collectServiceMethods(service) };
    });

    rpc.on('host.bridge.invoke', async (params) => {
      const payload = params as { service?: unknown; method?: unknown; args?: unknown };
      const serviceName = readServiceName(params);
      precheckBridgeService(serviceName);
      const method = payload.method;
      if (typeof method !== 'string' || method === '' || method === 'then' || method === 'constructor') {
        throw new ServiceAccessError(`Invalid bridge method on service ${serviceName}: ${String(method)}`);
      }
      const args = payload.args === undefined ? [] : payload.args;
      if (!Array.isArray(args)) throw new ServiceAccessError('Bridge arguments must be an array');
      hostContext.assertActive();
      const instance = hostContext.services.resolve<unknown>(serviceName);
      if (instance === null || (typeof instance !== 'object' && typeof instance !== 'function')) {
        throw new ServiceAccessError(`Service ${serviceName} does not expose callable methods`);
      }
      const candidate = (instance as Record<string, unknown>)[method];
      if (typeof candidate !== 'function' || !collectServiceMethods(instance).includes(method)) {
        throw new ServiceAccessError(`Service ${serviceName} has no exposed method ${method}`);
      }
      return await Reflect.apply(candidate, instance, args as unknown[]);
    });

    rpc.on('host.bridge.has', (params) => {
      const serviceName = readServiceName(params);
      if (CORE_BRIDGE_DENYLIST.has(serviceName) || !bridgeAllowlist.has(serviceName)) return false;
      return hostContext.services.has(serviceName);
    });

    rpc.on('host.bridge.list', () => hostContext.services.list().filter((serviceName) =>
      bridgeAllowlist.has(serviceName) && !CORE_BRIDGE_DENYLIST.has(serviceName),
    ));

    rpc.on('host.database.call', async (params) => {
      const payload = params as {
        op?: unknown;
        connection?: unknown;
        sql?: unknown;
        params?: unknown;
        collection?: unknown;
        filter?: unknown;
        limit?: unknown;
        document?: unknown;
        update?: unknown;
      };
      const op = payload.op;
      if (typeof op !== 'string') throw new ServiceAccessError('Invalid database bridge operation');
      hostContext.assertActive();
      const database = hostContext.database;
      if (op === 'health') {
        const health = await database.health();
        return Object.fromEntries(
          Object.entries(health).filter(([name]) => Object.hasOwn(databaseAccess, name)),
        );
      }
      const connectionName = readString(payload.connection, 'connection');
      requireDatabaseAccess(connectionName, 'read');
      if (op === 'migrations') return database.migrations(connectionName);
      const connection: DatabaseConnection = database.connection(connectionName);
      if (op === 'query' || op === 'execute') {
        if (op === 'execute') requireDatabaseAccess(connectionName, 'write');
        const sql = readString(payload.sql, 'sql');
        const parameters = readParameters(payload.params);
        if (connection.driver === 'mongodb') {
          throw new ServiceAccessError(`Connection ${connectionName} is MongoDB and has no SQL methods`);
        }
        return op === 'query'
          ? connection.query(sql, parameters)
          : connection.execute(sql, parameters);
      }
      if (connection.driver !== 'mongodb') {
        throw new ServiceAccessError(`Connection ${connectionName} is SQL and has no MongoDB collection methods`);
      }
      const collectionName = readString(payload.collection, 'collection');
      const collection = connection.collection(collectionName);
      switch (op) {
        case 'mongo.findOne':
          return collection.findOne(payload.filter === undefined ? {} : readRecord(payload.filter, 'filter'));
        case 'mongo.findMany': {
          const limit = payload.limit;
          if (limit !== undefined && (!Number.isInteger(limit) || (limit as number) < 0)) {
            throw new ServiceAccessError('Database bridge limit must be a non-negative integer');
          }
          return collection.findMany(
            payload.filter === undefined ? {} : readRecord(payload.filter, 'filter'),
            limit as number | undefined,
          );
        }
        case 'mongo.count':
          return collection.count(payload.filter === undefined ? {} : readRecord(payload.filter, 'filter'));
        case 'mongo.insertOne':
          requireDatabaseAccess(connectionName, 'write');
          return collection.insertOne(readRecord(payload.document, 'document'));
        case 'mongo.updateOne':
          requireDatabaseAccess(connectionName, 'write');
          return collection.updateOne(
            readRecord(payload.filter, 'filter'),
            readRecord(payload.update, 'update'),
          );
        case 'mongo.deleteOne':
          requireDatabaseAccess(connectionName, 'write');
          return collection.deleteOne(readRecord(payload.filter, 'filter'));
        default:
          throw new ServiceAccessError(`Unknown database bridge operation: ${op}`);
      }
    });

    rpc.on('host.events.subscribe', (params) => {
      const { id, event, once } = params as { id: string; event: string; once: boolean };
      const handler = async (envelope: unknown): Promise<void> => {
        await rpc.request('worker.event.invoke', { id, event: structuredClone(envelope) }, timeout);
      };
      const unsubscribe = once ? hostContext.events.once(event, handler) : hostContext.events.on(event, handler);
      this.unsubscribers.set(id, unsubscribe);
      return undefined;
    });

    rpc.on('host.events.unsubscribe', (params) => {
      const id = (params as { id: string }).id;
      this.unsubscribers.get(id)?.();
      this.unsubscribers.delete(id);
      return undefined;
    });

    rpc.on('host.events.emit', async (params) => {
      const { event, payload } = params as { event: string; payload: unknown };
      await hostContext.events.emit(event, payload);
      return undefined;
    });

    rpc.on('host.log', (params) => {
      const log = params as { level: 'debug' | 'info' | 'warn' | 'error'; message: string; context?: Record<string, unknown> };
      hostContext.logger[log.level](log.message, log.context);
      return undefined;
    });

    rpc.on('host.http.register', (params) => {
      const { id, kind: handlerKind, priority, phase } = params as {
        id: string;
        kind: 'request' | 'send';
        priority?: number;
        phase?: 'security';
      };
      const options = {
        ...(priority !== undefined ? { priority } : {}),
        ...(phase !== undefined ? { phase } : {}),
      };
      if (handlerKind === 'request') {
        hostContext.http.onRequest(
          async (request: HttpFeatureRequest) =>
            await rpc.request('worker.http.invoke', { id, request }, timeout) as HttpFeatureResponse | undefined,
          options,
        );
      } else {
        hostContext.http.onSend(async (request, response) => {
          const headers = await rpc.request('worker.http.invoke', {
            id,
            request,
            response: { statusCode: response.statusCode },
          }, timeout) as Record<string, string> | undefined;
          for (const [name, value] of Object.entries(headers ?? {})) response.setHeader(name, value);
        }, options);
      }
      return undefined;
    });

    try {
      await rpc.request('worker.initialize', {
        pluginPath: this.pluginPath,
        metadata: structuredClone(this.metadata),
        config: structuredClone(hostContext.config),
        database: databaseInfo,
      }, timeout);
      this.workerInitialized = true;
    } catch (error) {
      this.stopping = true;
      await this.terminate();
      throw error;
    }
  }

  public async bootstrap(): Promise<void> { await this.forward('bootstrap'); }
  public async mount(): Promise<void> { await this.forward('mount'); }
  public async ready(): Promise<void> { await this.forward('ready'); }

  public async onEnable(): Promise<void> {
    if (this.workerInitialized) await this.forward('onEnable');
  }

  public async onDisable(): Promise<void> {
    if (this.running && this.workerInitialized && this.rpc !== undefined) {
      this.stopping = true;
      await this.rpc.request('worker.finalize', { mode: 'disable' }, Math.min(this.options.rpcTimeoutMs ?? 10_000, 5000))
        .catch((error: unknown) => this.context?.logger.warn('Isolated onDisable failed', { error: String(error) }));
    }
    await this.terminate();
  }

  public async dispose(): Promise<void> {
    if (this.running && this.workerInitialized && this.rpc !== undefined) {
      this.stopping = true;
      await this.rpc.request('worker.finalize', { mode: 'dispose' }, 3000)
        .catch(() => undefined);
    }
    await this.terminate();
  }

  private async forward(hook: 'bootstrap' | 'mount' | 'ready' | 'onEnable'): Promise<void> {
    if (!this.running || this.rpc === undefined || !this.workerInitialized) return;
    await this.rpc.request('worker.lifecycle', { hook }, this.options.rpcTimeoutMs ?? 10_000);
  }

  private async terminate(): Promise<void> {
    const rpc = this.rpc;
    this.stopping = true;
    this.running = false;
    this.workerInitialized = false;
    this.rpc = undefined;
    for (const unsubscribe of this.unsubscribers.values()) unsubscribe();
    this.unsubscribers.clear();
    if (rpc !== undefined) await rpc.dispose();
  }
}

export async function createIsolatedPluginDefinition(
  directory: string,
  options: IsolatedPluginOptions = {},
): Promise<PluginDefinition> {
  const discovered = await new FilePluginLoader().discover(directory);
  const plugin = discovered[0];
  if (plugin === undefined) throw new Error(`No plugin.json found in isolated plugin directory: ${directory}`);
  const create = (): IsolatedPluginBridge => new IsolatedPluginBridge(plugin.entryPath, plugin.metadata, options);
  return {
    metadata: structuredClone(plugin.metadata),
    instance: create(),
    instanceFactory: async () => create(),
  };
}
