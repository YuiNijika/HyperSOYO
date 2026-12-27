import { createCoreKernel, type CoreKernel } from '@hypersoyo/core';
import { FastifyAdapter } from '@hypersoyo/fastify';
import { createInMemoryTelemetry } from '@hypersoyo/plugin-telemetry';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefinition, createMetadata, silentLogger } from '../helpers.js';

let kernel: CoreKernel | undefined;
let adapter: FastifyAdapter | undefined;

afterEach(async () => {
  await adapter?.close().catch(() => undefined);
  adapter = undefined;
  kernel = undefined;
});

describe('Telemetry official plugin', () => {
  it('exports OpenTelemetry spans and serves protected Prometheus metrics with lifecycle cleanup', async () => {
    const token = '{{SECRET_c4rn3zwk}}';
    const memory = createInMemoryTelemetry();
    const exporter = memory.exporter;
    kernel = createCoreKernel({ logger: silentLogger, config: { telemetry: { token } } });
    adapter = new FastifyAdapter(kernel);
    await kernel.register([
      {
        metadata: createMetadata('telemetry', {
          version: '0.1.0',
          type: 'system',
          permissions: ['route.register'],
          routes: { prefix: '/telemetry' },
        }),
        instance: memory.plugin,
      },
      createDefinition('app', {
        async register(context) {
          await context.routes.register([
            { method: 'GET', url: '/hello', handler: () => ({ ok: true }) },
            { method: 'GET', url: '/broken', handler: () => { throw new Error('span failure'); } },
          ]);
        },
      }, { permissions: ['route.register'] }),
    ]);

    expect((await adapter.server.inject({ method: 'GET', url: '/api/hello' })).statusCode).toBe(200);
    expect((await adapter.server.inject({ method: 'GET', url: '/api/hello' })).statusCode).toBe(200);
    expect((await adapter.server.inject({ method: 'GET', url: '/api/broken' })).statusCode).toBe(500);
    expect((await adapter.server.inject({ method: 'GET', url: '/telemetry/metrics' })).statusCode).toBe(401);

    const prometheus = await adapter.server.inject({
      method: 'GET',
      url: '/telemetry/metrics',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(prometheus.statusCode).toBe(200);
    expect(prometheus.headers['content-type']).toContain('text/plain');
    expect(prometheus.body).toContain('hypersoyo_http_requests_total{method="GET",route="GET /api/hello",status="200"} 2');
    expect(prometheus.body).toContain('hypersoyo_http_request_duration_seconds_bucket');

    const spans = exporter.getFinishedSpans();
    expect(spans.filter((span) => span.name === 'http.request').length).toBeGreaterThanOrEqual(4);
    expect(spans.some((span) => span.attributes['http.route'] === 'GET /api/hello')).toBe(true);
    expect(spans.some((span) => span.attributes['http.response.status_code'] === 500 && span.status.code === 2)).toBe(true);

    await kernel.plugins.disable('telemetry');
    const beforeCount = exporter.getFinishedSpans().length;
    expect((await adapter.server.inject({ method: 'GET', url: '/telemetry/metrics' })).statusCode).toBe(404);
    expect((await adapter.server.inject({ method: 'GET', url: '/api/hello' })).statusCode).toBe(200);
    expect(exporter.getFinishedSpans()).toHaveLength(beforeCount);
    expect(kernel.telemetry.renderPrometheus()).toContain('hypersoyo_http_requests_total');
  });
});
