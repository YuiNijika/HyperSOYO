import { PermissionDeniedError } from '@hypersoyo/contracts';
import { DefaultEventBus, PluginEventBus } from '@hypersoyo/core';
import { describe, expect, it } from 'vitest';
import { silentLogger } from '../helpers.js';

describe('DefaultEventBus', () => {
  it('tracks sources and isolates listener failures', async () => {
    const bus = new DefaultEventBus(silentLogger);
    const received: string[] = [];
    bus.on('user.created', () => {
      throw new Error('listener failed');
    });
    bus.on<{ id: number }>('user.created', (event) => {
      received.push(`${event.source}:${event.payload.id}`);
      expect(event.timestamp).toBeTypeOf('number');
    });

    await bus.emitFrom('publisher', 'user.created', { id: 42 });

    expect(received).toEqual(['publisher:42']);
  });

  it('supports once, unsubscribe, and owner-scoped cleanup', async () => {
    const bus = new DefaultEventBus();
    let onceCount = 0;
    let otherCount = 0;
    bus.onFrom('owner', 'user.created', () => {
      onceCount += 1;
    }, true);
    bus.onFrom('other', 'user.created', () => {
      otherCount += 1;
    }, false);

    await bus.emit('user.created', {});
    await bus.emit('user.created', {});
    expect(onceCount).toBe(1);
    expect(otherCount).toBe(2);

    bus.dispose('other');
    expect(bus.listenerCount()).toBe(0);
  });

  it('enforces publish and subscribe permissions', async () => {
    const bus = new DefaultEventBus();
    const readOnly = new PluginEventBus(bus, 'reader', ['event.subscribe']);
    const writeOnly = new PluginEventBus(bus, 'writer', ['event.publish']);

    await expect(writeOnly.emit('user.created', {})).resolves.toBeUndefined();
    expect(() => writeOnly.on('user.created', () => undefined)).toThrowError(PermissionDeniedError);
    await expect(readOnly.emit('user.created', {})).rejects.toThrowError(PermissionDeniedError);
  });
});
