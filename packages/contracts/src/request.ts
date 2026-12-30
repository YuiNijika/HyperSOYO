import type { Logger } from './logger.js';
import type { ServiceResolver } from './services.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' | 'HEAD';

/** Parses an RFC 6750 Bearer token with a case-insensitive scheme. */
export function parseBearerToken(authorization: unknown): string | undefined {
  if (typeof authorization !== 'string') return undefined;
  const match = /^Bearer ([^\s]+)$/i.exec(authorization);
  return match?.[1];
}

export interface RequestPrincipal {
  readonly subject: string;
  readonly roles?: readonly string[];
  readonly permissions?: readonly string[];
  readonly claims?: Readonly<Record<string, unknown>>;
}

export interface RequestContextOptions {
  readonly id: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly url: string;
  readonly ip: string;
  readonly plugin: string;
  readonly signal: AbortSignal;
  readonly logger: Logger;
  readonly services: ServiceResolver;
}

/** Mutable only inside the current request. State and services are never shared across requests. */
export interface RequestContext {
  readonly id: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly url: string;
  readonly ip: string;
  readonly plugin: string;
  readonly signal: AbortSignal;
  readonly logger: Logger;
  readonly services: ServiceResolver;
  readonly principal: RequestPrincipal | undefined;
  get<T>(key: string): T | undefined;
  require<T>(key: string): T;
  set<T>(key: string, value: T): void;
  setPrincipal(principal: RequestPrincipal): void;
}
