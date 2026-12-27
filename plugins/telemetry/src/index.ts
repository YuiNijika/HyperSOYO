import type {
  HyperPlugin,
  Middleware,
  PluginContext,
  TelemetryAwarePlugin,
  TelemetryController,
  TelemetryTraceBackend,
} from '@hypersoyo/contracts';
import { createRouteResponse, HttpError } from '@hypersoyo/contracts';
import { SpanStatusCode } from '@opentelemetry/api';
import {
  BatchSpanProcessor,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import type { SpanExporter, SpanProcessor } from '@opentelemetry/sdk-trace';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { timingSafeEqual } from 'node:crypto';

export interface TelemetryPluginOptions {
  readonly spanExporter?: SpanExporter;
  readonly spanProcessor?: SpanProcessor;
}

export function createInMemoryTelemetry(): {
  plugin: TelemetryPlugin;
  exporter: InMemorySpanExporter;
} {
  const exporter = new InMemorySpanExporter();
  return { plugin: new TelemetryPlugin({ spanExporter: exporter }), exporter };
}

export default class TelemetryPlugin implements HyperPlugin, TelemetryAwarePlugin {
  private controller?: TelemetryController;
  private provider: TracerProvider | undefined;
  private backend: TelemetryTraceBackend | undefined;

  public constructor(private readonly options: TelemetryPluginOptions = {}) {}

  public attachTelemetry(controller: TelemetryController): void {
    this.controller = controller;
  }

  public async register(context: PluginContext): Promise<void> {
    if (this.controller === undefined) {
      throw new TypeError('TelemetryPlugin requires a CoreKernel with DefaultTelemetry');
    }
    const endpoint = context.config['otlpEndpoint'];
    if (endpoint !== undefined && typeof endpoint !== 'string') {
      throw new TypeError('telemetry.otlpEndpoint must be a string URL');
    }
    const processor = this.options.spanProcessor ?? (
      this.options.spanExporter !== undefined
        ? new SimpleSpanProcessor({ exporter: this.options.spanExporter })
        : typeof endpoint === 'string'
          ? new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: endpoint }) })
          : undefined
    );
    this.provider = new TracerProvider(processor === undefined ? {} : { spanProcessors: [processor] });
    const tracer = this.provider.getTracer('hypersoyo', '0.1.0');
    const backend: TelemetryTraceBackend = {
      startSpan: (name, attributes) => {
        const span = tracer.startSpan(name, attributes !== undefined ? { attributes } : {});
        return {
          setAttribute: (key, value) => { span.setAttribute(key, value); },
          recordError: (error) => {
            const normalized = error instanceof Error ? error : new Error(String(error));
            span.recordException(normalized);
            span.setStatus({ code: SpanStatusCode.ERROR, message: normalized.message });
          },
          end: () => { span.end(); },
        };
      },
    };
    this.backend = backend;
    this.controller.setTraceBackend(backend);

    const rawToken = context.config['token'];
    if (rawToken !== undefined) {
      if (typeof rawToken !== 'string' || rawToken.length < 16) {
        throw new TypeError('telemetry.token must contain at least 16 characters');
      }
      await context.routes.register([{
        method: 'GET',
        url: '/metrics',
        preHandler: [this.authenticate(rawToken)],
        documentation: {
          summary: 'Prometheus HTTP metrics',
          security: [{ scheme: 'bearerAuth' }],
        },
        handler: () => createRouteResponse(200, this.controller!.renderPrometheus(), {
          'content-type': 'text/plain; version=0.0.4; charset=utf-8',
        }),
      }]);
    }
  }

  public async onDisable(): Promise<void> {
    await this.release();
  }

  public async dispose(): Promise<void> {
    await this.release();
  }

  private async release(): Promise<void> {
    if (this.backend !== undefined && this.controller !== undefined) {
      this.controller.detachTraceBackend(this.backend);
    }
    this.backend = undefined;
    if (this.provider !== undefined) {
      const provider = this.provider;
      this.provider = undefined;
      await provider.shutdown();
    }
  }

  private authenticate(token: string): Middleware {
    const expected = Buffer.from(token);
    return async (request) => {
      const authorization = request.headers['authorization'];
      const provided = typeof authorization === 'string' && authorization.startsWith('Bearer ')
        ? authorization.slice(7)
        : '';
      const actual = Buffer.from(provided);
      if (provided.length === 0 || expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Invalid telemetry token');
      }
    };
  }
}
