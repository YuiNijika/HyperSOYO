import type {
  HttpFeatureRequest,
  HttpFeatureResponse,
  HyperPlugin,
  PluginContext,
} from '@hypersoyo/contracts';

export interface CorsOptions {
  readonly enabled?: boolean;
  readonly origins?: string | readonly string[];
  readonly allowMethods?: readonly string[];
  readonly allowHeaders?: readonly string[];
  readonly exposeHeaders?: readonly string[];
  readonly credentials?: boolean;
  readonly maxAge?: number;
}

export interface HeadersOptions {
  readonly enabled?: boolean;
  readonly contentSecurityPolicy?: string;
  readonly hsts?: boolean;
}

export interface RateLimitOptions {
  readonly enabled?: boolean;
  readonly limit?: number;
  readonly windowSeconds?: number;
}

interface ResolvedSecurityOptions {
  readonly cors: {
    readonly enabled: boolean;
    readonly origins: string | readonly string[];
    readonly allowMethods: readonly string[];
    readonly allowHeaders: readonly string[];
    readonly exposeHeaders: readonly string[];
    readonly credentials: boolean;
    readonly maxAge: number;
  };
  readonly headers: HeadersOptions;
  readonly rateLimit: {
    readonly enabled: boolean;
    readonly limit: number;
    readonly windowMs: number;
  };
}

interface RateEntry {
  count: number;
  expiresAt: number;
}

/** Security hooks use the reserved kernel phase and cannot be preempted or overwritten. */
const SECURITY_PHASE = { phase: 'security' } as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown, fallback: readonly string[]): readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? value
    : fallback;
}

function positiveInteger(value: unknown, fallback: number, max: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= max
    ? value
    : fallback;
}

export function resolveSecurityOptions(config: Readonly<Record<string, unknown>>): ResolvedSecurityOptions {
  const corsConfig: CorsOptions = isRecord(config['cors']) ? config['cors'] : {};
  const headersConfig: HeadersOptions = isRecord(config['headers']) ? config['headers'] : {};
  const rateConfig: RateLimitOptions = isRecord(config['rateLimit']) ? config['rateLimit'] : {};
  const origins = corsConfig.origins;
  if (origins !== undefined && typeof origins !== 'string' &&
      (!Array.isArray(origins) || !origins.every((item) => typeof item === 'string'))) {
    throw new TypeError('CORS origins must be a string or string array');
  }
  const resolvedOrigins = origins ?? [];
  if (corsConfig.credentials === true && isWildcardOrigin(resolvedOrigins)) {
    throw new TypeError('CORS credentials cannot be combined with wildcard origin');
  }
  const maxAge = typeof corsConfig.maxAge === 'number' && corsConfig.maxAge >= 0
    ? Math.trunc(corsConfig.maxAge)
    : 600;
  const windowSeconds = positiveInteger(rateConfig.windowSeconds, 60, 86_400);
  return {
    cors: {
      enabled: corsConfig.enabled ?? true,
      origins: resolvedOrigins,
      allowMethods: stringArray(corsConfig.allowMethods, ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']),
      allowHeaders: stringArray(corsConfig.allowHeaders, ['Authorization', 'Content-Type', 'X-Request-Id']),
      exposeHeaders: stringArray(corsConfig.exposeHeaders, ['X-Request-Id']),
      credentials: corsConfig.credentials ?? false,
      maxAge,
    },
    headers: {
      enabled: headersConfig.enabled ?? true,
      ...(typeof headersConfig.contentSecurityPolicy === 'string'
        ? { contentSecurityPolicy: headersConfig.contentSecurityPolicy }
        : {}),
      hsts: headersConfig.hsts ?? false,
    },
    rateLimit: {
      enabled: rateConfig.enabled ?? false,
      limit: positiveInteger(rateConfig.limit, 100, 100_000),
      windowMs: windowSeconds * 1000,
    },
  };
}

function header(request: HttpFeatureRequest, name: string): string | undefined {
  const value = request.headers[name.toLowerCase()];
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.join(', ');
  return undefined;
}

function isWildcardOrigin(configured: string | readonly string[]): boolean {
  return configured === '*' || (typeof configured !== 'string' && configured.includes('*'));
}

function allowedOrigin(origin: string, configured: string | readonly string[]): string | undefined {
  if (configured === '*') {
    return '*';
  }
  const candidates = typeof configured === 'string' ? [configured] : configured;
  if (candidates.includes('*')) return origin;
  return candidates.includes(origin) ? origin : undefined;
}

function errorResponse(statusCode: number, message: string, headers: Record<string, string> = {}): HttpFeatureResponse {
  return {
    statusCode,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
    body: { code: statusCode, message, data: null },
  };
}

export default class SecurityPlugin implements HyperPlugin {
  private readonly rates = new Map<string, RateEntry>();

  public async register(context: PluginContext): Promise<void> {
    const options = resolveSecurityOptions(context.config);
    context.http.onRequest((request) => {
      if (options.cors.enabled) {
        const origin = header(request, 'origin');
        const requestedMethod = header(request, 'access-control-request-method');
        const preflight = request.method === 'OPTIONS' && requestedMethod !== undefined;
        if (preflight) {
          const resolved = origin === undefined ? undefined : allowedOrigin(origin, options.cors.origins);
          if (resolved === undefined || requestedMethod === undefined ||
              !options.cors.allowMethods.includes(requestedMethod)) {
            return errorResponse(403, 'CORS_FORBIDDEN');
          }
          return {
            statusCode: 204,
            headers: this.corsHeaders(resolved, options),
            body: undefined,
          };
        }
      }

      if (options.rateLimit.enabled) {
        const now = Date.now();
        const current = this.rates.get(request.ip);
        const needsNewEntry = current === undefined || current.expiresAt <= now;
        if (needsNewEntry && this.rates.size >= 10_000) {
          for (const [key, entry] of this.rates) {
            if (entry.expiresAt <= now) this.rates.delete(key);
          }
          if (this.rates.size >= 10_000) {
            return errorResponse(429, 'RATE_LIMITED', { 'retry-after': '1' });
          }
        }
        const entry = needsNewEntry
          ? { count: 0, expiresAt: now + options.rateLimit.windowMs }
          : current;
        entry.count += 1;
        this.rates.set(request.ip, entry);
        if (entry.count > options.rateLimit.limit) {
          const retry = Math.max(1, Math.ceil((entry.expiresAt - now) / 1000));
          return errorResponse(429, 'RATE_LIMITED', { 'retry-after': String(retry) });
        }
      }
      return undefined;
    }, SECURITY_PHASE);

    context.http.onSend((request, response) => {
      if (options.cors.enabled) {
        const origin = header(request, 'origin');
        if (origin !== undefined) {
          const resolved = allowedOrigin(origin, options.cors.origins);
          if (resolved !== undefined) {
            response.setHeader('access-control-allow-origin', resolved);
            response.setHeader('vary', 'Origin');
            if (options.cors.credentials) response.setHeader('access-control-allow-credentials', 'true');
            if (options.cors.exposeHeaders.length > 0) {
              response.setHeader('access-control-expose-headers', options.cors.exposeHeaders.join(', '));
            }
          }
        }
      }
      if (options.headers.enabled) {
        response.setHeader('x-content-type-options', 'nosniff');
        response.setHeader('x-frame-options', 'DENY');
        response.setHeader('referrer-policy', 'no-referrer');
        response.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=()');
        if (options.headers.contentSecurityPolicy !== undefined) {
          response.setHeader('content-security-policy', options.headers.contentSecurityPolicy);
        }
        if (options.headers.hsts && request.secure) {
          response.setHeader('strict-transport-security', 'max-age=31536000');
        }
      }
    }, SECURITY_PHASE);
  }

  public async onDisable(): Promise<void> {
    this.rates.clear();
  }

  public async dispose(): Promise<void> {
    this.rates.clear();
  }

  private corsHeaders(origin: string, options: ResolvedSecurityOptions): Record<string, string> {
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': options.cors.allowMethods.join(', '),
      'access-control-allow-headers': options.cors.allowHeaders.join(', '),
      'access-control-max-age': String(options.cors.maxAge),
      ...(options.cors.credentials ? { 'access-control-allow-credentials': 'true' } : {}),
      vary: 'Origin',
    };
  }
}
