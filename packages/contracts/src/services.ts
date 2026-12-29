import type { RequestContext } from './request.js';

export enum ServiceScope {
  SINGLETON = 'singleton',
  PLUGIN = 'plugin',
  REQUEST = 'request',
  TRANSIENT = 'transient',
}

export interface ServiceOptions {
  readonly scope?: ServiceScope;
  readonly permissions?: readonly string[];
  readonly internal?: boolean;
}

export interface ServiceResolver {
  resolve<T>(name: string): T;
  has(name: string): boolean;
}

export type ServiceFactory<T> = (services: ServiceResolver, request?: RequestContext) => T;

export interface ServiceContainer extends ServiceResolver {
  provide<T>(name: string, service: T, options?: ServiceOptions): void;
  provideFactory<T>(name: string, factory: ServiceFactory<T>, options?: ServiceOptions): void;
  remove(name: string): void;
  list(): string[];
}

/** Every method of a bridged service becomes awaitable, since cross-isolation calls travel over RPC. */
export type AsyncService<T> = {
  [K in keyof T]: T[K] extends (...args: infer Args) => infer Result
    ? (...args: Args) => Promise<Awaited<Result>>
    : never;
};

/** Explicit asynchronous access to host services from isolated plugins. */
export interface ServiceBridge {
  /** Resolves a host service and returns an async proxy exposing only its callable methods. */
  resolveService<T = unknown>(name: string): Promise<AsyncService<T>>;
  hasService(name: string): Promise<boolean>;
  listServices(): Promise<readonly string[]>;
}
