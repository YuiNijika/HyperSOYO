import { randomUUID } from 'node:crypto';
import type { PluginDefinition, PluginSnapshot } from '@hypersoyo/contracts';
import {
  DuplicatePluginError,
  PluginNotFoundError,
  PluginState,
} from '@hypersoyo/contracts';
import type { PluginRecord } from './plugin-record.js';
import { immutableMetadata } from './immutable.js';

export class PluginRegistry {
  private readonly records = new Map<string, PluginRecord>();

  public add(definition: PluginDefinition): PluginRecord {
    const name = definition.metadata.name;
    const existing = this.records.get(name);
    if (existing !== undefined && existing.state !== PluginState.DISPOSED) {
      throw new DuplicatePluginError(name);
    }
    if (existing?.state === PluginState.DISPOSED) {
      this.records.delete(name);
    }

    const record: PluginRecord = {
      metadata: immutableMetadata(definition.metadata),
      instance: definition.instance,
      instanceId: randomUUID(),
      instanceFactory: definition.instanceFactory !== undefined
        ? async () => definition.instanceFactory!()
        : async () => definition.instance,
      state: PluginState.DISCOVERED,
      generation: 1,
      disposeCalled: false,
      ...(definition.directory !== undefined ? { directory: definition.directory } : {}),
      ...(definition.parent !== undefined ? { parent: definition.parent } : {}),
    };
    this.records.set(name, record);
    return record;
  }

  public get(name: string): PluginRecord {
    const record = this.records.get(name);
    if (record === undefined) {
      throw new PluginNotFoundError(name);
    }
    return record;
  }

  public has(name: string): boolean {
    return this.records.has(name);
  }

  public remove(name: string): void {
    this.records.delete(name);
  }

  public list(): PluginRecord[] {
    return [...this.records.values()];
  }

  public snapshot(name: string): PluginSnapshot {
    const record = this.get(name);
    return {
      metadata: immutableMetadata(record.metadata),
      state: record.state,
      children: this.list()
        .filter((candidate) => candidate.parent === name)
        .map((candidate) => candidate.metadata.name),
      generation: record.generation,
      instanceId: record.instanceId,
      ...(record.parent !== undefined ? { parent: record.parent } : {}),
      ...(record.failure !== undefined ? { failure: { ...record.failure } } : {}),
    };
  }
}
