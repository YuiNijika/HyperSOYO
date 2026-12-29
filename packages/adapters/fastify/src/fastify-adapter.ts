import { HttpError } from '@hypersoyo/contracts';
import type { HttpFeatureRequest, RouteMiddleware } from '@hypersoyo/contracts';
import type { FastifyRequest } from 'fastify';
import type { CoreKernel } from '@hypersoyo/core';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyServerOptions } from 'fastify';
import { DynamicRouteGateway } from './dynamic-route-gateway.js';
import { GatewayHttpError } from './errors.js';

export interface FastifyAdapterOptions {
  readonly logger?: boolean;
  readonly middleware?: readonly RouteMiddleware[];
  readonly bodyLimit?: number;
  readonly requestTimeoutMs?: number;
  readonly forceCloseConnections?: boolean | 'idle';
  /** Trust proxy headers for request.ip and request.protocol; enable only behind a trusted reverse proxy. */
  readonly trustProxy?: FastifyServerOptions['trustProxy'];
  readonly configure?: (server: FastifyInstance) => void;
}

export interface ListenOptions {
  readonly port: number;
  readonly host?: string;
}

export class FastifyAdapter {
  public readonly server: FastifyInstance;
  private readonly gateway: DynamicRouteGateway;
  private closePromise: Promise<void> | undefined;

  public constructor(private readonly kernel: CoreKernel, options: FastifyAdapterOptions = {}) {
    this.server = Fastify({
      logger: options.logger ?? false,
      requestIdHeader: 'x-request-id',
      bodyLimit: options.bodyLimit ?? 16 * 1024 * 1024,
      ...(options.requestTimeoutMs !== undefined ? { requestTimeout: options.requestTimeoutMs } : {}),
      forceCloseConnections: options.forceCloseConnections ?? true,
      ...(options.trustProxy !== undefined ? { trustProxy: options.trustProxy } : {}),
    });
    options.configure?.(this.server);
    this.server.addHook('onRequest', async (request, reply) => {
      const response = await this.kernel.http.runRequest(this.featureRequest(request));
      if (response !== undefined) {
        for (const [name, value] of Object.entries(response.headers)) {
          void reply.header(name, value);
        }
        return reply.code(response.statusCode).send(response.body);
      }
    });
    this.server.addHook('onSend', async (request, reply, payload) => {
      await this.kernel.http.runSend(this.featureRequest(request), {
        statusCode: reply.statusCode,
        setHeader: (name, value) => {
          void reply.header(name, value);
        },
      });
      return payload;
    });
    this.gateway = new DynamicRouteGateway(kernel, options.middleware ?? []);
    this.server.all('/*', async (request, reply) => this.gateway.handle(request, reply));
    this.server.setNotFoundHandler((_request, reply) => {
      void reply.code(404).send({ code: 404, message: 'NOT_FOUND', data: null });
    });
    this.server.setErrorHandler((error, request, reply) => {
      if (error instanceof HttpError) {
        void reply.code(error.statusCode).send({
          code: error.statusCode,
          message: error.responseCode,
          data: null,
        });
        return;
      }
      if (error instanceof GatewayHttpError) {
        void reply.code(error.statusCode).send({
          code: error.statusCode,
          message: error.code,
          data: { issues: error.issues },
        });
        return;
      }
      request.log.error({ err: error, requestId: request.id }, 'Plugin route failed');
      void reply.code(500).send({ code: 500, message: 'PLUGIN_ROUTE_ERROR', data: null });
    });
  }

  private featureRequest(request: FastifyRequest): HttpFeatureRequest {
    const url = request.raw.url ?? '/';
    return {
      method: request.method,
      url,
      path: new URL(url, 'http://hypersoyo.local').pathname,
      headers: request.headers,
      ip: request.ip,
      secure: request.protocol === 'https',
    };
  }

  public async listen(options: ListenOptions): Promise<string> {
    return this.server.listen({
      port: options.port,
      host: options.host ?? '127.0.0.1',
    });
  }

  public close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.closePromise = (async () => {
      // Drain plugins first (with bounded timeout); server.close() before shutdown would wait forever on hung routes.
      const shutdownErrors = await Promise.allSettled([this.kernel.shutdown()]);
      await this.server.close();
      const failed = shutdownErrors.find((item): item is PromiseRejectedResult => item.status === 'rejected');
      if (failed !== undefined) throw failed.reason;
    })();
    return this.closePromise;
  }
}
