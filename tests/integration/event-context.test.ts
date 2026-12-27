import { createCoreKernel } from '@hypersoyo/core';
import { describe, expect, it } from 'vitest';
import { createDefinition, silentLogger } from '../helpers.js';

describe('Plugin event context', () => {
  it('cleans subscriptions on disable and preserves event sources', async () => {
    const kernel = createCoreKernel({ logger: silentLogger });
    let received = 0;
    let publish: (() => Promise<void>) | undefined;

    await kernel.register([
      createDefinition(
        'subscriber',
        {
          async register(context) {
            context.events.on('user.created', (event) => {
              expect(event.source).toBe('publisher');
              received += 1;
            });
          },
        },
        { permissions: ['event.subscribe'] },
      ),
      createDefinition(
        'publisher',
        {
          async register(context) {
            publish = async () => context.events.emit('user.created', { id: 1 });
          },
        },
        { permissions: ['event.publish'] },
      ),
    ]);

    await publish!();
    expect(received).toBe(1);
    expect(kernel.events.listenerCount('user.created')).toBe(1);

    await kernel.plugins.disable('subscriber');
    expect(kernel.events.listenerCount('user.created')).toBe(0);
    await publish!();
    expect(received).toBe(1);
    await kernel.shutdown();
  });
});
