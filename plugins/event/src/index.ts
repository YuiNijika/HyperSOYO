import type { EventBus, HyperPlugin, PluginContext } from '@hypersoyo/contracts';
import { ServiceScope } from '@hypersoyo/contracts';

export class EventService {
  public forPlugin(context: PluginContext): EventBus {
    return context.events;
  }
}

export default class EventPlugin implements HyperPlugin {
  private readonly service = new EventService();
  public readonly publicApi = this.service;

  public async register(context: PluginContext): Promise<void> {
    context.services.provide('event.service', this.service, { scope: ServiceScope.SINGLETON });
  }
}
