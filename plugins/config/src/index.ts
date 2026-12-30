import type { HyperPlugin, PluginContext, Unsubscribe } from '@hypersoyo/contracts';
import { ServiceScope } from '@hypersoyo/contracts';

export interface ConfigChange {
  readonly path: string;
  readonly value: unknown;
  readonly previous: unknown;
}
export type ConfigListener = (change: ConfigChange) => void | Promise<void>;

const BLOCKED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SECRET_KEY = /password|secret|token|credential/i;

export class ConfigService {
  private values: Record<string, unknown>;
  private readonly listeners = new Set<ConfigListener>();

  public constructor(initial: Readonly<Record<string, unknown>> = {}) {
    this.values = structuredClone(initial);
  }

  public get<T>(path: string, fallback?: T): T {
    const segments = this.segments(path);
    let current: unknown = this.values;
    for (const segment of segments) {
      if (!this.isRecord(current) || !Object.hasOwn(current, segment)) {
        return fallback as T;
      }
      current = current[segment];
    }
    return (current === undefined ? fallback : current) as T;
  }

  public getPluginConfig<T = Readonly<Record<string, unknown>>>(pluginName: string): T {
    return this.get<T>(`plugins.${pluginName}`, {} as T);
  }

  public async set(path: string, value: unknown): Promise<void> {
    const segments = this.segments(path);
    const previous = this.get(path);
    let current = this.values;
    for (const segment of segments.slice(0, -1)) {
      const existing = current[segment];
      if (!this.isRecord(existing)) {
        current[segment] = {};
      }
      current = current[segment] as Record<string, unknown>;
    }
    current[segments.at(-1)!] = structuredClone(value);
    await this.notify({
      path,
      value: this.redactAtPath(path, structuredClone(value)),
      previous: this.redactAtPath(path, previous),
    });
  }

  public async update(values: Readonly<Record<string, unknown>>): Promise<void> {
    const previous = this.snapshot();
    this.values = this.merge(this.values, values);
    await this.notify({ path: '', value: this.snapshot(), previous });
  }

  public onChange(listener: ConfigListener): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Always redacts sensitive keys; raw host configuration is bound directly to plugin context.config. */
  public snapshot(): Record<string, unknown> {
    return this.redact(structuredClone(this.values));
  }

  private async notify(change: ConfigChange): Promise<void> {
    const errors: unknown[] = [];
    for (const listener of this.listeners) {
      try {
        await listener(change);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, 'Config change listener failed');
    }
  }

  private segments(path: string): string[] {
    const segments = path.split('.');
    if (path.length === 0 || segments.some((segment) => segment.length === 0 || BLOCKED_KEYS.has(segment))) {
      throw new TypeError(`Invalid or unsafe config path: ${path}`);
    }
    return segments;
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private merge(
    current: Readonly<Record<string, unknown>>,
    updates: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> {
    const result: Record<string, unknown> = structuredClone(current);
    for (const [key, value] of Object.entries(updates)) {
      if (BLOCKED_KEYS.has(key)) {
        throw new TypeError(`Unsafe config key: ${key}`);
      }
      const existing = result[key];
      result[key] = this.isRecord(existing) && this.isRecord(value)
        ? this.merge(existing, value)
        : structuredClone(value);
    }
    return result;
  }

  private redact(value: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [
        key,
        SECRET_KEY.test(key) ? '[redacted]' : this.redactValue(nested),
      ]),
    );
  }

  private redactAtPath(path: string, value: unknown): unknown {
    const leaf = path.split('.').at(-1) ?? '';
    return SECRET_KEY.test(leaf) ? '[redacted]' : this.redactValue(value);
  }

  private redactValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((item) => this.redactValue(item));
    return this.isRecord(value) ? this.redact(value) : value;
  }
}

export default class ConfigPlugin implements HyperPlugin {
  public async register(context: PluginContext): Promise<void> {
    const initial = context.config['values'];
    const values = typeof initial === 'object' && initial !== null && !Array.isArray(initial)
      ? initial as Readonly<Record<string, unknown>>
      : {};
    const service = new ConfigService(values);
    context.services.provide('config.service', service, {
      scope: ServiceScope.SINGLETON,
      permissions: ['config.read'],
    });
  }
}
