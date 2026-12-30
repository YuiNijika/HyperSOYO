import type {
  DiscoveredPlugin,
  PluginDefinition,
  PluginSnapshot,
  RequestContext,
  RequestContextOptions,
} from '@hypersoyo/contracts';
import { ServiceScope } from '@hypersoyo/contracts';
import { DefaultEventBus, PluginEventBus } from '../events/event-bus.js';
import { FilePluginLoader } from '../plugin/file-plugin-loader.js';
import { DefaultPluginManager } from '../plugin/plugin-manager.js';
import type { PluginManagerOptions } from '../plugin/plugin-manager.js';
import { DefaultRouteManager, PluginRouteRegistry } from '../routing/route-manager.js';
import { DefaultRequestMetrics } from '../runtime/request-metrics.js';
import {
  BoundHttpFeatures,
  DefaultHttpFeatures,
} from '../runtime/http-features.js';
import { PluginRequestTracker } from '../runtime/request-tracker.js';
import { DefaultTelemetry } from '../runtime/telemetry.js';
import { createDefaultLogger } from '../runtime/logger.js';
import { RedactedLogger } from '../runtime/redacted-logger.js';
import { RedactedConfigService, type ConfigViewLike } from '../runtime/redacted-config-service.js';
import type { ServiceView } from '../container/service-container.js';
import { createIsolatedPluginDefinition, type IsolatedPluginOptions } from '../isolation/host-bridge.js';
import { PluginPackageManager } from '../plugin/package-manager.js';
import { resolve } from 'node:path';
import {
  HyperSOYOError,
  HyperSOYOErrorCode,
  type PackageUpdateOptions,
} from '@hypersoyo/contracts';

export interface CoreKernelOptions extends PluginManagerOptions {
  readonly routeManager?: DefaultRouteManager;
  readonly routePrefix?: string;
  readonly eventBus?: DefaultEventBus;
  readonly metrics?: DefaultRequestMetrics;
  readonly httpFeatures?: DefaultHttpFeatures;
  readonly requestTracker?: PluginRequestTracker;
  readonly packageManager?: PluginPackageManager;
  readonly packageStoreDirectory?: string;
  readonly packageTrustedKeys?: Readonly<Record<string, string>>;
  readonly requirePackageSignatures?: boolean;
  readonly telemetry?: DefaultTelemetry;
  readonly capabilityGrants?: Readonly<Record<string, readonly string[]>>;
}

export class CoreKernel {
  public readonly plugins: DefaultPluginManager;
  public readonly routes: DefaultRouteManager;
  public readonly events: DefaultEventBus;
  public readonly metrics: DefaultRequestMetrics;
  public readonly http: DefaultHttpFeatures;
  public readonly requests: PluginRequestTracker;
  public readonly packages: PluginPackageManager;
  public readonly telemetry: DefaultTelemetry;
  private readonly loader: FilePluginLoader;

  public constructor(options: CoreKernelOptions = {}) {
    this.loader = new FilePluginLoader();
    const {
      routeManager,
      routePrefix = '/api',
      eventBus,
      metrics,
      httpFeatures,
      requestTracker,
      packageManager,
      packageStoreDirectory,
      packageTrustedKeys,
      requirePackageSignatures,
      telemetry,
      capabilityGrants,
      ...managerOptions
    } = options;
    const safeLogger = new RedactedLogger(managerOptions.logger ?? createDefaultLogger());
    this.routes = routeManager ?? new DefaultRouteManager();
    this.events = eventBus ?? new DefaultEventBus(safeLogger);
    this.metrics = metrics ?? new DefaultRequestMetrics();
    this.http = httpFeatures ?? new DefaultHttpFeatures();
    this.requests = requestTracker ?? new PluginRequestTracker();
    this.telemetry = telemetry ?? new DefaultTelemetry();
    this.packages = packageManager ?? new PluginPackageManager(
      packageStoreDirectory ?? resolve(process.cwd(), '.hypersoyo', 'packages'),
      {
        ...(packageTrustedKeys !== undefined ? { trustedKeys: packageTrustedKeys } : {}),
        ...(requirePackageSignatures !== undefined ? { requireSignatures: requirePackageSignatures } : {}),
      },
    );
    const adapters = {
      ...managerOptions.adapters,
      defaultRouteManager: this.routes,
      routes:
        managerOptions.adapters?.routes ??
        ((pluginName: string, metadata: PluginDefinition['metadata'], instanceId: string) =>
          new PluginRouteRegistry(
            this.routes,
            pluginName,
            metadata.routes?.prefix ?? routePrefix,
            instanceId,
          )),
      events:
        managerOptions.adapters?.events ??
        ((pluginName: string, metadata: PluginDefinition['metadata'], instanceId: string) =>
          new PluginEventBus(this.events, pluginName, metadata.permissions, instanceId)),
      http:
        managerOptions.adapters?.http ??
        ((pluginName: string, _metadata, instanceId: string, assertActive: () => void, allowSecurityPhase: boolean) =>
          new BoundHttpFeatures(this.http, instanceId, assertActive, true, allowSecurityPhase, pluginName)),
    };
    const serviceViews: Readonly<Record<string, ServiceView>> = {
      'config.service': (service, metadata) =>
        metadata.permissions.includes('config.secrets')
          ? service
          : new RedactedConfigService(service as ConfigViewLike),
    };
    this.plugins = new DefaultPluginManager({
      ...managerOptions,
      logger: safeLogger,
      serviceViews: { ...serviceViews, ...managerOptions.serviceViews },
      packageManager: this.packages,
      telemetry: this.telemetry,
      adapters,
      requestTracker: this.requests,
      eventBus: this.events,
      httpFeatures: this.http,
      routePrefix,
      ...(capabilityGrants !== undefined ? { capabilityGrants } : {}),
    });
    this.plugins.provideCoreService('plugin.manager', this.plugins, {
      scope: ServiceScope.SINGLETON,
      permissions: ['system.manage'],
    });
    this.plugins.provideCoreService('route.manager', this.routes, {
      scope: ServiceScope.SINGLETON,
      permissions: ['system.manage'],
    });
    this.plugins.provideCoreService(
      'route.reader',
      { document: (pluginName?: string) => this.routes.document(pluginName) },
      { scope: ServiceScope.SINGLETON, permissions: ['route.read'] },
    );
    this.plugins.provideCoreService('request.metrics', this.metrics, {
      scope: ServiceScope.SINGLETON,
      permissions: ['system.manage'],
    });
  }

  public createRequestContext(
    options: Omit<RequestContextOptions, 'logger' | 'services'>,
  ): RequestContext {
    return this.plugins.createRequestContext(options);
  }

  public async discover(directory: string): Promise<DiscoveredPlugin[]> {
    return this.loader.discover(directory);
  }

  public async loadIsolated(directory: string, options: IsolatedPluginOptions = {}): Promise<void> {
    const definition = await createIsolatedPluginDefinition(directory, options);
    await this.register([definition]);
  }

  public async register(plugins: readonly PluginDefinition[]): Promise<void> {
    await this.plugins.register(plugins);
  }

  public async load(directories: readonly string[]): Promise<void> {
    await this.packages.initialize();
    const discovered = (await Promise.all(
      directories.map(async (directory) => this.loader.discover(directory)),
    )).flat();
    const definitions = await Promise.all(
      discovered.map(async (plugin) => {
        const activeDirectory = this.packages.activeDirectory(plugin.metadata.name);
        if (activeDirectory !== undefined && !(await this.packages.verifyActive(plugin.metadata.name))) {
          throw new HyperSOYOError(
            HyperSOYOErrorCode.PLUGIN_PACKAGE,
            `Active package failed at-rest integrity verification: ${plugin.metadata.name}`,
          );
        }
        return activeDirectory !== undefined
          ? this.packages.loadDefinition(activeDirectory, plugin.metadata.name)
          : this.loader.load(plugin);
      }),
    );
    for (const name of this.packages.activeNames()) {
      if (definitions.some((definition) => definition.metadata.name === name)) continue;
      const activeDirectory = this.packages.activeDirectory(name);
      if (activeDirectory !== undefined) {
        if (!(await this.packages.verifyActive(name))) {
          throw new HyperSOYOError(
            HyperSOYOErrorCode.PLUGIN_PACKAGE,
            `Active package failed at-rest integrity verification: ${name}`,
          );
        }
        definitions.push(await this.packages.loadDefinition(activeDirectory, name));
      }
    }
    await this.plugins.register(definitions);
  }

  public async installPackage(
    sourceDirectory: string,
    options: PackageUpdateOptions = {},
  ): Promise<PluginSnapshot> {
    return this.plugins.install(sourceDirectory, options);
  }

  public async shutdown(): Promise<void> {
    await this.plugins.shutdown();
  }
}

export function createCoreKernel(options: CoreKernelOptions = {}): CoreKernel {
  return new CoreKernel(options);
}
