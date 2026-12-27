import type { HttpMethod, RequestContext } from './request.js';

export type { HttpMethod } from './request.js';

export interface RouteRequest {
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, unknown>>;
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly context: RequestContext;
}

export type RouteHandler = (request: RouteRequest) => unknown | Promise<unknown>;
export type Middleware = (request: RouteRequest) => void | Promise<void>;
export type NextMiddleware = () => Promise<unknown>;
export type RouteMiddleware = (
  request: RouteRequest,
  next: NextMiddleware,
) => unknown | Promise<unknown>;

const ROUTE_RESPONSE_MARKER = Symbol('hypersoyo.route-response');

/** Transport-neutral response metadata. JSON serialization only exposes the body. */
export type RouteHeaderValue = string | readonly string[];

export interface RouteResponse<T> {
  readonly [ROUTE_RESPONSE_MARKER]: true;
  readonly statusCode: number;
  readonly body: T;
  readonly headers: Readonly<Record<string, RouteHeaderValue>>;
}

export function createRouteResponse<T>(
  statusCode: number,
  body: T,
  headers: Readonly<Record<string, RouteHeaderValue>> = {},
): RouteResponse<T> {
  if (!Number.isInteger(statusCode) || statusCode < 200 || statusCode > 599) {
    throw new RangeError('Route response statusCode must be an integer from 200 to 599');
  }
  return Object.freeze({
    [ROUTE_RESPONSE_MARKER]: true as const,
    statusCode,
    body,
    headers: Object.freeze({ ...headers }),
  });
}

export function isRouteResponse(value: unknown): value is RouteResponse<unknown> {
  return typeof value === 'object' && value !== null && ROUTE_RESPONSE_MARKER in value;
}

export interface RouteSchema {
  readonly params?: unknown;
  readonly query?: unknown;
  readonly body?: unknown;
  /** Backward-compatible default response schema. */
  readonly response?: unknown;
  /** Status-specific schemas take precedence over response. */
  readonly responses?: Readonly<Record<number, unknown>>;
}

export interface RouteSecurityRequirement {
  readonly scheme: string;
  readonly scopes?: readonly string[];
}

export interface RouteDocumentation {
  readonly summary?: string;
  readonly description?: string;
  readonly operationId?: string;
  readonly tags?: readonly string[];
  readonly deprecated?: boolean;
  readonly security?: readonly RouteSecurityRequirement[];
}

export interface RouteDefinition {
  readonly method: HttpMethod;
  readonly url: string;
  readonly handler: RouteHandler;
  readonly schema?: RouteSchema;
  readonly preHandler?: readonly Middleware[];
  readonly middleware?: readonly RouteMiddleware[];
  readonly documentation?: RouteDocumentation;
  readonly config?: Readonly<Record<string, unknown>>;
}

export interface RouteInfo {
  readonly pluginName: string;
  readonly method: HttpMethod;
  readonly url: string;
}

export interface RouteDocument extends RouteInfo {
  readonly schema?: RouteSchema;
  readonly documentation?: RouteDocumentation;
}

/** Context-bound registry. The owning plugin is supplied by the kernel. */
export interface RouteRegistry {
  register(routes: readonly RouteDefinition[]): Promise<void>;
  unregister(): Promise<void>;
  replace(routes: readonly RouteDefinition[]): Promise<void>;
  use(middleware: readonly RouteMiddleware[]): Promise<void>;
  list(): RouteInfo[];
}

/** Kernel-facing route manager used by the dynamic gateway. */
export interface RouteManager {
  register(pluginName: string, routes: readonly RouteDefinition[]): Promise<void>;
  unregister(pluginName: string): Promise<void>;
  replace(pluginName: string, routes: readonly RouteDefinition[]): Promise<void>;
  use(pluginName: string, middleware: readonly RouteMiddleware[]): Promise<void>;
  list(pluginName?: string): RouteInfo[];
  document(pluginName?: string): RouteDocument[];
}
