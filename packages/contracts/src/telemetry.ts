export type TelemetryAttributes = Readonly<Record<string, string | number | boolean>>;

export interface TraceSpanHandle {
  setAttribute(name: string, value: string | number | boolean): void;
  recordError(error: unknown): void;
  end(): void;
}

export interface TelemetryTraceBackend {
  startSpan(name: string, attributes?: TelemetryAttributes): TraceSpanHandle;
}

export interface HttpRequestTelemetry {
  readonly method: string;
  readonly route: string;
  readonly statusCode: number;
  readonly durationMs: number;
}

export interface TelemetryController {
  setTraceBackend(backend: TelemetryTraceBackend | undefined): void;
  detachTraceBackend(backend: TelemetryTraceBackend): void;
  renderPrometheus(): string;
}

export interface TelemetryAwarePlugin {
  attachTelemetry(controller: TelemetryController): void;
}
