import type {
  HttpMethod,
  HyperPlugin,
  PluginContext,
  PluginManager,
  RouteDefinition,
  RouteHandler,
  RouteManager,
  RouteRequest,
  RequestMetricsReader,
  PackageBundle,
} from '@hypersoyo/contracts';
import {
  HttpError,
  HyperSOYOError,
  HyperSOYOErrorCode,
  parseBearerToken,
} from '@hypersoyo/contracts';
import type { BaseService } from '@hypersoyo/plugin-base';
import type { LoggerService } from '@hypersoyo/plugin-logger';
import { resolve } from 'node:path';
import { timingSafeEqual } from 'node:crypto';

export default class SystemManagerPlugin implements HyperPlugin {
  private token?: string;
  private context?: PluginContext;
  private routesMounted = false;
  private allowedSourceRoots?: readonly string[];

  public async register(context: PluginContext): Promise<void> {
    this.context = context;
    const configuredToken = context.config['token'];
    if (configuredToken !== undefined) {
      if (typeof configuredToken !== 'string' || configuredToken.length < 16) {
        throw new TypeError('System Manager requires config.token with at least 16 characters');
      }
      this.token = configuredToken;
    }
    if (context.config['registerRoutes'] !== false) {
      await this.mountHttpRoutes(context);
    }
  }

  public isHttpRoutesMounted(): boolean {
    return this.routesMounted;
  }

  public async mountHttpRoutes(context: PluginContext | undefined = this.context): Promise<boolean> {
    if (this.routesMounted) return false;
    if (context === undefined) throw new Error('System Manager is not registered yet');
    const token = context.config['token'] ?? this.token;
    if (typeof token !== 'string' || token.length < 16) {
      throw new TypeError('System Manager requires config.token with at least 16 characters');
    }
    this.token = token;
    this.context = context;
    const configuredRoots = context.config['allowedSourceRoots'];
    if (configuredRoots !== undefined) {
      if (!Array.isArray(configuredRoots) || !configuredRoots.every((item) => typeof item === 'string')) {
        throw new TypeError('System Manager allowedSourceRoots must be a string array');
      }
      this.allowedSourceRoots = configuredRoots.map((item) => resolve(item));
    }
    const plugins = context.services.resolve<PluginManager>('plugin.manager');
    const routeManager = context.services.resolve<RouteManager>('route.manager');
    const requestMetrics = context.services.resolve<RequestMetricsReader>('request.metrics');
    const base = context.services.resolve<BaseService>('base.service');
    const loggers = context.services.resolve<LoggerService>('logger.service');
    const routes: RouteDefinition[] = [];

    const add = (method: HttpMethod, url: string, handler: RouteHandler): void => {
      routes.push({
        method,
        url,
        preHandler: [this.authenticate],
        handler: this.guard(handler),
      });
    };
    const pluginName = (request: RouteRequest): string => {
      const name = request.params['name'];
      if (name === undefined || name.length === 0) {
        throw new HttpError(400, 'INVALID_PLUGIN_NAME', 'Plugin name is required');
      }
      return name;
    };

    add('GET', '/plugins', () => base.success(plugins.list()));
    add('GET', '/plugins/:name', (request) => base.success(plugins.get(pluginName(request))));
    add('POST', '/plugins/:name/enable', async (request) => {
      const name = pluginName(request);
      await plugins.enable(name);
      return base.success(plugins.get(name), 'Plugin enabled');
    });
    add('POST', '/packages/upload', async (request) => {
      const body = typeof request.body === 'object' && request.body !== null && !Array.isArray(request.body)
        ? request.body as Readonly<Record<string, unknown>>
        : undefined;
      if (body?.['bundle'] === undefined || typeof body['bundle'] !== 'object' || body['bundle'] === null) {
        throw new HttpError(400, 'INVALID_PACKAGE_BUNDLE', 'bundle object is required');
      }
      return base.success(
        await plugins.installBundle(body['bundle'] as PackageBundle),
        'Package bundle uploaded and installed',
      );
    });
    add('POST', '/plugins/install', async (request) => {
      const body = typeof request.body === 'object' && request.body !== null && !Array.isArray(request.body)
        ? request.body as Readonly<Record<string, unknown>>
        : undefined;
      const sourceDirectory = body?.['sourceDirectory'];
      const expectedSha256 = body?.['expectedSha256'];
      const signature = body?.['signature'];
      const keyId = body?.['keyId'];
      if (typeof sourceDirectory !== 'string' || sourceDirectory.trim().length === 0 ||
          (expectedSha256 !== undefined && typeof expectedSha256 !== 'string') ||
          (signature !== undefined && typeof signature !== 'string') ||
          (keyId !== undefined && typeof keyId !== 'string')) {
        throw new HttpError(400, 'INVALID_PACKAGE_INSTALL', 'sourceDirectory string is required');
      }
      this.assertSourceAllowed(sourceDirectory);
      return base.success(
        await plugins.install(sourceDirectory, {
          ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
          ...(signature !== undefined ? { signature } : {}),
          ...(keyId !== undefined ? { keyId } : {}),
        }),
        'Plugin installed',
      );
    });
    add('POST', '/plugins/:name/reload', async (request) => {
      const name = pluginName(request);
      return base.success(await plugins.reload(name), 'Plugin reloaded');
    });
    add('POST', '/plugins/:name/update', async (request) => {
      const name = pluginName(request);
      const body = typeof request.body === 'object' && request.body !== null && !Array.isArray(request.body)
        ? request.body as Readonly<Record<string, unknown>>
        : undefined;
      const sourceDirectory = body?.['sourceDirectory'];
      const expectedSha256 = body?.['expectedSha256'];
      const signature = body?.['signature'];
      const keyId = body?.['keyId'];
      if (typeof sourceDirectory !== 'string' || sourceDirectory.trim().length === 0 ||
          (expectedSha256 !== undefined && typeof expectedSha256 !== 'string') ||
          (signature !== undefined && typeof signature !== 'string') ||
          (keyId !== undefined && typeof keyId !== 'string')) {
        throw new HttpError(400, 'INVALID_PACKAGE_UPDATE', 'sourceDirectory string is required');
      }
      this.assertSourceAllowed(sourceDirectory);
      return base.success(
        await plugins.update(name, sourceDirectory, {
          ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
          ...(signature !== undefined ? { signature } : {}),
          ...(keyId !== undefined ? { keyId } : {}),
        }),
        'Plugin updated',
      );
    });
    add('POST', '/plugins/:name/disable', async (request) => {
      const name = pluginName(request);
      await plugins.disable(name);
      return base.success(plugins.get(name), 'Plugin disabled');
    });
    add('DELETE', '/plugins/:name', async (request) => {
      const name = pluginName(request);
      return base.success(await plugins.remove(name), 'Plugin removed from runtime');
    });
    add('GET', '/plugins/:name/logs', (request) => {
      const rawLimit = request.query['limit'];
      const limit = rawLimit === undefined ? 100 : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 0 || limit > 500) {
        throw new HttpError(400, 'INVALID_LOG_LIMIT', 'Log limit must be an integer from 0 to 500');
      }
      return base.success(loggers.history(pluginName(request), limit));
    });
    add('GET', '/routes', () => base.success(routeManager.list()));
    add('GET', '/health', () => {
      const snapshots = plugins.list();
      return base.success({
        status: snapshots.some((plugin) => plugin.state === 'failed') ? 'degraded' : 'ok',
        plugins: snapshots.length,
        routes: routeManager.list().length,
      });
    });
    add('GET', '/metrics', () => {
      const snapshots = plugins.list();
      return base.success({
        uptime: Math.floor(process.uptime()),
        memory: { rss: process.memoryUsage().rss },
        plugins: {
          total: snapshots.length,
          ready: snapshots.filter((plugin) => plugin.state === 'ready').length,
          failed: snapshots.filter((plugin) => plugin.state === 'failed').length,
        },
        routes: routeManager.list().length,
        requests: requestMetrics.snapshot(),
        timestamp: new Date().toISOString(),
      });
    });

    await context.routes.register(routes);
    this.routesMounted = true;
    loggers.forPlugin('manager').info('System Manager routes registered');
    return true;
  }

  public async unmountHttpRoutes(): Promise<boolean> {
    if (!this.routesMounted || this.context === undefined) return false;
    await this.context.routes.unregister();
    this.routesMounted = false;
    this.context.logger.info('System Manager routes unregistered');
    return true;
  }

  public async onDisable(): Promise<void> {
    await this.unmountHttpRoutes();
    delete this.token;
    delete this.allowedSourceRoots;
  }

  public async dispose(): Promise<void> {
    await this.unmountHttpRoutes();
    delete this.token;
    delete this.allowedSourceRoots;
  }

  private assertSourceAllowed(sourceDirectory: string): void {
    if (this.allowedSourceRoots === undefined) return;
    const target = resolve(sourceDirectory);
    const allowed = this.allowedSourceRoots.some((root) =>
      target === root ||
      target.startsWith(`${root}/`) ||
      target.startsWith(`${root}\\`),
    );
    if (!allowed) {
      throw new HttpError(403, 'SOURCE_NOT_ALLOWED', 'Package source directory is outside allowedSourceRoots');
    }
  }

  private readonly authenticate = async (request: RouteRequest): Promise<void> => {
    const principal = request.context.principal;
    if (principal !== undefined) {
      const permissions = principal.permissions ?? [];
      if (!permissions.includes('system.manage') && !permissions.includes('*')) {
        throw new HttpError(403, 'FORBIDDEN', 'Principal lacks system.manage');
      }
    }
    const authorization = request.headers['authorization'];
    if (typeof authorization !== 'string') {
      throw new HttpError(401, 'UNAUTHORIZED', 'Missing Bearer token');
    }
    const provided = parseBearerToken(authorization);
    if (provided === undefined || !this.matches(provided)) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Invalid Bearer token');
    }
  };

  private guard(handler: RouteHandler): RouteHandler {
    return async (request) => {
      try {
        return await handler(request);
      } catch (error) {
        throw this.mapError(error);
      }
    };
  }

  private matches(provided: string): boolean {
    if (this.token === undefined) {
      return false;
    }
    const expectedBuffer = Buffer.from(this.token);
    const providedBuffer = Buffer.from(provided);
    return expectedBuffer.length === providedBuffer.length && timingSafeEqual(expectedBuffer, providedBuffer);
  }

  private mapError(error: unknown): unknown {
    if (error instanceof HttpError) {
      return error;
    }
    if (error instanceof HyperSOYOError) {
      if (error.code === HyperSOYOErrorCode.PLUGIN_NOT_FOUND) {
        return new HttpError(404, 'PLUGIN_NOT_FOUND', error.message, { cause: error });
      }
      if (
        error.code === HyperSOYOErrorCode.DEPENDENCY_RESOLUTION ||
        error.code === HyperSOYOErrorCode.INVALID_PLUGIN_STATE
      ) {
        return new HttpError(409, 'PLUGIN_STATE_CONFLICT', error.message, { cause: error });
      }
      if (error.code === HyperSOYOErrorCode.PLUGIN_INITIALIZATION ||
          error.code === HyperSOYOErrorCode.PLUGIN_BATCH_INITIALIZATION) {
        return new HttpError(422, 'PLUGIN_INITIALIZATION_FAILED', error.message, { cause: error });
      }
      if (error.code === HyperSOYOErrorCode.MANIFEST_VALIDATION) {
        return new HttpError(422, 'PLUGIN_MANIFEST_REJECTED', error.message, { cause: error });
      }
      if (
        error.code === HyperSOYOErrorCode.ROUTE_CONFLICT ||
        error.code === HyperSOYOErrorCode.ROUTE_REGISTRATION ||
        error.code === HyperSOYOErrorCode.DUPLICATE_PLUGIN ||
        error.code === HyperSOYOErrorCode.DUPLICATE_SERVICE
      ) {
        return new HttpError(409, 'PLUGIN_CONFLICT', error.message, { cause: error });
      }
      if (error.code === HyperSOYOErrorCode.PLUGIN_PACKAGE) {
        return new HttpError(422, 'PLUGIN_PACKAGE_REJECTED', error.message, { cause: error });
      }
      if (error.code === HyperSOYOErrorCode.PLUGIN_DRAIN_TIMEOUT) {
        return new HttpError(504, 'PLUGIN_DRAIN_TIMEOUT', error.message, { cause: error });
      }
      if (error.code === HyperSOYOErrorCode.PERMISSION_DENIED) {
        return new HttpError(403, 'FORBIDDEN', error.message, { cause: error });
      }
    }
    return error;
  }
}
