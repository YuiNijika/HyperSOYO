export interface EventEnvelope<T> {
  readonly name: string;
  readonly payload: T;
  readonly source: string;
  readonly timestamp: number;
}

export type EventHandler<T> = (event: EventEnvelope<T>) => void | Promise<void>;
export type Unsubscribe = () => void;

export interface EventBus {
  emit<T>(event: string, payload: T): Promise<void>;
  on<T>(event: string, handler: EventHandler<T>): Unsubscribe;
  once<T>(event: string, handler: EventHandler<T>): Unsubscribe;
  off(event: string, handler?: EventHandler<unknown>): void;
}
