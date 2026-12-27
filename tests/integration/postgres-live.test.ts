import { randomUUID } from 'node:crypto';
import { createMySqlConnection } from '@hypersoyo/database-mysql';
import { createPostgresConnection } from '@hypersoyo/database-postgres';
import { createMongoConnection } from '@hypersoyo/database-mongodb';
import { describe, expect, it } from 'vitest';

const postgresUrl = process.env['HYPERSOYO_TEST_PG_URL'];
const mysqlUrl = process.env['HYPERSOYO_TEST_MYSQL_URL'];
const mongoUrl = process.env['HYPERSOYO_TEST_MONGODB_URL'];

describe.runIf(postgresUrl !== undefined)('PostgreSQL real connection (HYPERSOYO_TEST_PG_URL)', () => {
  it('connects, parameterizes SQL, checks health, and rolls back transactions', async () => {
    const connection = await createPostgresConnection({
      driver: 'postgres',
      ...(postgresUrl !== undefined ? { uri: postgresUrl } : {}),
      connectTimeoutMs: 3000,
    });
    try {
      expect(await connection.healthCheck()).toBe(true);
      const result = await connection.executeQuery<{ value: number }>('SELECT $1::int AS value', [42]);
      expect(Number(result.rows[0]?.value)).toBe(42);
      await expect(connection.transaction(async (transaction) => {
        await transaction.executeQuery('SELECT 1');
        throw new Error('intentional rollback');
      })).rejects.toThrowError('intentional rollback');
      expect(await connection.healthCheck()).toBe(true);
    } finally {
      await connection.close();
    }
  });
});

describe.runIf(mysqlUrl !== undefined)('MySQL real connection (HYPERSOYO_TEST_MYSQL_URL)', () => {
  it('connects, parameterizes SQL, checks health, and rolls back transactions', async () => {
    const connection = await createMySqlConnection({
      driver: 'mysql',
      ...(mysqlUrl !== undefined ? { uri: mysqlUrl } : {}),
      connectTimeoutMs: 3000,
    });
    try {
      expect(await connection.healthCheck()).toBe(true);
      const result = await connection.executeQuery<{ value: number }>('SELECT ? AS value', [42]);
      expect(Number(result.rows[0]?.value)).toBe(42);
      await expect(connection.transaction(async (transaction) => {
        await transaction.executeQuery('SELECT 1');
        throw new Error('intentional mysql rollback');
      })).rejects.toThrowError('intentional mysql rollback');
      expect(await connection.healthCheck()).toBe(true);
    } finally {
      await connection.close();
    }
  });
});

describe.runIf(mongoUrl !== undefined)('MongoDB real connection (HYPERSOYO_TEST_MONGODB_URL)', () => {
  it('connects, checks health, and performs isolated CRUD operations', async () => {
    const connection = await createMongoConnection({
      driver: 'mongodb',
      ...(mongoUrl !== undefined ? { uri: mongoUrl } : {}),
      database: 'hypersoyo_test',
      connectTimeoutMs: 3000,
    });
    try {
      expect(await connection.healthCheck()).toBe(true);
      const collection = connection.collection<{ marker: string; value: number }>(`smoke_${randomUUID().replace(/-/g, '')}`);
      const marker = randomUUID();
      await collection.insertOne({ marker, value: 1 });
      expect(await collection.findOne({ marker })).toMatchObject({ value: 1 });
      expect(await collection.updateOne({ marker }, { value: 2 })).toBe(1);
      expect(await collection.findOne({ marker })).toMatchObject({ value: 2 });
      expect(await collection.deleteOne({ marker })).toBe(1);
      expect(await collection.count({ marker })).toBe(0);
    } finally {
      await connection.close();
    }
  });
});
