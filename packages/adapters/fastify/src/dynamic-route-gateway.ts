import type {
  HttpMethod,
  RouteMiddleware,
  RouteRequest,
  RouteSchema,
} from '@hypersoyo/contracts';
import { HttpError, isRouteResponse } from '@hypersoyo/contracts';
import type { CoreKernel } from '@hypersoyo/core';
import { composeMiddleware } from '@hypersoyo/core';
import { performance } from 'node:perf_hooks';
import type { TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { GatewayHttpError, RequestValidationError, ResponseValidationError } from './errors.js';

export class DynamicRouteGateway {
  public constructor(
    private readonly kernel: CoreKernel,
    private readonly globalMiddleware: readonly RouteMiddleware[] = [],
  ) {}

  public async handle(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    this.kernel.metrics.begin();
    const startedAt = performance.now();
    const tracking: { route: string; release?: () => void } = { route: 'UNMATCHED' };
    const span = this.kernel.telemetry.startSpan('http.request', {
      'http.request.method': request.method,
    });
    let failure: unknown;
    try {
      return await this.dispatch(request, reply, tracking);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      tracking.release?.();
      const durationMs = performance.now() - startedAt;
      const statusCode = failure !== undefined
        ? failure instanceof HttpError || failure instanceof GatewayHttpError ? failure.statusCode : 500
        : reply.statusCode;
      span.setAttribute('http.route', tracking.route);
      span.setAttribute('http.response.status_code', statusCode);
      if (failure !== undefined) span.recordError(failure);
      span.end();
      this.kernel.telemetry.recordHttpRequest({
        method: request.method,
        route: tracking.route,
        statusCode,
        durationMs,
      });
      this.kernel.metrics.end(tracking.route, durationMs, failure !== undefined);
    }
  }

  private async dispatch(
    request: FastifyRequest,
    reply: FastifyReply,
    tracking: { route: string; release?: () => void },
  ): Promise<FastifyReply> {
    const requestId = String(request.id);
    void reply.header('x-request-id', requestId);
    const rawUrl = request.raw.url ?? '/';
    const path = new URL(rawUrl, 'http://hypersoyo.local').pathname;
    const match = this.kernel.routes.match(request.method as HttpMethod, path);
    if (match === undefined) {
      return reply.code(404).send({ code: 404, message: 'NOT_FOUND', data: null });
    }
    tracking.route = `${match.definition.method} ${match.definition.url}`;
    const release = this.kernel.requests.begin(match.pluginName);
    if (release === undefined) {
      return reply.header('retry-after', '1').code(503).send({
        code: 503,
        message: 'PLUGIN_DRAINING',
        data: null,
      });
    }
    tracking.release = release;

    const abort = new AbortController();
    const onAborted = (): void => abort.abort(new Error('Client aborted the request'));
    const onClose = (): void => {
      if (!reply.raw.writableFinished) {
        abort.abort(new Error('Client disconnected before the response completed'));
      }
    };
    request.raw.once('aborted', onAborted);
    reply.raw.once('close', onClose);
    try {
      const schema = match.definition.schema;
      const params = this.validateInput('params', schema?.params, match.params);
      const query = this.validateInput('query', schema?.query, this.query(request));
      const body = this.validateInput('body', schema?.body, request.body);
      const context = this.kernel.createRequestContext({
        id: requestId,
        method: match.definition.method,
        path,
        url: rawUrl,
        ip: request.ip,
        plugin: match.pluginName,
        signal: abort.signal,
      });
      const routeRequest: RouteRequest = {
        params: params as Readonly<Record<string, string>>,
        query: query as Readonly<Record<string, unknown>>,
        body,
        headers: request.headers,
        context,
      };

      const terminal = async (current: RouteRequest): Promise<unknown> => {
        for (const middleware of match.definition.preHandler ?? []) {
          await middleware(current);
        }
        return match.definition.handler(current);
      };
      const execute = composeMiddleware([
        ...this.globalMiddleware,
        ...this.kernel.routes.middleware(match.pluginName),
        ...(match.definition.middleware ?? []),
      ], terminal);
      const result = await execute(routeRequest);
      const response = isRouteResponse(result) ? result : undefined;
      const responseBody = response === undefined ? result : response.body;
      const statusCode = response?.statusCode ?? (result === undefined ? 204 : 200);
      this.validateResponse(schema, responseBody, statusCode);

      if (response !== undefined) {
        for (const [name, value] of Object.entries(response.headers)) {
          void reply.header(name, Array.isArray(value) ? [...value] : value);
        }
      }
      if (responseBody === undefined || statusCode === 204 || statusCode === 304) {
        return reply.code(statusCode).send();
      }
      return reply.code(statusCode).send(responseBody);
    } finally {
      request.raw.off('aborted', onAborted);
      reply.raw.off('close', onClose);
    }
  }

  private query(request: FastifyRequest): Readonly<Record<string, unknown>> {
    if (typeof request.query !== 'object' || request.query === null) {
      return {};
    }
    return request.query as Readonly<Record<string, unknown>>;
  }

  private validateInput(location: string, schema: unknown, value: unknown): unknown {
    if (schema === undefined) {
      return value;
    }
    try {
      const cloned = structuredClone(value);
      const converted =
        location === 'params' ? cloned : Value.Convert(schema as TSchema, cloned);
      if (!Value.Check(schema as TSchema, converted)) {
        throw new RequestValidationError(location, this.issues(schema, converted));
      }
      return converted;
    } catch (error) {
      if (error instanceof RequestValidationError) {
        throw error;
      }
      throw new RequestValidationError(location, [], error);
    }
  }

  private validateResponse(schema: RouteSchema | undefined, value: unknown, statusCode: number): void {
    const responseSchema = schema?.responses?.[statusCode] ?? schema?.response;
    if (responseSchema === undefined || value === undefined) {
      return;
    }
    if (!Value.Check(responseSchema as TSchema, value)) {
      throw new ResponseValidationError(this.issues(responseSchema, value));
    }
  }

  private issues(schema: unknown, value: unknown): unknown[] {
    return [...Value.Errors(schema as TSchema, value)].map((issue) => ({
      path: issue.path,
      message: issue.message,
    }));
  }
}
