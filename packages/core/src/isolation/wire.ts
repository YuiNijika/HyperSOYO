import type {
  DatabaseDriverName,
  HttpMethod,
  PluginMetadata,
  RequestContext,
  RequestPrincipal,
  RouteDefinition,
  RouteDocumentation,
  RouteRequest,
  RouteSchema,
} from '@hypersoyo/contracts';
import { createRouteResponse, isRouteResponse } from '@hypersoyo/contracts';

export type WireDatabaseAccess = 'read' | 'write';

export interface WireDatabaseConnection {
  readonly driver: DatabaseDriverName;
  readonly access: WireDatabaseAccess;
}

export interface WireDatabaseInfo {
  readonly connections: Readonly<Record<string, WireDatabaseConnection>>;
}

export interface WireRoute {
  readonly id: string;
  readonly method: HttpMethod;
  readonly url: string;
  readonly schema?: RouteSchema;
  readonly documentation?: RouteDocumentation;
  readonly config?: Readonly<Record<string, unknown>>;
}

export interface WireRequestContext {
  readonly id: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly url: string;
  readonly ip: string;
  readonly plugin: string;
  readonly principal?: RequestPrincipal;
  readonly aborted?: boolean;
}

export interface WireRouteRequest {
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, unknown>>;
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly context: WireRequestContext;
}

export function metadataClone(metadata: PluginMetadata): PluginMetadata {
  return structuredClone(metadata);
}

export function toWireRoute(id: string, route: RouteDefinition): WireRoute {
  return {
    id,
    method: route.method,
    url: route.url,
    ...(route.schema !== undefined ? { schema: structuredClone(route.schema) } : {}),
    ...(route.documentation !== undefined ? { documentation: structuredClone(route.documentation) } : {}),
    ...(route.config !== undefined ? { config: structuredClone(route.config) } : {}),
  };
}

export function toWireRequest(request: RouteRequest): WireRouteRequest {
  return {
    params: request.params,
    query: structuredClone(request.query),
    body: structuredClone(request.body),
    headers: request.headers,
    context: {
      id: request.context.id,
      method: request.context.method,
      path: request.context.path,
      url: request.context.url,
      ip: request.context.ip,
      plugin: request.context.plugin,
      ...(request.context.principal !== undefined ? { principal: structuredClone(request.context.principal) } : {}),
      ...(request.context.signal.aborted ? { aborted: true } : {}),
    },
  };
}

interface WireWrappedResponse {
  readonly __hypersoyoWireResponse: true;
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, import('@hypersoyo/contracts').RouteHeaderValue>>;
  readonly body: unknown;
}

export function toWireResult(value: unknown): unknown {
  if (isRouteResponse(value)) {
    const wrapped: WireWrappedResponse = {
      __hypersoyoWireResponse: true,
      statusCode: value.statusCode,
      headers: value.headers,
      body: structuredClone(value.body),
    };
    return wrapped;
  }
  return structuredClone(value);
}

export function fromWireResult(value: unknown): unknown {
  if (typeof value === 'object' && value !== null && '__hypersoyoWireResponse' in value) {
    const wrapped = value as WireWrappedResponse;
    return createRouteResponse(wrapped.statusCode, wrapped.body, wrapped.headers);
  }
  return value;
}

export function createWorkerRequestContext(
  wire: WireRequestContext,
  plugin: string,
  logger: RouteRequest['context']['logger'],
  services: RouteRequest['context']['services'],
  signal: AbortSignal,
): RequestContext {
  const state = new Map<string, unknown>();
  let principal = wire.principal;
  return {
    id: wire.id,
    method: wire.method,
    path: wire.path,
    url: wire.url,
    ip: wire.ip,
    plugin,
    signal,
    logger,
    services,
    get principal() { return principal; },
    get: <T>(key: string) => state.get(key) as T | undefined,
    require: <T>(key: string) => {
      if (!state.has(key)) throw new Error(`Worker request state missing: ${key}`);
      return state.get(key) as T;
    },
    set: (key, value) => { state.set(key, value); },
    setPrincipal: (value) => { principal = value; },
  };
}
