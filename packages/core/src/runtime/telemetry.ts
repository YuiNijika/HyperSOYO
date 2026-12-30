import type {
  HttpRequestTelemetry,
  TelemetryAttributes,
  TelemetryController,
  TelemetryTraceBackend,
  TraceSpanHandle,
} from '@hypersoyo/contracts';

const BUCKET_SECONDS = [0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;

interface CounterEntry {
  readonly labels: Readonly<Record<string, string>>;
  value: number;
}

interface HistogramEntry {
  readonly labels: Readonly<Record<string, string>>;
  readonly buckets: number[];
  sumSeconds: number;
  count: number;
}

function labelsKey(labels: Readonly<Record<string, string>>): string {
  return JSON.stringify(Object.keys(labels).sort().map((key) => [key, labels[key]]));
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/"/g, '\\"');
}

function formatLabels(labels: Readonly<Record<string, string>>, extra?: Readonly<Record<string, string>>): string {
  const merged = { ...labels, ...extra };
  const entries = Object.entries(merged).sort(([left], [right]) => left.localeCompare(right));
  return entries.length === 0 ? '' : `{${entries.map(([key, value]) => `${key}="${escapeLabel(value)}"`).join(',')}}`;
}

export class DefaultTelemetry implements TelemetryController {
  private traceBackend: TelemetryTraceBackend | undefined;
  private readonly counters = new Map<string, CounterEntry>();
  private readonly histograms = new Map<string, HistogramEntry>();

  public setTraceBackend(backend: TelemetryTraceBackend | undefined): void {
    this.traceBackend = backend;
  }

  public detachTraceBackend(backend: TelemetryTraceBackend): void {
    if (this.traceBackend === backend) this.traceBackend = undefined;
  }

  public startSpan(name: string, attributes?: TelemetryAttributes): TraceSpanHandle {
    const handle = this.traceBackend?.startSpan(name, attributes);
    return handle ?? { setAttribute: () => undefined, recordError: () => undefined, end: () => undefined };
  }

  public recordHttpRequest(metric: HttpRequestTelemetry): void {
    const labels = {
      method: metric.method,
      route: metric.route,
      status: String(metric.statusCode),
    };
    const counterKey = labelsKey(labels);
    const counter = this.counters.get(counterKey) ?? { labels, value: 0 };
    counter.value += 1;
    this.counters.set(counterKey, counter);

    const histogramLabels = { method: metric.method, route: metric.route };
    const histogramKey = labelsKey(histogramLabels);
    const durationSeconds = Math.max(0, metric.durationMs / 1000);
    const histogram = this.histograms.get(histogramKey) ?? {
      labels: histogramLabels,
      buckets: BUCKET_SECONDS.map(() => 0),
      sumSeconds: 0,
      count: 0,
    };
    BUCKET_SECONDS.forEach((limit, index) => {
      if (durationSeconds <= limit) histogram.buckets[index] = (histogram.buckets[index] ?? 0) + 1;
    });
    histogram.sumSeconds += durationSeconds;
    histogram.count += 1;
    this.histograms.set(histogramKey, histogram);
  }

  public renderPrometheus(): string {
    const lines = [
      '# HELP hypersoyo_http_requests_total Total HTTP requests handled by HyperSOYO.',
      '# TYPE hypersoyo_http_requests_total counter',
    ];
    for (const entry of this.counters.values()) {
      lines.push(`hypersoyo_http_requests_total${formatLabels(entry.labels)} ${entry.value}`);
    }
    lines.push(
      '# HELP hypersoyo_http_request_duration_seconds HTTP request duration histogram.',
      '# TYPE hypersoyo_http_request_duration_seconds histogram',
    );
    for (const entry of this.histograms.values()) {
      BUCKET_SECONDS.forEach((bucket, index) => {
        lines.push(`hypersoyo_http_request_duration_seconds_bucket${formatLabels(entry.labels, { le: String(bucket) })} ${entry.buckets[index] ?? 0}`);
      });
      lines.push(`hypersoyo_http_request_duration_seconds_bucket${formatLabels(entry.labels, { le: '+Inf' })} ${entry.count}`);
      lines.push(`hypersoyo_http_request_duration_seconds_count${formatLabels(entry.labels)} ${entry.count}`);
      lines.push(`hypersoyo_http_request_duration_seconds_sum${formatLabels(entry.labels)} ${entry.sumSeconds}`);
    }
    return `${lines.join('\n')}\n`;
  }
}
