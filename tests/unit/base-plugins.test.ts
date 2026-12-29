import { BaseService } from '@hypersoyo/plugin-base';
import { ConfigService } from '@hypersoyo/plugin-config';
import { LoggerService } from '@hypersoyo/plugin-logger';
import { describe, expect, it } from 'vitest';
import { silentLogger } from '../helpers.js';

describe('BaseService', () => {
  it('creates unified responses with real status metadata and validated pagination', () => {
    const base = new BaseService();
    expect(base.success({ id: 1 })).toMatchObject({
      statusCode: 200,
      body: { code: 200, message: 'success', data: { id: 1 } },
    });
    expect(base.created({ id: 1 }, { location: '/users/1' })).toMatchObject({
      statusCode: 201,
      headers: { location: '/users/1' },
      body: { code: 201, message: 'created', data: { id: 1 } },
    });
    expect(base.accepted({ queued: true }).statusCode).toBe(202);
    expect(base.noContent().statusCode).toBe(204);
    expect(base.error('invalid', 400)).toMatchObject({
      statusCode: 400,
      body: { code: 400, message: 'invalid', data: null },
    });
    expect(base.paginate(['a'], 3, 1, 2).body.data).toEqual({
      items: ['a'],
      total: 3,
      page: 1,
      pageSize: 2,
      pages: 2,
    });
    expect(() => base.paginate([], 0, 0, 20)).toThrowError(RangeError);
    expect(() => base.paginate([], -1, 1, 20)).toThrowError(RangeError);
    expect(() => base.error('invalid', 200)).toThrowError(RangeError);
  });

  it('adds typed custom methods to an isolated response factory', () => {
    const base = new BaseService();
    const extended = base.extend('cached', function (value: string) {
      return this.success({ value, cached: true });
    }).extend('wrapped', function (value: number) {
      return this.accepted({ value });
    });

    expect(extended.cached('soyo').body.data).toEqual({ value: 'soyo', cached: true });
    expect(extended.wrapped(42).statusCode).toBe(202);
    expect(extended.cached('again').body.data).toEqual({ value: 'again', cached: true });
    expect('cached' in base).toBe(false);
    expect(() => base.extend('success', function () { return undefined; })).toThrowError(TypeError);
    expect(() => base.extend('then', function () { return undefined; })).toThrowError(TypeError);
    expect(() => base.installExtension('bad-name', function () { return undefined; })).toThrowError(TypeError);
    expect(() => base.installExtension('success', function () { return undefined; })).toThrowError(TypeError);
  });
});

describe('ConfigService', () => {
  it('supports dynamic updates, plugin config, and secret redaction', async () => {
    const config = new ConfigService({
      app: { name: 'HyperSOYO' },
      plugins: { user: { enabled: true } },
      manager: { token: 'test-secret-value' },
    });
    let changes = 0;
    config.onChange(() => {
      changes += 1;
    });

    await config.set('app.name', 'SOYO');
    await config.update({ app: { port: 3000 } });

    expect(config.get<string>('app.name')).toBe('SOYO');
    expect(config.get<number>('app.port')).toBe(3000);
    expect(config.getPluginConfig('user')).toEqual({ enabled: true });
    expect(config.snapshot()['manager']).toEqual({ token: '[redacted]' });
    expect(changes).toBe(2);
    expect(() => config.get('constructor.prototype')).toThrowError(TypeError);
  });

  it('isolates change listener failures and reports them after all listeners run', async () => {
    const config = new ConfigService();
    let called = false;
    config.onChange(() => {
      throw new Error('listener failed');
    });
    config.onChange(() => {
      called = true;
    });

    await expect(config.set('app.name', 'HyperSOYO')).rejects.toBeInstanceOf(AggregateError);
    expect(called).toBe(true);
    expect(config.get('app.name')).toBe('HyperSOYO');
  });
});

describe('LoggerService', () => {
  it('filters levels, bounds history, and redacts secrets', () => {
    const service = new LoggerService(silentLogger, 'info', 2);
    const logger = service.forPlugin('user', { requestId: 'req-1' });
    logger.debug('hidden');
    logger.info('first', { token: 'secret' });
    expect(service.history()[0]?.context['token']).toBe('[redacted]');
    logger.warn('second');
    logger.error('third');

    const history = service.history('user');
    expect(history.map((entry) => entry.message)).toEqual(['second', 'third']);
    expect(service.history('user', 0)).toEqual([]);
    expect(history[0]?.context['requestId']).toBe('req-1');
  });
});
