import type { HyperPlugin, PluginMetadata, PluginSnapshot, PluginState } from './plugin.js';

export interface PackageBundleFile {
  readonly path: string;
  readonly contentBase64: string;
}

export interface PackageBundle {
  readonly format: 'hypersoyo-bundle-v1';
  readonly name: string;
  readonly version: string;
  readonly files: readonly PackageBundleFile[];
  readonly signature?: string;
  readonly keyId?: string;
}

export interface PackageBundleInstallOptions {
  readonly maxBundleBytes?: number;
}

export interface PackageUpdateOptions {
  readonly expectedSha256?: string;
  readonly allowSameVersion?: boolean;
  readonly signature?: string;
  readonly keyId?: string;
}

export interface DependencyNode {
  readonly metadata: PluginMetadata;
  readonly parent?: string;
}

export interface DependencyResolver {
  resolve(nodes: readonly DependencyNode[]): string[];
}

export interface LifecycleManager {
  getState(pluginName: string): PluginState;
  transition(pluginName: string, target: PluginState): void;
}

export interface RouteRequestMetrics {
  readonly route: string;
  readonly total: number;
  readonly errors: number;
  readonly averageDurationMs: number;
}

export interface RequestMetricsSnapshot {
  readonly total: number;
  readonly active: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly routes: readonly RouteRequestMetrics[];
}

export interface RequestMetricsReader {
  snapshot(): RequestMetricsSnapshot;
}

export interface LifecycleOperationOptions {
  readonly force?: boolean;
}

export interface ReloadOptions {
  readonly instanceFactory?: () => HyperPlugin | Promise<HyperPlugin>;
  readonly metadata?: PluginMetadata;
  readonly directory?: string;
}

export interface PluginManager {
  register(plugins: readonly import('./plugin.js').PluginDefinition[]): Promise<void>;
  enable(pluginName: string): Promise<void>;
  disable(pluginName: string, options?: LifecycleOperationOptions): Promise<void>;
  unload(pluginName: string, options?: LifecycleOperationOptions): Promise<void>;
  remove(pluginName: string, options?: LifecycleOperationOptions): Promise<PluginSnapshot>;
  reload(pluginName: string, options?: ReloadOptions): Promise<PluginSnapshot>;
  install(sourceDirectory: string, options?: PackageUpdateOptions): Promise<PluginSnapshot>;
  installBundle(bundle: PackageBundle, options?: PackageBundleInstallOptions): Promise<PluginSnapshot>;
  update(
    pluginName: string,
    sourceDirectory: string,
    options?: PackageUpdateOptions,
  ): Promise<PluginSnapshot>;
  get(pluginName: string): PluginSnapshot;
  list(): PluginSnapshot[];
  getChildren(pluginName: string): PluginSnapshot[];
}
