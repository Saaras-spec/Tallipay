import type { LogContext } from '@tallipay/logger';

export const CORRELATION_ID_HEADER = 'x-correlation-id';

export function buildCorrelationContext(
  correlationId: string,
  service: string,
): LogContext {
  return { correlationId, service };
}

/**
 * Lightweight Prometheus-compatible metrics registry for workers and services.
 * Avoids heavy dependencies while tracking counters, gauges, and latency summaries.
 */
export class MetricsRegistry {
  private readonly counters = new Map<string, number>();
  private readonly gauges = new Map<string, number>();
  private readonly summaries = new Map<string, { count: number; sum: number }>();

  incCounter(name: string, value = 1): void {
    this.counters.set(name, (this.counters.get(name) ?? 0) + value);
  }

  getCounter(name: string): number {
    return this.counters.get(name) ?? 0;
  }

  setGauge(name: string, value: number): void {
    this.gauges.set(name, value);
  }

  getGauge(name: string): number {
    return this.gauges.get(name) ?? 0;
  }

  observeSummary(name: string, value: number): void {
    const cur = this.summaries.get(name) ?? { count: 0, sum: 0 };
    this.summaries.set(name, { count: cur.count + 1, sum: cur.sum + value });
  }

  getSummary(name: string): { count: number; sum: number } {
    return this.summaries.get(name) ?? { count: 0, sum: 0 };
  }

  toPrometheusText(): string {
    const lines: string[] = [];
    for (const [k, v] of this.counters.entries()) {
      lines.push(`# TYPE ${k} counter`);
      lines.push(`${k} ${v}`);
    }
    for (const [k, v] of this.gauges.entries()) {
      lines.push(`# TYPE ${k} gauge`);
      lines.push(`${k} ${v}`);
    }
    for (const [k, v] of this.summaries.entries()) {
      lines.push(`# TYPE ${k} summary`);
      lines.push(`${k}_count ${v.count}`);
      lines.push(`${k}_sum ${v.sum}`);
    }
    return lines.join('\n') + '\n';
  }
}
