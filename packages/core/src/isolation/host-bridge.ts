import { existsSync } from 'node:fs';
import type {
  HttpFeatureResponse,
  HyperPlugin,
  PluginDefinition,
  PluginContext,
  RouteDefinition,
  Unsubscribe,
} from '@hypersoyo/contracts';
import type { PluginContextImpl } from '../plugin/plugin-context.js';
import { FilePluginLoader } from '../plugin/file-plugin-loader.js';
import { RpcEndpoint } from './rpc.js';
import {
  ChildProcessTransport,
  WorkerThreadTransport,
} from './transport.js';
import type { WireRoute } from './wire.js';
import { fromWireResult, toWireRequest } from './wire.js';
import type { HttpFeatureRequest } from '@hypersoyo/contracts';

export type IsolationKind = 'worker' | 'process';

export interface IsolatedPluginOptions {
  readonly kind?: IsolationKind;
  readonly rpcTimeoutMs?: number;
  readonly entryPath?: string;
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
    const transport = kind === 'worker'
      ? new WorkerThreadTransport(entryPath)
      : new ChildProcessTransport(entryPath);
    const timeout = this.options.rpcTimeoutMs ?? 10_000;
    const rpc = new RpcEndpoint(transport, timeout, (error) => {
      const unexpected = !this.stopping;
      this.running = false;
      if (unexpected) hostContext.reportFailure(error);
    });
    this.rpc = rpc;
    this.running = true;

    rpc.on('host.routes.sync', async (params) => {
      const routes = (params as { routes: readonly WireRoute[] }).routes;
      const definitions: RouteDefinition[] = routes.map((route) => ({
        method: route.method,
        url: route.url,
        ...(route.schema !== undefined ? { schema: route.schema } : {}),
        ...(route.documentation !== undefined ? { documentation: route.documentation } : {}),
        ...(route.config !== undefined ? { config: route.config } : {}),
        handler: async (request) => {
          const result = await rpc.request(
            'worker.route.invoke',
            { id: route.id, request: toWireRequest(request) },
            timeout,
          );
          return fromWireResult(result);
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
      const { id, kind: handlerKind } = params as { id: string; kind: 'request' | 'send' };
      if (handlerKind === 'request') {
        hostContext.http.onRequest(async (request: HttpFeatureRequest) =>
          await rpc.request('worker.http.invoke', { id, request }, timeout) as HttpFeatureResponse | undefined,
        );
      } else {
        hostContext.http.onSend(async (request, response) => {
          const headers = await rpc.request('worker.http.invoke', {
            id,
            request,
            response: { statusCode: response.statusCode },
          }, timeout) as Record<string, string> | undefined;
          for (const [name, value] of Object.entries(headers ?? {})) response.setHeader(name, value);
        });
      }
      return undefined;
    });

    try {
      await rpc.request('worker.initialize', {
        pluginPath: this.pluginPath,
        metadata: structuredClone(this.metadata),
        config: structuredClone(hostContext.config),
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
