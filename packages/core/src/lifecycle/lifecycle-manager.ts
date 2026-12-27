import type { LifecycleManager } from '@hypersoyo/contracts';
import { InvalidPluginStateError, PluginState } from '@hypersoyo/contracts';

const TRANSITIONS: Readonly<Record<PluginState, readonly PluginState[]>> = {
  [PluginState.DISCOVERED]: [
    PluginState.RESOLVING,
    PluginState.DISPOSING,
    PluginState.FAILED,
  ],
  [PluginState.RESOLVING]: [
    PluginState.REGISTERING,
    PluginState.DISABLED,
    PluginState.FAILED,
    PluginState.DISPOSING,
  ],
  [PluginState.REGISTERING]: [
    PluginState.BOOTSTRAPPING,
    PluginState.FAILED,
    PluginState.DISPOSING,
  ],
  [PluginState.BOOTSTRAPPING]: [
    PluginState.MOUNTING,
    PluginState.FAILED,
    PluginState.DISPOSING,
  ],
  [PluginState.MOUNTING]: [PluginState.READY, PluginState.FAILED, PluginState.DISPOSING],
  [PluginState.READY]: [
    PluginState.DISABLING,
    PluginState.DRAINING,
    PluginState.UPDATING,
    PluginState.FAILED,
    PluginState.DISPOSING,
  ],
  [PluginState.DRAINING]: [
    PluginState.DISABLING,
    PluginState.READY,
    PluginState.FAILED,
    PluginState.DISPOSING,
  ],
  [PluginState.DISABLING]: [PluginState.DISABLED, PluginState.FAILED, PluginState.DISPOSING],
  [PluginState.DISABLED]: [PluginState.RESOLVING, PluginState.DISPOSING, PluginState.FAILED],
  [PluginState.UPDATING]: [PluginState.READY, PluginState.FAILED, PluginState.DISPOSING],
  [PluginState.FAILED]: [PluginState.RESOLVING, PluginState.DISPOSING],
  [PluginState.DISPOSING]: [PluginState.DISPOSED, PluginState.FAILED],
  [PluginState.DISPOSED]: [],
};

export class DefaultLifecycleManager implements LifecycleManager {
  public constructor(private readonly registry: { get(name: string): import('../plugin/plugin-record.js').PluginRecord }) {}

  public getState(pluginName: string): PluginState {
    return this.registry.get(pluginName).state;
  }

  public transition(pluginName: string, target: PluginState): void {
    const record = this.registry.get(pluginName);
    const allowed = TRANSITIONS[record.state];
    if (!allowed.includes(target)) {
      throw new InvalidPluginStateError(pluginName, record.state, target);
    }
    record.state = target;
    if (target !== PluginState.FAILED) {
      delete record.failure;
    }
  }
}
