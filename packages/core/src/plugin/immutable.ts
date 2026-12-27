import type { PluginMetadata } from '@hypersoyo/contracts';

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

export function immutableMetadata(metadata: PluginMetadata): PluginMetadata {
  return deepFreeze(structuredClone(metadata));
}
