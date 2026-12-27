interface PluginRequests {
  active: number;
  accepting: boolean;
  readonly waiters: Set<() => void>;
}

export class PluginRequestTracker {
  private readonly plugins = new Map<string, PluginRequests>();

  public begin(pluginName: string): (() => void) | undefined {
    const state = this.get(pluginName);
    if (!state.accepting) return undefined;
    state.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.active = Math.max(0, state.active - 1);
      if (state.active === 0) {
        for (const resolve of state.waiters) resolve();
        state.waiters.clear();
      }
    };
  }

  public suspend(pluginName: string): void {
    this.get(pluginName).accepting = false;
  }

  public resume(pluginName: string): void {
    this.get(pluginName).accepting = true;
  }

  public forget(pluginName: string): void {
    if (this.active(pluginName) === 0) this.plugins.delete(pluginName);
  }

  public active(pluginName: string): number {
    return this.plugins.get(pluginName)?.active ?? 0;
  }

  public async drain(pluginName: string, timeoutMs: number): Promise<boolean> {
    const state = this.get(pluginName);
    if (state.active === 0) return true;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        state.waiters.delete(onDrained);
        resolve(value);
      };
      const onDrained = (): void => finish(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      state.waiters.add(onDrained);
    });
  }

  private get(pluginName: string): PluginRequests {
    const existing = this.plugins.get(pluginName);
    if (existing !== undefined) return existing;
    const created: PluginRequests = { active: 0, accepting: true, waiters: new Set() };
    this.plugins.set(pluginName, created);
    return created;
  }
}
