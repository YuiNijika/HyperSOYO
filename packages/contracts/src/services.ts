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
