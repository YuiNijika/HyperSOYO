import type { HyperPlugin, PluginMetadata, PluginState } from '@hypersoyo/contracts';
import type { PluginContextImpl } from './plugin-context.js';

export interface PluginRecord {
  metadata: PluginMetadata;
  instance: HyperPlugin;
  instanceId: string;
  instanceFactory: () => Promise<HyperPlugin>;
  directory?: string;
  readonly parent?: string;
  state: PluginState;
  generation: number;
  context?: PluginContextImpl;
  failure?: { code: string; message: string };
  initialization?: Promise<void>;
  disposeCalled: boolean;
}
