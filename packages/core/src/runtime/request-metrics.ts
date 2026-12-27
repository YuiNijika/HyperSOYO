import type {
  RequestMetricsReader,
  RequestMetricsSnapshot,
} from '@hypersoyo/contracts';

interface MutableRouteMetrics {
  total: number;
  errors: number;
  durationMs: number;
}

export class DefaultRequestMetrics implements RequestMetricsReader {
  private total = 0;
  private active = 0;
  private succeeded = 0;
  private failed = 0;
  private readonly routes = new Map<string, MutableRouteMetrics>();

  public begin(): void {
    this.total += 1;
    this.active += 1;
  }

  public end(route: string, durationMs: number, failed: boolean): void {
    this.active = Math.max(0, this.active - 1);
    if (failed) {
      this.failed += 1;
    } else {
      this.succeeded += 1;
    }
    const metrics = this.routes.get(route) ?? { total: 0, errors: 0, durationMs: 0 };
    metrics.total += 1;
    metrics.durationMs += durationMs;
    if (failed) {
      metrics.errors += 1;
    }
    this.routes.set(route, metrics);
  }

  public snapshot(): RequestMetricsSnapshot {
    return {
      total: this.total,
      active: this.active,
      succeeded: this.succeeded,
      failed: this.failed,
      routes: [...this.routes.entries()]
        .map(([route, metrics]) => ({
          route,
          total: metrics.total,
          errors: metrics.errors,
          averageDurationMs: metrics.total === 0 ? 0 : metrics.durationMs / metrics.total,
        }))
        .sort((left, right) => left.route.localeCompare(right.route)),
    };
  }
}
