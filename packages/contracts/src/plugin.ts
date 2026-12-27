import type { PluginContext } from './context.js';

export enum PluginState {
  DISCOVERED = 'discovered',
  RESOLVING = 'resolving',
  REGISTERING = 'registering',
  BOOTSTRAPPING = 'bootstrapping',
  MOUNTING = 'mounting',
  READY = 'ready',
  DISABLING = 'disabling',
  DISABLED = 'disabled',
  UPDATING = 'updating',
  DRAINING = 'draining',
  FAILED = 'failed',
  DISPOSING = 'disposing',
  DISPOSED = 'disposed',
}

export type PluginType = 'system' | 'business' | 'extension';

export interface PluginRouteOptions {
  prefix?: string;
}

export interface PluginMetadata {
  readonly $schema?: string;
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly version: string;
  readonly apiVersion: string;
  readonly main: string;
  readonly type: PluginType;
  readonly enabled: boolean;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly children: readonly string[];
  readonly permissions: readonly string[];
  readonly routes?: PluginRouteOptions;
}

export interface HyperPlugin {
  readonly publicApi?: unknown;
  register(context: PluginContext): Promise<void>;
  prepareReloadCandidate?(): void;
  onReloadCommit?(): Promise<void> | void;
  bootstrap?(): Promise<void>;
  mount?(): Promise<void>;
  ready?(): Promise<void>;
  onEnable?(): Promise<void>;
  onDisable?(): Promise<void>;
  onUpdate?(): Promise<void>;
  dispose?(): Promise<void>;
}

export interface PluginDefinition {
  readonly metadata: PluginMetadata;
  readonly instance: HyperPlugin;
  readonly instanceFactory?: () => HyperPlugin | Promise<HyperPlugin>;
  readonly directory?: string;
  readonly parent?: string;
}

export interface DiscoveredPlugin {
  readonly metadata: PluginMetadata;
  readonly directory: string;
  readonly entryPath: string;
  readonly parent?: string;
}

export interface PluginFailure {
  readonly code: string;
  readonly message: string;
}

export interface PluginSnapshot {
  readonly metadata: PluginMetadata;
  readonly state: PluginState;
  readonly parent?: string;
  readonly children: readonly string[];
  readonly generation: number;
  readonly instanceId: string;
  readonly failure?: PluginFailure;
}

export interface PluginLoader {
  discover(directory: string, parent?: string): Promise<DiscoveredPlugin[]>;
  load(plugin: DiscoveredPlugin): Promise<PluginDefinition>;
}
