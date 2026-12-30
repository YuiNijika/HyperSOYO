import type {
  EventBus,
  EventHandler,
  EventEnvelope,
  Logger,
  Unsubscribe,
} from '@hypersoyo/contracts';
import { PermissionDeniedError } from '@hypersoyo/contracts';

interface Subscription {
  readonly owner: string;
  readonly handler: EventHandler<unknown>;
  readonly once: boolean;
  active: boolean;
}

const EVENT_NAME = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;

export class DefaultEventBus implements EventBus {
  private readonly subscriptions = new Map<string, Set<Subscription>>();

  public constructor(private readonly logger?: Logger) {}

  public async emit<T>(event: string, payload: T): Promise<void> {
    await this.emitFrom('core', event, payload);
  }

  public on<T>(event: string, handler: EventHandler<T>): Unsubscribe {
    return this.onFrom('core', event, handler, false);
  }

  public once<T>(event: string, handler: EventHandler<T>): Unsubscribe {
    return this.onFrom('core', event, handler, true);
  }

  public off(event: string, handler?: EventHandler<unknown>): void {
    this.offFrom('core', event, handler);
  }

  public async emitFrom<T>(source: string, event: string, payload: T): Promise<void> {
    this.assertEventName(event);
    const subscriptions = [...(this.subscriptions.get(event) ?? [])].filter((subscription) => subscription.active);
    if (subscriptions.length === 0) {
      return;
    }
    const envelope: EventEnvelope<T> = {
      name: event,
      payload,
      source,
      timestamp: Date.now(),
    };
    await Promise.all(
      subscriptions.map(async (subscription) => {
        if (subscription.once) {
          this.remove(event, subscription);
        }
        try {
          await subscription.handler(envelope as EventEnvelope<unknown>);
        } catch (error) {
          this.logger?.error('Event listener failed', {
            event,
            source,
            owner: subscription.owner,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }),
    );
  }

  public onFrom<T>(
    owner: string,
    event: string,
    handler: EventHandler<T>,
    once: boolean,
    active = true,
  ): Unsubscribe {
    this.assertEventName(event);
    const subscription: Subscription = {
      owner,
      handler: handler as EventHandler<unknown>,
      once,
      active,
    };
    const subscriptions = this.subscriptions.get(event) ?? new Set<Subscription>();
    subscriptions.add(subscription);
    this.subscriptions.set(event, subscriptions);
    return () => this.remove(event, subscription);
  }

  public offFrom(owner: string, event: string, handler?: EventHandler<unknown>): void {
    const subscriptions = this.subscriptions.get(event);
    if (subscriptions === undefined) {
      return;
    }
    for (const subscription of subscriptions) {
      if (subscription.owner === owner && (handler === undefined || subscription.handler === handler)) {
        subscriptions.delete(subscription);
      }
    }
    if (subscriptions.size === 0) {
      this.subscriptions.delete(event);
    }
  }

  public activate(instanceId: string): void {
    for (const subscriptions of this.subscriptions.values()) {
      for (const subscription of subscriptions) {
        if (subscription.owner === instanceId) subscription.active = true;
      }
    }
  }

  public dispose(owner: string): void {
    for (const [event, subscriptions] of this.subscriptions) {
      for (const subscription of subscriptions) {
        if (subscription.owner === owner) {
          subscriptions.delete(subscription);
        }
      }
      if (subscriptions.size === 0) {
        this.subscriptions.delete(event);
      }
    }
  }

  public listenerCount(event?: string): number {
    const countActive = (subscriptions: Set<Subscription> | undefined): number =>
      subscriptions === undefined ? 0 : [...subscriptions].filter((subscription) => subscription.active).length;
    if (event !== undefined) {
      return countActive(this.subscriptions.get(event));
    }
    return [...this.subscriptions.values()].reduce((count, subscriptions) => count + countActive(subscriptions), 0);
  }

  private remove(event: string, subscription: Subscription): void {
    const subscriptions = this.subscriptions.get(event);
    subscriptions?.delete(subscription);
    if (subscriptions?.size === 0) {
      this.subscriptions.delete(event);
    }
  }

  private assertEventName(event: string): void {
    if (!EVENT_NAME.test(event)) {
      throw new TypeError(`Invalid event namespace: ${event}`);
    }
  }
}

export class PluginEventBus implements EventBus {
  private active: boolean;

  public constructor(
    private readonly bus: DefaultEventBus,
    private readonly owner: string,
    private readonly permissions: readonly string[],
    private readonly instanceId: string = owner,
    initialActive = true,
  ) {
    this.active = initialActive;
  }

  public activate(): void {
    this.bus.activate(this.instanceId);
    this.active = true;
  }

  public async emit<T>(event: string, payload: T): Promise<void> {
    this.require('event.publish');
    if (!this.active) return;
    await this.bus.emitFrom(this.owner, event, payload);
  }

  public on<T>(event: string, handler: EventHandler<T>): Unsubscribe {
    this.require('event.subscribe');
    return this.bus.onFrom(this.instanceId, event, handler, false, this.active);
  }

  public once<T>(event: string, handler: EventHandler<T>): Unsubscribe {
    this.require('event.subscribe');
    return this.bus.onFrom(this.instanceId, event, handler, true, this.active);
  }

  public off(event: string, handler?: EventHandler<unknown>): void {
    this.require('event.subscribe');
    this.bus.offFrom(this.instanceId, event, handler);
  }

  public dispose(): void {
    this.bus.dispose(this.instanceId);
  }

  private require(permission: string): void {
    if (!this.permissions.includes(permission)) {
      throw new PermissionDeniedError(this.owner, permission);
    }
  }
}
