import type { HyperPlugin, PluginContext } from '@hypersoyo/contracts';
import { ServiceScope } from '@hypersoyo/contracts';
import { DatabaseManager, type DriverFactoryMap } from './manager.js';

export * from './manager.js';

export default class DatabasePlugin implements HyperPlugin {
  private manager?: DatabaseManager;

  public constructor(private readonly factories: DriverFactoryMap = {}) {}

  public get publicApi(): DatabaseManager | undefined {
    return this.manager;
  }

  public async register(context: PluginContext): Promise<void> {
    const manager = new DatabaseManager(this.factories);
    const raw = context.config['connections'];
    const connections: Readonly<Record<string, unknown>> =
      typeof raw === 'object' && raw !== null && !Array.isArray(raw)
        ? Object.fromEntries(Object.entries(raw))
        : {};
    await manager.start(connections);
    this.manager = manager;
    context.services.provide('database.service', manager, {
      scope: ServiceScope.SINGLETON,
      internal: true,
    });
    context.onDispose(() => manager.close());
  }

  public async onDisable(): Promise<void> {
    await this.manager?.close();
  }

  public async dispose(): Promise<void> {
    await this.manager?.close();
  }
}
