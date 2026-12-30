import { describe, expect, it, vi } from 'vitest';
import {
  createMySqlPoolOptions,
  executeMySqlQuery,
} from '@hypersoyo/database-mysql';
import { createMongoConnection } from '@hypersoyo/database-mongodb';

describe('driver security hardening', () => {
  it('enables TLS certificate verification for MySQL ssl: true', () => {
    expect(createMySqlPoolOptions({ driver: 'mysql', host: '127.0.0.1', ssl: true }))
      .toMatchObject({ ssl: { rejectUnauthorized: true } });
    expect(createMySqlPoolOptions({ driver: 'mysql', uri: 'mysql://127.0.0.1/db', ssl: true }))
      .toMatchObject({ ssl: { rejectUnauthorized: true } });
    expect(createMySqlPoolOptions({ driver: 'mysql', host: '127.0.0.1' }))
      .not.toHaveProperty('ssl');
  });

  it('uses server-side prepared statements for parameterized MySQL queries', async () => {
    const target = {
      query: vi.fn().mockResolvedValue([[], []]),
      execute: vi.fn().mockResolvedValue([[{ id: 7 }], []]),
    };
    const result = await executeMySqlQuery(target, 'SELECT id FROM users WHERE id = ?', [7]);
    expect(result.rows).toEqual([{ id: 7 }]);
    expect(target.execute).toHaveBeenCalledWith('SELECT id FROM users WHERE id = ?', [7]);
    expect(target.query).not.toHaveBeenCalled();

    await executeMySqlQuery(target, 'SELECT 1 AS ok');
    expect(target.query).toHaveBeenCalledWith('SELECT 1 AS ok');
  });

  it('requires an explicit MongoDB database name before connecting', async () => {
    await expect(createMongoConnection({ driver: 'mongodb', host: '127.0.0.1' }))
      .rejects.toThrow('MongoDB database name is required');
    await expect(createMongoConnection({ driver: 'mongodb', uri: 'mongodb://127.0.0.1:27017' }))
      .rejects.toThrow('MongoDB database name is required');
  });
});
