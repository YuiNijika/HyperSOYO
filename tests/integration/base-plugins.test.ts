import type { PluginDefinition } from '@hypersoyo/contracts';
import { createCoreKernel } from '@hypersoyo/core';
import BasePlugin, { type BaseService } from '@hypersoyo/plugin-base';
import ConfigPlugin, { type ConfigService } from '@hypersoyo/plugin-config';
import EventPlugin, { type EventService } from '@hypersoyo/plugin-event';
import LoggerPlugin, { type LoggerService } from '@hypersoyo/plugin-logger';
import { describe, expect, it } from 'vitest';
import { createDefinition, createMetadata, silentLogger } from '../helpers.js';

function systemPlugin(name: string, instance: PluginDefinition['instance']): PluginDefinition {
  return {
    metadata: createMetadata(name, { version: '0.1.0', type: 'system' }),
    instance,
  };
}

describe('Official base plugins', () => {
  it('provides public services to a dependent plugin using only contracts', async () => {
    const kernel = createCoreKernel({
      logger: silentLogger,
      config: {
        logger: { level: 'debug', maxHistory: 20 },
        config: { values: { plugins: { consumer: { answer: 42 } } } },
      },
    });
    let eventCount = 0;
    let response: unknown;
    let configService: ConfigService | undefined;
    let loggerService: LoggerService | undefined;
    const consumer = createDefinition(
      'consumer',
      {
        async register(context) {
          const base = context.services.resolve<BaseService>('base.service');
          const config = context.services.resolve<ConfigService>('config.service');
          const event = context.services.resolve<EventService>('event.service');
          const loggers = context.services.resolve<LoggerService>('logger.service');
          response = base.success(config.getPluginConfig('consumer'));
          configService = config;
          loggerService = loggers;

          context.events.on('consumer.ready', () => {
            eventCount += 1;
          });
          await event.forPlugin(context).emit('consumer.ready', {});
          loggers.forPlugin('consumer').info('consumer ready', { requestId: 'req-1' });
        },
      },
      {
        permissions: ['event.publish', 'event.subscribe', 'config.read'],
        dependencies: {
          base: '^0.1.0',
          config: '^0.1.0',
          event: '^0.1.0',
          logger: '^0.1.0',
        },
      },
    );

    await kernel.register([
      consumer,
      systemPlugin('logger', new LoggerPlugin()),
      systemPlugin('base', new BasePlugin()),
      systemPlugin('event', new EventPlugin()),
      systemPlugin('config', new ConfigPlugin()),
    ]);

    expect(response).toMatchObject({
      statusCode: 200,
      body: { code: 200, message: 'success', data: { answer: 42 } },
    });
    expect(eventCount).toBe(1);
    await configService!.set('plugins.consumer.answer', 43);
    expect(configService!.getPluginConfig('consumer')).toEqual({ answer: 43 });
    expect(loggerService!.history('consumer')[0]?.message).toBe('consumer ready');
    await kernel.shutdown();
  });
});
