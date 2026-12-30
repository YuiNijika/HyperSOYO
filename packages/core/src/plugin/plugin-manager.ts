import type {
  DatabaseService,
  DatabaseServiceProvider,
  DependencyResolver,
  Logger,
  LifecycleManager,
  LifecycleOperationOptions,
  PluginConfig,
  PluginDefinition,
  PluginManager,
  PluginSnapshot,
  ServiceOptions,
  RequestContext,
  RequestContextOptions,
  ReloadOptions,
  PackageUpdateOptions,
  PackageBundle,
  PackageBundleInstallOptions,
  TelemetryController,
} from '@hypersoyo/contracts';
import {
  DependencyResolutionError,
  DuplicatePluginError,
  HyperSOYOError,
  HyperSOYOErrorCode,
  InvalidPluginStateError,
  PluginBatchInitializationError,
  PluginInitializationError,
  PluginState,
  ServiceAccessError,
  CapabilityUnavailableError,
  PermissionDeniedError,
} from '@hypersoyo/contracts';
import {
  CORE_SERVICE_OWNER,
  DefaultServiceContainer,
  type ServiceView,
} from '../container/service-container.js';
import { DefaultDependencyResolver } from '../dependency/dependency-resolver.js';
import { DefaultLifecycleManager } from '../lifecycle/lifecycle-manager.js';
import { DefaultEventBus, PluginEventBus } from '../events/event-bus.js';
import {
  BoundHttpFeatures,
  DefaultHttpFeatures,
} from '../runtime/http-features.js';
import {
  CandidateServiceContainer,
  StagedRouteRegistry,
} from './reload-staging.js';
import {
  BoundServiceContainer,
} from '../container/service-container.js';
import { createDefaultLogger } from '../runtime/logger.js';
import { PluginContextImpl } from './plugin-context.js';
import type { PluginCapabilityAdapters, PluginContextHost } from './plugin-context.js';
import type { PluginRecord } from './plugin-record.js';
import { randomUUID } from 'node:crypto';
import { satisfies, validRange } from 'semver';
import { join as joinPath } from 'node:path';
import { PluginRegistry } from './plugin-registry.js';
import { DefaultRequestContext } from '../routing/request-context.js';
import { PluginRequestTracker } from '../runtime/request-tracker.js';
import { RuntimeStateStore } from '../runtime/runtime-state-store.js';
import type { PluginPackageManager } from './package-manager.js';
import { materializePackageBundle } from './bundle.js';
import { immutableMetadata } from './immutable.js';
import { AsyncLocalStorage } from 'node:async_hooks';

export interface PluginManagerOptions {
  readonly logger?: Logger;
  readonly config?: Readonly<Record<string, PluginConfig>>;
  readonly adapters?: PluginCapabilityAdapters;
  readonly requestTracker?: PluginRequestTracker;
  readonly drainTimeoutMs?: number;
  readonly shutdownDrainTimeoutMs?: number;
  readonly protectedPlugins?: readonly string[];
  readonly runtimeStatePath?: string;
  readonly runtimeStateStore?: RuntimeStateStore;
  readonly eventBus?: DefaultEventBus;
  readonly httpFeatures?: DefaultHttpFeatures;
  readonly routePrefix?: string;
  readonly packageManager?: PluginPackageManager;
  readonly telemetry?: TelemetryController;
  /**
   * Host-side capability grants by plugin name. Privileged permissions such as
   * `system.manage` are never inferred from a plugin's own manifest; they must be
   * granted explicitly by the host.
   */
  readonly capabilityGrants?: Readonly<Record<string, readonly string[]>>;
  /** Caller-scoped service views applied on resolve, keyed by service name. */
  readonly serviceViews?: Readonly<Record<string, ServiceView>>;
}

/** Permissions that grant host-level control and can never be self-declared by a plugin. */
const PRIVILEGED_CAPABILITIES: ReadonlySet<string> = new Set([
  'system.manage',
  'http.security',
  'config.secrets',
]);

export class DefaultPluginManager implements PluginManager, PluginContextHost {
  private readonly registry: PluginRegistry;
  private readonly resolver: DependencyResolver;
  private readonly lifecycle: LifecycleManager;
  private readonly services: DefaultServiceContainer;
  private readonly logger: Logger;
  private readonly config: Readonly<Record<string, PluginConfig>>;
  private readonly adapters: PluginCapabilityAdapters;
  private readonly requestTracker: PluginRequestTracker;
  private readonly drainTimeoutMs: number;
  private readonly shutdownDrainTimeoutMs: number;
  private readonly protectedPlugins: ReadonlySet<string>;
  private readonly disableOperations = new Map<string, Promise<readonly unknown[]>>();
  private readonly runtimeState?: RuntimeStateStore;
  private readonly eventBus: DefaultEventBus | undefined;
  private readonly httpFeatures: DefaultHttpFeatures | undefined;
  private readonly defaultRoutePrefix: string;
  private readonly reloadOperations = new Map<string, Promise<PluginSnapshot>>();
  private readonly packageManager: PluginPackageManager | undefined;
  private readonly telemetry: TelemetryController | undefined;
  private readonly operationQueues = new Map<string, Promise<void>>();
  private readonly capabilityGrants: Readonly<Record<string, readonly string[]>>;
  private readonly serviceViews: Readonly<Record<string, ServiceView>>;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | undefined;
  private readonly activeRegistrations = new Set<Promise<void>>();
  private readonly operationScope = new AsyncLocalStorage<string>();
  private readonly globalScope = new AsyncLocalStorage<boolean>();
  private globalQueue: Promise<void> | undefined;

  public constructor(options: PluginManagerOptions = {}) {
    this.registry = new PluginRegistry();
    this.resolver = new DefaultDependencyResolver();
    this.lifecycle = new DefaultLifecycleManager(this.registry);
    this.services = new DefaultServiceContainer(this.registry);
    this.logger = options.logger ?? createDefaultLogger();
    this.config = options.config ?? {};
    this.adapters = options.adapters ?? {};
    this.requestTracker = options.requestTracker ?? new PluginRequestTracker();
    this.drainTimeoutMs = options.drainTimeoutMs ?? 5000;
    this.shutdownDrainTimeoutMs = options.shutdownDrainTimeoutMs ?? 1000;
    this.protectedPlugins = new Set(options.protectedPlugins ?? ['manager']);
    const store = options.runtimeStateStore ??
      (options.runtimeStatePath !== undefined ? new RuntimeStateStore(options.runtimeStatePath) : undefined);
    if (store !== undefined) {
      this.runtimeState = store;
    }
    this.eventBus = options.eventBus;
    this.httpFeatures = options.httpFeatures;
    this.defaultRoutePrefix = options.routePrefix ?? '/api';
    this.packageManager = options.packageManager;
    this.telemetry = options.telemetry;
    this.capabilityGrants = options.capabilityGrants ?? {};
    this.serviceViews = options.serviceViews ?? {};
  }

  /** Reject self-declared privileged permissions; only host grants can authorize them. */
  private assertPermittedCapabilities(pluginName: string, permissions: readonly string[]): void {
    const granted = new Set(this.capabilityGrants[pluginName] ?? []);
    for (const permission of permissions) {
      if (PRIVILEGED_CAPABILITIES.has(permission) && !granted.has(permission)) {
        throw new PermissionDeniedError(pluginName, permission);
      }
    }
  }

  /** @internal Core capabilities remain subject to the caller's manifest permissions. */
  public provideCoreService<T>(name: string, service: T, options: ServiceOptions = {}): void {
    this.services.provide(CORE_SERVICE_OWNER, name, service, options);
  }

  public createRequestContext(
    options: Omit<RequestContextOptions, 'logger' | 'services'>,
  ): RequestContext {
    const record = this.registry.get(options.plugin);
    if (record.state !== PluginState.READY || record.context === undefined) {
      throw new InvalidPluginStateError(options.plugin, record.state, PluginState.READY);
    }
    const context = record.context;
    return new DefaultRequestContext(
      options,
      context.logger,
      (request) => context.services.forRequest(request),
    );
  }

  public register(plugins: readonly PluginDefinition[]): Promise<void> {
    if (this.shuttingDown) return Promise.reject(new HyperSOYOError(HyperSOYOErrorCode.INVALID_PLUGIN_STATE, 'Plugin manager is shutting down'));
    const operation = this.performRegister(plugins);
    this.activeRegistrations.add(operation);
    const clean = (): void => { this.activeRegistrations.delete(operation); };
    void operation.then(clean, clean);
    return operation;
  }

  private async performRegister(plugins: readonly PluginDefinition[]): Promise<void> {
    await this.runtimeState?.load();
    const incomingNames = new Set<string>();
    for (const plugin of plugins) {
      const name = plugin.metadata.name;
      if (incomingNames.has(name)) throw new DuplicatePluginError(name);
      if (this.registry.has(name) && this.registry.get(name).state !== PluginState.DISPOSED) {
        throw new DuplicatePluginError(name);
      }
      this.assertPermittedCapabilities(name, plugin.metadata.permissions);
      incomingNames.add(name);
    }
    const graphNodes = [
      ...this.registry.list()
        .filter((record) => !incomingNames.has(record.metadata.name) && record.state !== PluginState.DISPOSED)
        .map((record) => ({
          metadata: record.metadata,
          ...(record.parent !== undefined ? { parent: record.parent } : {}),
        })),
      ...plugins.map((plugin) => ({
        metadata: plugin.metadata,
        ...(plugin.parent !== undefined ? { parent: plugin.parent } : {}),
      })),
    ];
    const order = this.resolver.resolve(graphNodes);
    this.assertDeclaredChildren(plugins);

    for (const plugin of plugins) {
      this.attachTelemetryIfSupported(plugin.instance);
      this.registry.add(plugin);
    }
    const errors: unknown[] = [];
    for (const name of order) {
      const record = this.registry.get(name);
      if (record.state !== PluginState.DISCOVERED) {
        continue;
      }
      try {
        await this.initialize(name, false);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new PluginBatchInitializationError(errors);
    }
  }

  public enable(pluginName: string): Promise<void> {
    return this.runGlobal(() => this.enqueueOperation(pluginName, () => this.performEnable(pluginName)));
  }

  private async performEnable(pluginName: string): Promise<void> {
    const record = this.registry.get(pluginName);
    if (record.state === PluginState.READY) return;
    if (record.state === PluginState.FAILED) {
      await this.performRetryGuarded(pluginName);
      await this.persistEnabled(pluginName, true);
      return;
    }
    if (record.state !== PluginState.DISABLED) {
      throw new InvalidPluginStateError(pluginName, record.state, PluginState.RESOLVING);
    }
    await this.initialize(pluginName, true);
    await this.persistEnabled(pluginName, true);
  }

  public retry(pluginName: string): Promise<void> {
    return this.runGlobal(() => this.enqueueOperation(pluginName, () => this.performRetryGuarded(pluginName)));
  }

  private async performRetryGuarded(pluginName: string): Promise<void> {
    const record = this.registry.get(pluginName);
    if (record.state !== PluginState.FAILED) {
      throw new InvalidPluginStateError(pluginName, record.state, PluginState.RESOLVING);
    }
    if (record.initialization !== undefined) {
      return record.initialization;
    }
    const operation = this.performRetry(record).finally(() => {
      delete record.initialization;
    });
    record.initialization = operation;
    return operation;
  }

  private async performRetry(record: PluginRecord): Promise<void> {
    this.assertNoExternalDependents(record, new Set([record.metadata.name]));
    const nextInstance = await record.instanceFactory();
    if (nextInstance === record.instance) {
      throw new HyperSOYOError(
        HyperSOYOErrorCode.PLUGIN_LOAD,
        `Plugin ${record.metadata.name} retry requires an instanceFactory that returns a new instance`,
      );
    }
    this.lifecycle.transition(record.metadata.name, PluginState.RESOLVING);
    record.instance = nextInstance;
    record.instanceId = randomUUID();
    record.generation += 1;
    delete record.context;
    record.disposeCalled = false;
    await this.performInitialization(record, true, true);
  }

  public async installBundle(
    bundle: PackageBundle,
    options: PackageBundleInstallOptions = {},
  ): Promise<PluginSnapshot> {
    if (this.packageManager === undefined) {
      throw new CapabilityUnavailableError('bundle upload install', 'CoreKernel packageManager');
    }
    const incomingRoot = joinPath(this.packageManager.getStoreDirectory(), 'uploads');
    const materialized = await materializePackageBundle(bundle, incomingRoot, options);
    try {
      return await this.install(materialized.directory, {
        ...(bundle.signature !== undefined ? { signature: bundle.signature } : {}),
        ...(bundle.keyId !== undefined ? { keyId: bundle.keyId } : {}),
      });
    } finally {
      await materialized.cleanup();
    }
  }

  public async install(
    sourceDirectory: string,
    options: PackageUpdateOptions = {},
  ): Promise<PluginSnapshot> {
    if (this.packageManager === undefined) {
      throw new CapabilityUnavailableError('plugin package install', 'CoreKernel packageManager');
    }
    // Only read plugin.json before verification. Never import package code until hash/signature checks pass.
    const packageManager = this.packageManager;
    return this.runGlobal(async () => {
      const inspected = await packageManager.inspectManifest(sourceDirectory);
      return this.enqueueOperation(inspected.name, () => this.performInstall(sourceDirectory, inspected.name, options));
    });
  }

  private async performInstall(
    sourceDirectory: string,
    pluginName: string,
    options: PackageUpdateOptions,
  ): Promise<PluginSnapshot> {
    const packageManager = this.packageManager!;
    if (this.registry.has(pluginName)) throw new DuplicatePluginError(pluginName);
    const prepared = await packageManager.prepare(sourceDirectory, {
      expectedName: pluginName,
      ...(options.expectedSha256 !== undefined ? { expectedSha256: options.expectedSha256 } : {}),
      ...(options.signature !== undefined ? { signature: options.signature } : {}),
      ...(options.keyId !== undefined ? { keyId: options.keyId } : {}),
    });
    let definition: import('@hypersoyo/contracts').PluginDefinition | undefined;
    try {
      definition = await packageManager.loadDefinition(prepared.directory, pluginName);
      await this.register([definition]);
    } catch (error) {
      if (this.registry.has(pluginName) && definition !== undefined && this.registry.get(pluginName).instance === definition.instance) {
        await this.removeInternal(pluginName, { force: true }).catch(() => undefined);
      }
      await packageManager.discard(prepared);
      throw error;
    }
    try {
      await packageManager.activate(prepared);
    } catch (error) {
      throw new HyperSOYOError(
        HyperSOYOErrorCode.PLUGIN_PACKAGE,
        `Package ${prepared.version} is running, but package index persistence failed`,
        { cause: error, details: { activeVersion: prepared.version } },
      );
    }
    return this.get(pluginName);
  }

  public update(
    pluginName: string,
    sourceDirectory: string,
    options: PackageUpdateOptions = {},
  ): Promise<PluginSnapshot> {
    return this.runGlobal(() =>
      this.enqueueOperation(pluginName, () => this.performUpdate(pluginName, sourceDirectory, options)),
    );
  }

  private async performUpdate(
    pluginName: string,
    sourceDirectory: string,
    options: PackageUpdateOptions,
  ): Promise<PluginSnapshot> {
    const record = this.registry.get(pluginName);
    this.assertReloadable(record);
    if (this.packageManager === undefined) {
      throw new CapabilityUnavailableError('plugin package update', 'CoreKernel packageManager');
    }
    const prepared = await this.packageManager.prepare(sourceDirectory, {
      expectedName: pluginName,
      currentVersion: record.metadata.version,
      ...(options.allowSameVersion !== undefined ? { allowSameVersion: options.allowSameVersion } : {}),
      ...(options.expectedSha256 !== undefined ? { expectedSha256: options.expectedSha256 } : {}),
      ...(options.signature !== undefined ? { signature: options.signature } : {}),
      ...(options.keyId !== undefined ? { keyId: options.keyId } : {}),
    });
    let definition: import('@hypersoyo/contracts').PluginDefinition;
    try {
      definition = await this.packageManager.loadDefinition(prepared.directory, pluginName);
    } catch (error) {
      await this.packageManager.discard(prepared);
      throw error;
    }
    let snapshot: PluginSnapshot;
    try {
      snapshot = await this.performReload(pluginName, {
        ...(definition.instanceFactory !== undefined ? { instanceFactory: definition.instanceFactory } : {}),
        metadata: definition.metadata,
        directory: prepared.directory,
      });
    } catch (error) {
      await this.packageManager.discard(prepared);
      throw error;
    }
    try {
      await this.packageManager.activate(prepared);
    } catch (error) {
      throw new HyperSOYOError(
        HyperSOYOErrorCode.PLUGIN_PACKAGE,
        `Package ${prepared.version} is active in runtime, but package index persistence failed`,
        { cause: error, details: { activeVersion: prepared.version } },
      );
    }
    return snapshot;
  }

  public reload(pluginName: string, options: ReloadOptions = {}): Promise<PluginSnapshot> {
    return this.runGlobal(() => {
      const existing = this.reloadOperations.get(pluginName);
      if (existing !== undefined) return existing;
      const operation = this.enqueueOperation(pluginName, () => this.performReload(pluginName, options)).finally(() => {
        if (this.reloadOperations.get(pluginName) === operation) this.reloadOperations.delete(pluginName);
      });
      this.reloadOperations.set(pluginName, operation);
      return operation;
    });
  }

  private async performReload(pluginName: string, options: ReloadOptions): Promise<PluginSnapshot> {
    const record = this.registry.get(pluginName);
    this.assertReloadable(record);
    if (this.eventBus === undefined || this.httpFeatures === undefined || this.adapters.routes === undefined) {
      throw new CapabilityUnavailableError('reload', 'CoreKernel event, HTTP feature, and route adapters');
    }

    const nextInstance = await (options.instanceFactory ?? record.instanceFactory)();
    nextInstance.prepareReloadCandidate?.();
    if (nextInstance === record.instance) {
      throw new HyperSOYOError(
        HyperSOYOErrorCode.PLUGIN_LOAD,
        `Plugin ${pluginName} reload requires an instanceFactory that returns a new instance`,
      );
    }
    const candidateMetadata = immutableMetadata(options.metadata ?? record.metadata);
    this.assertPermittedCapabilities(pluginName, candidateMetadata.permissions);
    const candidate: PluginRecord = {
      metadata: candidateMetadata,
      instance: nextInstance,
      instanceId: randomUUID(),
      instanceFactory: options.instanceFactory !== undefined
        ? async () => options.instanceFactory!()
        : record.instanceFactory,
      state: PluginState.DISCOVERED,
      generation: record.generation + 1,
      disposeCalled: false,
      ...((options.directory ?? record.directory) !== undefined
        ? { directory: options.directory ?? record.directory! }
        : {}),
      ...(record.parent !== undefined ? { parent: record.parent } : {}),
    };
    const candidateLifecycle = new DefaultLifecycleManager({ get: () => candidate });
    const stagedRoutes = new StagedRouteRegistry(
      pluginName,
      candidate.metadata.routes?.prefix ?? this.defaultRoutePrefix,
    );
    let candidateContext: PluginContextImpl | undefined;
    const assertCandidateActive = (): void => candidateContext?.assertActive();
    const fallbackServices = new BoundServiceContainer(
      this.services,
      pluginName,
      assertCandidateActive,
      candidate.instanceId,
      candidate.metadata,
      this.serviceViews,
    );
    const stagedServices = new CandidateServiceContainer(fallbackServices);
    const candidateEvents = new PluginEventBus(
      this.eventBus,
      pluginName,
      candidate.metadata.permissions,
      candidate.instanceId,
      false,
    );
    const candidateHttp = new BoundHttpFeatures(
      this.httpFeatures,
      candidate.instanceId,
      assertCandidateActive,
      false,
    );
    const candidateAdapters: PluginCapabilityAdapters = {
      routes: () => stagedRoutes,
      events: () => candidateEvents,
      http: () => candidateHttp,
    };
    const candidateHost: PluginContextHost = {
      reportFailure: (name, error, instanceId) => this.reportFailure(name, error, instanceId),
    registerChild: async () => {
        throw new DependencyResolutionError('Reload candidate cannot register child plugins during 5B');
      },
      getPlugin: (caller, name) => this.getPlugin(caller, name),
      hasPlugin: (caller, name) => this.hasPlugin(caller, name),
      getDatabaseService: (name, assertActive) => this.getDatabaseService(name, assertActive),
    };
    this.attachTelemetryIfSupported(candidate.instance);
    candidateContext = new PluginContextImpl(
      candidate.metadata,
      this.services,
      this.logger,
      Object.hasOwn(this.config, pluginName) ? this.config[pluginName] ?? {} : {},
      candidate.instanceId,
      candidateHost,
      candidateAdapters,
      stagedServices,
    );
    const context = candidateContext;
    let candidateCleaned = false;
    let candidateEnabled = false;
    const cleanupOnce = async (): Promise<void> => {
      if (candidateCleaned) return;
      candidateCleaned = true;
      await this.cleanupCandidate(
        candidate,
        context,
        stagedServices,
        candidateEvents,
        candidateHttp,
        candidateEnabled,
      );
    };

    try {
      candidateLifecycle.transition(pluginName, PluginState.RESOLVING);
      this.assertDependenciesReady(candidate);
      candidateLifecycle.transition(pluginName, PluginState.REGISTERING);
      await candidate.instance.register(context);
      candidateLifecycle.transition(pluginName, PluginState.BOOTSTRAPPING);
      await candidate.instance.bootstrap?.();
      candidateLifecycle.transition(pluginName, PluginState.MOUNTING);
      await candidate.instance.mount?.();
      await candidate.instance.ready?.();
      await candidate.instance.onEnable?.();
      candidateEnabled = true;
      candidateLifecycle.transition(pluginName, PluginState.READY);
    } catch (error) {
      if (candidate.state !== PluginState.FAILED) candidateLifecycle.transition(pluginName, PluginState.FAILED);
      await cleanupOnce();
      throw new PluginInitializationError(pluginName, error);
    }

    let swapped = false;
    try {
      this.routesPreflight(pluginName, stagedRoutes.currentRoutes());
      this.services.assertCanPromote(pluginName, stagedServices.exportDefinitions());
      this.lifecycle.transition(pluginName, PluginState.UPDATING);
      this.requestTracker.suspend(pluginName);
      const drained = await this.requestTracker.drain(pluginName, this.drainTimeoutMs);
      if (!drained) {
        throw new HyperSOYOError(
          HyperSOYOErrorCode.PLUGIN_DRAIN_TIMEOUT,
          `Plugin ${pluginName} did not drain for reload within ${this.drainTimeoutMs}ms`,
        );
      }

      // From here all operations are synchronous. Instances only switch after every activation succeeds.
      const routeManager = this.getDefaultRouteManager();
      const liveRoutes = this.adapters.routes(pluginName, candidate.metadata, candidate.instanceId);
      routeManager.activateInstance(
        pluginName,
        candidate.instanceId,
        stagedRoutes.currentRoutes(),
        stagedRoutes.currentMiddleware(),
      );
      const exportedServices = stagedServices.exportDefinitions();
      this.services.promoteServices(pluginName, candidate.instanceId, exportedServices);
      candidateEvents.activate();
      candidateHttp.activate();
      stagedRoutes.promote(liveRoutes);
      stagedServices.promote(new BoundServiceContainer(
        this.services,
        pluginName,
        () => context.assertActive(),
        candidate.instanceId,
        candidate.metadata,
        this.serviceViews,
      ));

      const previousInstance = record.instance;
      const previousContext = record.context;
      const previousInstanceId = record.instanceId;
      const previousGeneration = record.generation;
      const retired: PluginRecord = {
        ...record,
        instance: previousInstance,
        instanceId: previousInstanceId,
        generation: previousGeneration,
        disposeCalled: false,
        ...(previousContext !== undefined ? { context: previousContext } : {}),
      };
      record.instance = candidate.instance;
      record.metadata = candidate.metadata;
      record.instanceFactory = candidate.instanceFactory;
      if (candidate.directory !== undefined) record.directory = candidate.directory;
      record.instanceId = candidate.instanceId;
      record.generation = candidate.generation;
      record.context = context;
      record.disposeCalled = false;
      swapped = true;

      try {
        await previousInstance.onDisable?.();
        await this.cleanupActivation(retired, true);
      } catch (cleanupError) {
        this.logger.error('Reload committed, but old instance cleanup failed', {
          plugin: pluginName,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      }

      try {
        await candidate.instance.onReloadCommit?.();
      } catch (activationError) {
        await this.fail(record, activationError);
        await this.performRetryGuarded(pluginName).catch((recoveryError: unknown) => {
          this.logger.error('Reload commit recovery failed', {
            plugin: pluginName,
            error: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
          });
        });
        throw activationError;
      }
      this.lifecycle.transition(pluginName, PluginState.READY);
      this.requestTracker.resume(pluginName);
      this.logger.info('Plugin generation reloaded', {
        plugin: pluginName,
        generation: record.generation,
      });
      return this.registry.snapshot(pluginName);
    } catch (error) {
      if (!swapped) {
        if (record.state === PluginState.UPDATING) {
          this.requestTracker.resume(pluginName);
          this.lifecycle.transition(pluginName, PluginState.READY);
        } else if (record.state === PluginState.READY) {
          this.requestTracker.resume(pluginName);
        }
        await cleanupOnce();
      }
      throw error;
    }
  }

  private routesPreflight(pluginName: string, routes: readonly import('@hypersoyo/contracts').RouteDefinition[]): void {
    const routeManager = this.getDefaultRouteManager();
    routeManager.validateInstanceReplacement(pluginName, routes);
  }

  private getDefaultRouteManager(): import('../routing/route-manager.js').DefaultRouteManager {
    const candidate = this.adapters as { defaultRouteManager?: import('../routing/route-manager.js').DefaultRouteManager };
    if (candidate.defaultRouteManager === undefined) {
      throw new CapabilityUnavailableError('reload', 'DefaultRouteManager adapter');
    }
    return candidate.defaultRouteManager;
  }

  private async cleanupCandidate(
    candidate: PluginRecord,
    context: PluginContextImpl,
    services: CandidateServiceContainer,
    events: PluginEventBus,
    http: BoundHttpFeatures,
    enabled: boolean,
  ): Promise<void> {
    await context.dispose().catch((error: unknown) => {
      this.logger.warn('Candidate context cleanup failed', { error: String(error) });
    });
    services.clearLocal();
    events.dispose();
    http.dispose();
    if (enabled) {
      await candidate.instance.onDisable?.().catch((error: unknown) => {
        this.logger.warn('Candidate instance onDisable failed', { error: String(error) });
      });
    }
    if (!candidate.disposeCalled) {
      candidate.disposeCalled = true;
      await candidate.instance.dispose?.().catch((error: unknown) => {
        this.logger.warn('Candidate instance dispose failed', { error: String(error) });
      });
    }
  }

  private assertReloadable(record: PluginRecord): void {
    const name = record.metadata.name;
    if (record.state !== PluginState.READY || this.protectedPlugins.has(name) || name === 'database' || name === 'telemetry') {
      throw new HyperSOYOError(
        HyperSOYOErrorCode.INVALID_PLUGIN_STATE,
        `Plugin ${name} is not eligible for hot reload in state ${record.state}`,
      );
    }
    const hasChildren = this.registry.list().some((item) => item.parent === name);
    if (hasChildren) {
      throw new DependencyResolutionError(`Plugin ${name} with child plugins cannot hot reload in 5B`);
    }
    const activeDependents = this.registry.list().filter(
      (item) => item.metadata.name !== name &&
        Object.hasOwn(item.metadata.dependencies, name) &&
        ![PluginState.DISCOVERED, PluginState.DISABLED, PluginState.FAILED, PluginState.DISPOSED].includes(item.state),
    );
    if (activeDependents.length > 0) {
      throw new DependencyResolutionError(
        `Plugin ${name} has active dependents and cannot hot reload: ${activeDependents.map((item) => item.metadata.name).join(', ')}`,
      );
    }
  }

  public disable(pluginName: string, options: LifecycleOperationOptions = {}): Promise<void> {
    return this.runGlobal(() => this.enqueueOperation(pluginName, async () => {
      const errors = await this.disableInternalForCaller(pluginName, options);
      await this.persistEnabled(pluginName, false);
      if (errors.length > 0) {
        throw new AggregateError(errors, `Cascade disable reported errors for ${pluginName}`);
      }
    }));
  }

  public unload(pluginName: string, options: LifecycleOperationOptions = {}): Promise<void> {
    return this.runGlobal(() => this.enqueueOperation(pluginName, async () => {
      this.assertProtectedCascade(pluginName, options.force ?? false);
      await this.unloadInternal(pluginName, this.collectSubtree(pluginName), false);
    }));
  }

  public remove(
    pluginName: string,
    options: LifecycleOperationOptions = {},
  ): Promise<PluginSnapshot> {
    return this.runGlobal(() => this.enqueueOperation(pluginName, () => this.removeInternal(pluginName, options)));
  }

  private async removeInternal(pluginName: string, options: LifecycleOperationOptions): Promise<PluginSnapshot> {
    this.assertProtectedCascade(pluginName, options.force ?? false);
    const before = this.registry.snapshot(pluginName);
    const result: PluginSnapshot = {
      ...before,
      state: PluginState.DISPOSED,
      children: [...before.children],
    };
    await this.unloadInternal(pluginName, this.collectSubtree(pluginName), false);
    for (const name of [...this.collectSubtree(pluginName)].reverse()) {
      this.registry.remove(name);
      this.requestTracker.forget(name);
    }
    await this.persistEnabled(pluginName, false);
    return result;
  }

  private async disableInternalForCaller(
    pluginName: string,
    options: LifecycleOperationOptions,
  ): Promise<readonly unknown[]> {
    this.assertProtectedCascade(pluginName, options.force ?? false);
    const existing = this.disableOperations.get(pluginName);
    if (existing !== undefined) return existing;
    const cascade = this.collectSubtree(pluginName);
    const operation = this.disableInternal(pluginName, cascade, false).finally(() => {
      this.disableOperations.delete(pluginName);
    });
    this.disableOperations.set(pluginName, operation);
    return operation;
  }

  private async persistEnabled(pluginName: string, enabled: boolean): Promise<void> {
    if (this.runtimeState === undefined) return;
    try {
      await this.runtimeState.setEnabled(pluginName, enabled);
    } catch (error) {
      const current = this.registry.has(pluginName)
        ? this.registry.get(pluginName).state
        : 'removed';
      throw new HyperSOYOError(
        HyperSOYOErrorCode.RUNTIME_STATE_PERSISTENCE,
        `Runtime state is ${current}, but persistence failed`,
        { cause: error, details: { currentState: current } },
      );
    }
  }

  public get(pluginName: string): PluginSnapshot {
    return this.registry.snapshot(pluginName);
  }

  public list(): PluginSnapshot[] {
    return this.registry.list().map((record) => this.registry.snapshot(record.metadata.name));
  }

  public getChildren(pluginName: string): PluginSnapshot[] {
    this.registry.get(pluginName);
    return this.registry
      .list()
      .filter((record) => record.parent === pluginName)
      .map((record) => this.registry.snapshot(record.metadata.name));
  }

  private attachTelemetryIfSupported(instance: PluginDefinition['instance']): void {
    if (this.telemetry === undefined || !('attachTelemetry' in instance)) return;
    const attach = (instance as { attachTelemetry?: (controller: TelemetryController) => void }).attachTelemetry;
    attach?.call(instance, this.telemetry);
  }

  public reportFailure(pluginName: string, cause: unknown, instanceId?: string): void {
    if (this.shuttingDown || !this.registry.has(pluginName)) return;
    const record = this.registry.get(pluginName);
    if (instanceId !== undefined && record.instanceId !== instanceId) return;
    if (record.state !== PluginState.READY && record.state !== PluginState.DRAINING) return;
    void this.enqueueOperation(pluginName, async () => {
      const current = this.registry.get(pluginName);
      if (instanceId !== undefined && current.instanceId !== instanceId) return;
      if (current.state === PluginState.READY || current.state === PluginState.DRAINING) await this.fail(current, cause);
    }).catch((error: unknown) => this.logger.error('Failed to process plugin failure report', { error: String(error) }));
  }

  public getDatabaseService(pluginName: string, assertActive?: () => void): DatabaseService {
    const record = this.registry.get(pluginName);
    if (!Object.hasOwn(record.metadata.dependencies, 'database')) {
      throw new ServiceAccessError(`Plugin ${pluginName} must declare dependency on database`, {
        caller: pluginName,
        dependency: 'database',
      });
    }
    const databaseRecord = this.registry.get('database');
    if (databaseRecord.state !== PluginState.READY) {
      throw new ServiceAccessError('Database plugin is not ready', {
        caller: pluginName,
        owner: 'database',
      });
    }
    const provider = this.services.directValue('database.service') as Partial<DatabaseServiceProvider>;
    if (typeof provider.forPlugin !== 'function') {
      throw new ServiceAccessError('database.service does not expose a provider contract');
    }
    return assertActive !== undefined
      ? provider.forPlugin(pluginName, record.metadata.permissions, assertActive)
      : provider.forPlugin(pluginName, record.metadata.permissions);
  }

  public async registerChild(parent: string, plugin: PluginDefinition): Promise<void> {
    const parentRecord = this.registry.get(parent);
    if (parentRecord.state === PluginState.DISPOSED || parentRecord.state === PluginState.FAILED) {
      throw new InvalidPluginStateError(parent, parentRecord.state, PluginState.READY);
    }
    if (plugin.parent !== undefined && plugin.parent !== parent) {
      throw new DependencyResolutionError(
        `Child plugin ${plugin.metadata.name} declares parent ${plugin.parent}, expected ${parent}`,
        { child: plugin.metadata.name, parent, declaredParent: plugin.parent },
      );
    }

    if (this.registry.has(plugin.metadata.name)) {
      const existing = this.registry.get(plugin.metadata.name);
      if (
        existing.parent === parent &&
        parentRecord.state !== PluginState.READY &&
        (existing.state === PluginState.DISCOVERED || existing.state === PluginState.DISABLED)
      ) {
        return;
      }
    }
    this.assertPermittedCapabilities(plugin.metadata.name, plugin.metadata.permissions);
    const declaredChildren = parentRecord.metadata.children;
    if (declaredChildren.length > 0 && !declaredChildren.includes(plugin.metadata.name)) {
      throw new DependencyResolutionError(
        `Child ${plugin.metadata.name} is not declared in ${parent} metadata.children`,
        { parent, child: plugin.metadata.name },
      );
    }
    this.registry.add({ ...plugin, parent });
    try {
      this.resolver.resolve(
        this.registry.list().map((record) => ({
          metadata: record.metadata,
          ...(record.parent !== undefined ? { parent: record.parent } : {}),
        })),
      );
    } catch (error) {
      this.registry.remove(plugin.metadata.name);
      throw error;
    }
    if (parentRecord.state === PluginState.READY) {
      await this.initialize(plugin.metadata.name, false);
    }
  }

  public getPlugin<T>(caller: string, name: string): T {
    const target = this.registry.get(name);
    this.assertPluginAccess(caller, target);
    if (target.instance.publicApi === undefined) {
      throw new ServiceAccessError(`Plugin ${name} does not expose a public API`, {
        caller,
        pluginName: name,
      });
    }
    return target.instance.publicApi as T;
  }

  public hasPlugin(caller: string, name: string): boolean {
    try {
      this.assertPluginAccess(caller, this.registry.get(name));
      return true;
    } catch (error) {
      if (error instanceof HyperSOYOError) {
        return false;
      }
      throw error;
    }
  }

  public shutdown(): Promise<void> {
    if (this.shutdownPromise !== undefined) return this.shutdownPromise;
    this.shuttingDown = true;
    this.shutdownPromise = this.performShutdown();
    return this.shutdownPromise;
  }

  private async performShutdown(): Promise<void> {
    await Promise.allSettled([
      ...this.activeRegistrations,
      ...this.operationQueues.values(),
      ...(this.globalQueue !== undefined ? [this.globalQueue] : []),
    ]);
    const order = this.resolver
      .resolve(
        this.registry.list().map((record) => ({
          metadata: record.metadata,
          ...(record.parent !== undefined ? { parent: record.parent } : {}),
        })),
      )
      .reverse();
    const errors: unknown[] = [];
    for (const name of order) {
      if (this.registry.get(name).state === PluginState.DISPOSED) {
        continue;
      }
      try {
        await this.unloadInternal(name, this.collectSubtree(name), true);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, 'Core kernel shutdown failed');
    }
  }

  /** Serialize operations that cascade across plugins; re-entrant calls from within an operation pass through. */
  private runGlobal<T>(task: () => Promise<T>): Promise<T> {
    if (this.globalScope.getStore() === true) return task();
    const previous = this.globalQueue;
    const run = (): Promise<T> => this.globalScope.run(true, task);
    const result = previous === undefined ? run() : previous.then(run, run);
    const tail = result.then(() => undefined, () => undefined);
    this.globalQueue = tail;
    void tail.then(() => {
      if (this.globalQueue === tail) this.globalQueue = undefined;
    });
    return result;
  }

  private enqueueOperation<T>(pluginName: string, task: () => Promise<T>): Promise<T> {
    if (this.shuttingDown) {
      return Promise.reject(new HyperSOYOError(HyperSOYOErrorCode.INVALID_PLUGIN_STATE, 'Plugin manager is shutting down'));
    }
    if (this.operationScope.getStore() === pluginName) {
      return Promise.reject(new HyperSOYOError(
        HyperSOYOErrorCode.INVALID_PLUGIN_STATE,
        `Reentrant lifecycle operation on plugin ${pluginName} is not allowed`,
      ));
    }
    const previous = this.operationQueues.get(pluginName) ?? Promise.resolve();
    const run = (): Promise<T> => this.operationScope.run(pluginName, task);
    const result = previous.then(run, run);
    const tail = result.then(() => undefined, () => undefined);
    this.operationQueues.set(pluginName, tail);
    void tail.then(() => {
      if (this.operationQueues.get(pluginName) === tail) this.operationQueues.delete(pluginName);
    });
    return result;
  }

  private async initialize(pluginName: string, force: boolean): Promise<void> {
    const record = this.registry.get(pluginName);
    if (record.state === PluginState.READY) {
      return;
    }
    if (record.initialization !== undefined) {
      return record.initialization;
    }

    const initialization = this.performInitialization(record, force).finally(() => {
      delete record.initialization;
    });
    record.initialization = initialization;
    return initialization;
  }

  private async performInitialization(
    record: PluginRecord,
    force: boolean,
    fromRetry = false,
  ): Promise<void> {
    const name = record.metadata.name;
    this.requestTracker.suspend(name);
    try {
      if (
        record.state !== PluginState.DISCOVERED &&
        record.state !== PluginState.DISABLED &&
        !(fromRetry && record.state === PluginState.RESOLVING)
      ) {
        throw new InvalidPluginStateError(name, record.state, PluginState.RESOLVING);
      }
      if (record.state !== PluginState.RESOLVING) {
        this.lifecycle.transition(name, PluginState.RESOLVING);
      }
      const desiredEnabled = this.runtimeState?.get(name) ?? record.metadata.enabled;
      if (desiredEnabled === false && !force) {
        this.lifecycle.transition(name, PluginState.DISABLED);
        this.disableDiscoveredDescendants(name);
        return;
      }
      this.assertDependenciesReady(record);
      record.disposeCalled = false;
      delete record.failure;
      record.context = new PluginContextImpl(
        record.metadata,
        this.services,
        this.logger,
        Object.hasOwn(this.config, name) ? this.config[name] ?? {} : {},
        record.instanceId,
        this,
        this.adapters,
        undefined,
        this.serviceViews,
      );

      this.lifecycle.transition(name, PluginState.REGISTERING);
      await record.instance.register(record.context);
      this.lifecycle.transition(name, PluginState.BOOTSTRAPPING);
      await record.instance.bootstrap?.();
      this.lifecycle.transition(name, PluginState.MOUNTING);
      await record.instance.mount?.();
      await record.instance.ready?.();
      await record.instance.onEnable?.();
      this.lifecycle.transition(name, PluginState.READY);
      this.requestTracker.resume(name);
      this.logger.info('Plugin ready', { plugin: name, generation: record.generation });
    } catch (error) {
      await this.fail(record, error);
      throw new PluginInitializationError(name, error);
    }

    await this.initializeChildren(name);
  }

  private async initializeChildren(parent: string): Promise<void> {
    const errors: unknown[] = [];
    const children = this.registry
      .list()
      .filter((record) => record.parent === parent && record.state === PluginState.DISCOVERED);
    for (const child of children) {
      try {
        await this.initialize(child.metadata.name, false);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new PluginBatchInitializationError(errors);
    }
  }

  private async fail(record: PluginRecord, cause: unknown): Promise<void> {
    const name = record.metadata.name;
    this.requestTracker.suspend(name);
    if (record.state !== PluginState.FAILED) {
      this.lifecycle.transition(name, PluginState.FAILED);
    }
    const normalized = cause instanceof Error ? cause : new Error(String(cause));
    record.failure = {
      code: cause instanceof HyperSOYOError ? cause.code : 'PLUGIN_INITIALIZATION',
      message: normalized.message,
    };
    try {
      await this.cleanupActivation(record, true);
    } catch (cleanupError) {
      this.logger.error('Plugin failure cleanup reported errors', {
        plugin: name,
        error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      });
    }
    this.logger.error('Plugin initialization failed', {
      plugin: name,
      error: normalized.message,
    });
  }

  private async disableInternal(
    pluginName: string,
    cascade: ReadonlySet<string>,
    shutdown: boolean,
  ): Promise<readonly unknown[]> {
    const record = this.registry.get(pluginName);
    if (record.state === PluginState.DISABLED || record.state === PluginState.DISPOSED) {
      return [];
    }
    if (record.state !== PluginState.READY && record.state !== PluginState.DRAINING) {
      throw new InvalidPluginStateError(pluginName, record.state, PluginState.DISABLING);
    }
    this.assertNoExternalDependents(record, cascade);

    const childErrors: unknown[] = [];
    for (const child of this.registry.list().filter((candidate) => candidate.parent === pluginName)) {
      if (child.state === PluginState.FAILED) {
        continue;
      }
      if (child.state === PluginState.DISCOVERED) {
        this.lifecycle.transition(child.metadata.name, PluginState.RESOLVING);
        this.lifecycle.transition(child.metadata.name, PluginState.DISABLED);
        continue;
      }
      try {
        childErrors.push(...await this.disableInternal(child.metadata.name, cascade, shutdown));
      } catch (error) {
        childErrors.push(error);
        this.logger.error('Cascade child disable failed', {
          parent: pluginName,
          child: child.metadata.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (record.state === PluginState.READY) {
      this.requestTracker.suspend(pluginName);
      this.lifecycle.transition(pluginName, PluginState.DRAINING);
    }
    const timeoutMs = shutdown ? this.shutdownDrainTimeoutMs : this.drainTimeoutMs;
    const drained = await this.requestTracker.drain(pluginName, timeoutMs);
    if (!drained && !shutdown) {
      this.requestTracker.resume(pluginName);
      this.lifecycle.transition(pluginName, PluginState.READY);
      throw new HyperSOYOError(
        HyperSOYOErrorCode.PLUGIN_DRAIN_TIMEOUT,
        `Plugin ${pluginName} did not drain within ${timeoutMs}ms`,
      );
    }
    if (!drained) {
      this.logger.warn('Plugin drain timed out during shutdown; forcing cleanup', { plugin: pluginName });
    }

    this.lifecycle.transition(pluginName, PluginState.DISABLING);
    try {
      if (shutdown) {
        await this.runWithTimeout(record.instance.onDisable?.(), timeoutMs, `onDisable ${pluginName}`)
          .catch((error: unknown) => this.logger.warn('Shutdown onDisable timed out or failed; continuing cleanup', {
            plugin: pluginName, error: String(error),
          }));
        await this.cleanupActivation(record, false, timeoutMs);
        this.lifecycle.transition(pluginName, PluginState.DISABLED);
        return childErrors;
      }
      await record.instance.onDisable?.();
      await this.cleanupActivation(record, false);
      this.lifecycle.transition(pluginName, PluginState.DISABLED);
    } catch (error) {
      await this.fail(record, error);
      throw new PluginInitializationError(pluginName, error);
    }
    return childErrors;
  }

  private async unloadInternal(
    pluginName: string,
    cascade: ReadonlySet<string>,
    shutdown: boolean,
  ): Promise<void> {
    const record = this.registry.get(pluginName);
    if (record.state === PluginState.DISPOSED) {
      return;
    }
    this.assertNoExternalDependents(record, cascade);

    for (const child of this.registry.list().filter((candidate) => candidate.parent === pluginName)) {
      await this.unloadInternal(child.metadata.name, cascade, shutdown);
    }

    if (record.state === PluginState.READY || record.state === PluginState.DRAINING) {
      await this.disableInternal(pluginName, cascade, shutdown);
    }
    this.lifecycle.transition(pluginName, PluginState.DISPOSING);
    try {
      await this.cleanupActivation(record, true, shutdown ? this.shutdownDrainTimeoutMs : undefined);
      this.lifecycle.transition(pluginName, PluginState.DISPOSED);
    } catch (error) {
      if (record.state === PluginState.DISPOSING) {
        this.lifecycle.transition(pluginName, PluginState.FAILED);
      }
      throw error;
    }
  }

  private async runWithTimeout<T>(value: T | Promise<T>, timeoutMs: number, label: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const operation = Promise.resolve(value);
    operation.catch(() => undefined);
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    try {
      return await Promise.race([operation, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async cleanupActivation(
    record: PluginRecord,
    disposeInstance: boolean,
    timeoutMs?: number,
  ): Promise<void> {
    const errors: unknown[] = [];
    const step = async (operation: () => Promise<void> | void, label: string): Promise<void> => {
      try {
        if (timeoutMs !== undefined) {
          await this.runWithTimeout(Promise.resolve().then(operation), timeoutMs, label);
        } else {
          await operation();
        }
      } catch (error) {
        if (timeoutMs !== undefined) {
          this.logger.warn('Bounded shutdown cleanup step did not complete cleanly', {
            plugin: record.metadata.name, step: label, error: String(error),
          });
        } else {
          errors.push(error);
        }
      }
    };
    if (record.context !== undefined) {
      await step(() => record.context!.dispose(), `context.dispose(${record.metadata.name})`);
    }
    this.services.clearInstance(record.instanceId);

    if (disposeInstance && !record.disposeCalled) {
      record.disposeCalled = true;
      await step(() => record.instance.dispose?.(), `plugin.dispose(${record.metadata.name})`);
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, `Plugin cleanup failed: ${record.metadata.name}`);
    }
  }

  private disableDiscoveredDescendants(parent: string): void {
    for (const child of this.registry.list().filter((record) => record.parent === parent)) {
      if (child.state === PluginState.DISCOVERED) {
        this.lifecycle.transition(child.metadata.name, PluginState.RESOLVING);
        this.lifecycle.transition(child.metadata.name, PluginState.DISABLED);
      }
      this.disableDiscoveredDescendants(child.metadata.name);
    }
  }

  /** `metadata.children` is a declared parent-child constraint, not decorative metadata. */
  private assertDeclaredChildren(plugins: readonly PluginDefinition[]): void {
    const incoming = new Map(plugins.map((plugin) => [plugin.metadata.name, plugin]));
    for (const plugin of plugins) {
      if (plugin.metadata.children.length === 0) continue;
      for (const childName of plugin.metadata.children) {
        const childPlugin = incoming.get(childName);
        const existing = this.registry.has(childName) ? this.registry.get(childName) : undefined;
        const effectiveParent = childPlugin?.parent ?? existing?.parent;
        if (effectiveParent !== plugin.metadata.name) {
          throw new DependencyResolutionError(
            `Declared child ${childName} is not parented to ${plugin.metadata.name}`,
            { parent: plugin.metadata.name, child: childName },
          );
        }
      }
    }
  }

  private assertDependenciesReady(record: PluginRecord): void {
    const name = record.metadata.name;
    if (record.parent !== undefined) {
      const parent = this.registry.get(record.parent);
      if (parent.state !== PluginState.READY) {
        throw new DependencyResolutionError(`Parent plugin is not ready: ${name} -> ${record.parent}`, {
          pluginName: name,
          parent: record.parent,
        });
      }
    }
    for (const dependencyName of Object.keys(record.metadata.dependencies)) {
      const dependency = this.registry.get(dependencyName);
      if (dependency.state !== PluginState.READY) {
        throw new DependencyResolutionError(
          `Dependency is not ready: ${name} -> ${dependencyName} (${dependency.state})`,
          { pluginName: name, dependency: dependencyName, state: dependency.state },
        );
      }
      const range = record.metadata.dependencies[dependencyName]!;
      if (validRange(range) === null || !satisfies(dependency.metadata.version, range)) {
        throw new DependencyResolutionError(
          `Dependency version does not satisfy range: ${name} requires ${dependencyName}@${range}, found ${dependency.metadata.version}`,
          { pluginName: name, dependency: dependencyName, range, version: dependency.metadata.version },
        );
      }
    }
  }

  private assertProtectedCascade(pluginName: string, force: boolean): void {
    if (force) return;
    const protectedNames = [...this.collectSubtree(pluginName)]
      .filter((name) => this.protectedPlugins.has(name));
    if (protectedNames.length > 0) {
      throw new HyperSOYOError(
        HyperSOYOErrorCode.INVALID_PLUGIN_STATE,
        `Protected plugin cannot be stopped: ${protectedNames.join(', ')}`,
      );
    }
  }

  private assertNoExternalDependents(record: PluginRecord, cascade: ReadonlySet<string>): void {
    const name = record.metadata.name;
    const dependents = this.registry
      .list()
      .filter(
        (candidate) =>
          candidate.metadata.name !== name &&
          !cascade.has(candidate.metadata.name) &&
          Object.hasOwn(candidate.metadata.dependencies, name) &&
          candidate.state !== PluginState.DISCOVERED &&
          candidate.state !== PluginState.DISABLED &&
          candidate.state !== PluginState.FAILED &&
          candidate.state !== PluginState.DISPOSED,
      )
      .map((candidate) => candidate.metadata.name);
    if (dependents.length > 0) {
      throw new DependencyResolutionError(
        `Cannot stop plugin ${name}; active dependents: ${dependents.join(', ')}`,
        { pluginName: name, dependents },
      );
    }
  }

  private assertPluginAccess(caller: string, target: PluginRecord): void {
    if (caller === target.metadata.name) {
      if (target.state === PluginState.READY) {
        return;
      }
      throw new ServiceAccessError(`Plugin is not ready: ${caller}`);
    }
    const callerRecord = this.registry.get(caller);
    if (!Object.hasOwn(callerRecord.metadata.dependencies, target.metadata.name)) {
      throw new ServiceAccessError(
        `Plugin ${caller} must declare dependency on ${target.metadata.name}`,
        { caller, dependency: target.metadata.name },
      );
    }
    if (target.state !== PluginState.READY) {
      throw new ServiceAccessError(`Plugin is not ready: ${target.metadata.name}`, {
        pluginName: target.metadata.name,
        state: target.state,
      });
    }
  }

  private collectSubtree(pluginName: string): Set<string> {
    const result = new Set<string>();
    const visit = (name: string): void => {
      if (result.has(name)) {
        return;
      }
      result.add(name);
      for (const child of this.registry.list().filter((record) => record.parent === name)) {
        visit(child.metadata.name);
      }
    };
    visit(pluginName);
    return result;
  }
}
