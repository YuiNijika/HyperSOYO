import type { Unsubscribe } from '@hypersoyo/contracts';
import { ServiceAccessError } from '@hypersoyo/contracts';

/** Matches sensitive config field names consistently with the Core logger redactor. */
const SECRET_KEY = /password|passwd|pwd|secret|token|credential|apikey|api_key|private_key/i;

export interface ConfigChangeLike {
  readonly path: string;
  readonly value: unknown;
  readonly previous: unknown;
}

export type ConfigListenerLike = (change: ConfigChangeLike) => void | Promise<void>;

/** Structural view of the official config service, avoiding a Core -> plugin dependency. */
export interface ConfigViewLike {
  get<T>(path: string, fallback?: T): T;
  getPluginConfig<T = Readonly<Record<string, unknown>>>(pluginName: string): T;
  snapshot(): Record<string, unknown>;
  onChange(listener: ConfigListenerLike): Unsubscribe;
  set(path: string, value: unknown): Promise<void>;
  update(values: Readonly<Record<string, unknown>>): Promise<void>;
}

export function isSecretConfigSegment(segment: string): boolean {
  return SECRET_KEY.test(segment);
}

function redactValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (depth > 8) return '[max-depth]';
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    return value.map((item) => redactValue(item, depth + 1, seen));
  }
  if (typeof value === 'object' && value !== null) {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    return Object.fromEntries(Object.entries(value).map(([key, nested]) => [
      key,
      isSecretConfigSegment(key) ? '[redacted]' : redactValue(nested, depth + 1, seen),
    ]));
  }
  return value;
}

function assertNoSensitiveKeys(values: unknown, path = ''): void {
  if (Array.isArray(values)) {
    for (const item of values) assertNoSensitiveKeys(item, path);
    return;
  }
  if (typeof values === 'object' && values !== null) {
    for (const [key, nested] of Object.entries(values)) {
      const full = path.length === 0 ? key : `${path}.${key}`;
      if (isSecretConfigSegment(key)) {
        throw new ServiceAccessError(`Plugin lacks config.secrets to update sensitive config: ${full}`);
      }
      assertNoSensitiveKeys(nested, full);
    }
  }
}

/** Caller-scoped config view that hides sensitive values unless `config.secrets` is granted. */
export class RedactedConfigService implements ConfigViewLike {
  public constructor(private readonly target: ConfigViewLike) {}

  public get<T>(path: string, fallback?: T): T {
    const leaf = path.split('.').at(-1) ?? '';
    return isSecretConfigSegment(leaf) ? '[redacted]' as T : this.target.get(path, fallback);
  }

  public getPluginConfig<T = Readonly<Record<string, unknown>>>(pluginName: string): T {
    return redactValue(this.target.getPluginConfig(pluginName)) as T;
  }

  public snapshot(): Record<string, unknown> {
    return this.target.snapshot();
  }

  public onChange(listener: ConfigListenerLike): Unsubscribe {
    return this.target.onChange(listener);
  }

  public async set(path: string, value: unknown): Promise<void> {
    const leaf = path.split('.').at(-1) ?? '';
    if (isSecretConfigSegment(leaf)) {
      throw new ServiceAccessError(`Plugin lacks config.secrets to write sensitive config: ${path}`);
    }
    await this.target.set(path, value);
  }

  public async update(values: Readonly<Record<string, unknown>>): Promise<void> {
    assertNoSensitiveKeys(values);
    await this.target.update(values);
  }
}
