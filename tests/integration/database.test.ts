import type {
  DatabaseParameters,
  DriverMigrationStore,
  MigrationRecord,
  MongoCollection,
  MongoFilter,
  MongoUpdate,
  SqlDriverConnection,
  SqlDriverExecutor,
  SqlResult,
} from '@hypersoyo/contracts';
import {
  HyperSOYOErrorCode,
  PermissionDeniedError,
} from '@hypersoyo/contracts';
import type { CoreKernel } from '@hypersoyo/core';
import { createCoreKernel } from '@hypersoyo/core';
import DatabasePlugin, {
  DatabaseManager,
  parseConnectionConfigs,
  type DriverFactoryMap,
} from '@hypersoyo/plugin-database';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefinition, createMetadata, silentLogger } from '../helpers.js';

class MemoryMigrationStore implements DriverMigrationStore {
  public readonly records = new Map<string, MigrationRecord>();
  public async history(connection: string, plugin: string): Promise<readonly MigrationRecord[]> {
    return [...this.records.values()].filter((entry) => entry.connection === connection && entry.plugin === plugin);
  }
  public async record(entry: Omit<MigrationRecord, 'executedAt'>): Promise<void> {
    const key = `${entry.plugin}:${entry.connection}:${entry.migration}`;
    this.records.set(key, { ...entry, executedAt: new Date().toISOString() });
  }
}

class FakeSql implements SqlDriverConnection {
  public readonly migrations = new MemoryMigrationStore();
  public readonly queries: Array<{ sql: string; params: readonly unknown[] }> = [];
  public readonly events: string[] = [];
  public closeCount = 0;

  public constructor(public readonly driver: 'mysql' | 'postgres') {}

  public async executeQuery<Row extends object = Record<string, unknown>>(
    sql: string,
    params: DatabaseParameters = [],
  ): Promise<SqlResult<Row>> {
    this.queries.push({ sql, params: [...params] });
    if (sql.includes('FAIL_SQL')) throw new Error('simulated SQL failure');
    return { rows: [{ sql }] as unknown as readonly Row[], rowCount: 1 };
  }

  public async transaction<T>(operation: (transaction: SqlDriverExecutor) => Promise<T>): Promise<T> {
    this.events.push('BEGIN');
    try {
      const result = await operation({ executeQuery: (sql, params) => this.executeQuery(sql, params) });
      this.events.push('COMMIT');
      return result;
    } catch (error) {
      this.events.push('ROLLBACK');
      throw error;
    }
  }

  public async healthCheck(): Promise<boolean> { return this.closeCount === 0; }
  public async close(): Promise<void> { this.closeCount += 1; }
}

function matches(document: Record<string, unknown>, filter: MongoFilter): boolean {
  return Object.entries(filter).every(([key, value]) => document[key] === value);
}

class FakeMongo {
  public readonly driver = 'mongodb' as const;
  public readonly migrations = new MemoryMigrationStore();
  public readonly documents = new Map<string, Record<string, unknown>[]>();
  public closeCount = 0;

  public collection<T extends object = Record<string, unknown>>(name: string): MongoCollection<T> {
    const items = this.documents.get(name) ?? [];
    this.documents.set(name, items);
    return {
      findOne: async (filter = {}) =>
        (items.find((item) => matches(item, filter)) as unknown as T | undefined) ?? null,
      findMany: async (filter = {}, limit = 100) =>
        items.filter((item) => matches(item, filter)).slice(0, limit) as unknown as readonly T[],
      count: async (filter = {}) => items.filter((item) => matches(item, filter)).length,
      insertOne: async (document) => {
        items.push(Object.fromEntries(Object.entries(document)));
        return String(items.length);
      },
      updateOne: async (filter: MongoFilter, update: MongoUpdate) => {
        let modified = 0;
        for (const item of items) {
          if (matches(item, filter)) {
            Object.assign(item, update);
            modified += 1;
            break;
          }
        }
        return modified;
      },
      deleteOne: async (filter) => {
        const index = items.findIndex((item) => matches(item, filter));
        if (index < 0) return 0;
        items.splice(index, 1);
        return 1;
      },
    };
  }

  public async healthCheck(): Promise<boolean> { return this.closeCount === 0; }
  public async close(): Promise<void> { this.closeCount += 1; }
}

let kernel: CoreKernel | undefined;

afterEach(async () => {
  await kernel?.shutdown();
  kernel = undefined;
});

function consumer(
  name: string,
  permissions: readonly string[],
  onContext: (database: import('@hypersoyo/contracts').DatabaseService) => void,
  dependencies = true,
): ReturnType<typeof createDefinition> {
  return createDefinition(name, {
    async register(context) {
      onContext(context.database);
    },
  }, {
    permissions: [...permissions],
    dependencies: dependencies ? { database: '^0.1.0' } : {},
  });
}

describe('Database Service permissions and connection ownership', () => {
  it('binds context.database to the declaring plugin with read/write permissions', async () => {
    const sql = new FakeSql('mysql');
    const mongo = new FakeMongo();
    const factories: DriverFactoryMap = {
      mysql: async () => sql,
      mongodb: async () => mongo,
    };
    const views = new Map<string, import('@hypersoyo/contracts').DatabaseService>();
    const capture = (name: string) => (view: import('@hypersoyo/contracts').DatabaseService) => views.set(name, view);

    kernel = createCoreKernel({
      logger: silentLogger,
      config: {
        database: {
          connections: {
            default: { driver: 'mysql', host: 'mock' },
            documents: { driver: 'mongodb', database: 'mockdb' },
          },
        },
      },
    });
    await kernel.register([
      { metadata: createMetadata('database', { version: '0.1.0', type: 'system' }), instance: new DatabasePlugin(factories) },
      consumer('reader', ['database.read'], capture('reader')),
      consumer('writer', ['database.write'], capture('writer')),
      consumer('both', ['database.read', 'database.write'], capture('both')),
    ]);

    const reader = views.get('reader')!;
    const readerSql = reader.connection('default');
    if (readerSql.driver === 'mongodb') throw new Error('Expected SQL');
    await readerSql.query('SELECT * FROM users WHERE id = ?', [42]);
    expect(sql.queries.at(-1)).toEqual({ sql: 'SELECT * FROM users WHERE id = ?', params: [42] });
    await expect(readerSql.execute('DELETE FROM users')).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(readerSql.query('DELETE FROM users')).rejects.toThrowError(/read-only/);
    await expect(readerSql.query("SELECT 'DELETE FROM users' AS text")).resolves.toBeDefined();

    const writerSql = views.get('writer')!.connection('default');
    if (writerSql.driver === 'mongodb') throw new Error('Expected SQL');
    await expect(writerSql.query('SELECT 1')).rejects.toBeInstanceOf(PermissionDeniedError);
    await writerSql.execute('UPDATE users SET active = ?', [true]);

    const documents = views.get('both')!.connection('documents');
    if (documents.driver !== 'mongodb') throw new Error('Expected Mongo');
    const collection = documents.collection<{ name: string }>('items');
    await collection.insertOne({ name: 'soyo' });
    expect(await collection.count({ name: 'soyo' })).toBe(1);
    await expect(collection.findOne({ name: 'soyo' })).resolves.toEqual({ name: 'soyo' });
    expect(await views.get('reader')!.health()).toEqual({ default: true, documents: true });
  });

  it('requires database dependency and rejects direct database.service privilege escalation', async () => {
    const sql = new FakeSql('mysql');
    const config = { database: { connections: { default: { driver: 'mysql' } } } };
    kernel = createCoreKernel({ logger: silentLogger, config });
    const databaseDefinition = {
      metadata: createMetadata('database', { version: '0.1.0', type: 'system' }),
      instance: new DatabasePlugin({ mysql: async () => sql }),
    };

    await expect(kernel.register([
      databaseDefinition,
      consumer('no-dependency', ['database.read'], () => undefined, false),
    ])).rejects.toMatchObject({ code: 'PLUGIN_BATCH_INITIALIZATION' });
    expect(kernel.plugins.get('no-dependency').failure?.code).toBe('SERVICE_ACCESS');

    await expect(kernel.register([
      createDefinition('escalation', {
        async register(context) {
          context.services.resolve('database.service');
        },
      }, {
        permissions: ['database.manage'],
        dependencies: { database: '^0.1.0' },
      }),
    ])).rejects.toMatchObject({ code: 'PLUGIN_BATCH_INITIALIZATION' });
    expect(kernel.plugins.get('escalation').failure?.code).toBe('SERVICE_ACCESS');
  });
});

describe('Database transactions, migrations, and cleanup', () => {
  it('blocks MySQL executable comments and comment-prefix bypasses in query()', async () => {
    const sql = new FakeSql('mysql');
    const manager = new DatabaseManager({ mysql: async () => sql });
    await manager.start({ default: { driver: 'mysql' } });
    const view = manager.forPlugin('reader', ['database.read']);
    const connection = view.connection('default');
    if (connection.driver === 'mongodb') throw new Error('Expected SQL');

    await expect(connection.query('SELECT 1 /*!50000 UNION SELECT password FROM users */'))
      .rejects.toThrowError(/executable comments/);
    await expect(connection.query('SELECT 1 --delete FROM users'))
      .rejects.toThrowError(/not allowed/);
    await expect(connection.query('SELECT 1 -- safe comment')).resolves.toBeDefined();
    await expect(connection.query('SELECT 1 /* safe comment */')).resolves.toBeDefined();
    await manager.close();
  });

  it('commits or rolls back SQL transactions and preserves bound parameters', async () => {
    const sql = new FakeSql('postgres');
    const manager = new DatabaseManager({ postgres: async () => sql });
    await manager.start({ default: { driver: 'postgres' } });
    const view = manager.forPlugin('writer', ['database.read', 'database.write']);

    await view.transaction('default', async (tx) => {
      await tx.execute('UPDATE accounts SET balance = balance - $1 WHERE id = $2', [10, 1]);
      await tx.query('SELECT balance FROM accounts WHERE id = $1', [1]);
    });
    expect(sql.events).toEqual(['BEGIN', 'COMMIT']);
    expect(sql.queries[0]?.params).toEqual([10, 1]);

    await expect(view.transaction('default', async (tx) => {
      await tx.execute('FAIL_SQL');
    })).rejects.toThrowError('simulated SQL failure');
    expect(sql.events.slice(-2)).toEqual(['BEGIN', 'ROLLBACK']);
    await manager.close();
  });

  it('runs migrations in order, skips applied ones, and retries failed records via upsert', async () => {
    const sql = new FakeSql('mysql');
    const manager = new DatabaseManager({ mysql: async () => sql });
    await manager.start({ default: { driver: 'mysql' } });
    const view = manager.forPlugin('user', ['database.write', 'database.read']);
    const order: string[] = [];
    const second = {
      id: '002_add',
      up: async () => { order.push('002'); },
    };
    const first = {
      id: '001_init',
      up: async () => { order.push('001'); },
    };
    const initial = await view.migrate('default', [second, first]);
    expect(initial.executed).toEqual(['001_init', '002_add']);
    expect(order).toEqual(['001', '002']);
    expect(await view.migrate('default', [first, second])).toMatchObject({
      executed: [],
      skipped: ['001_init', '002_add'],
    });

    let shouldFail = true;
    const retrying = {
      id: '003_retry',
      up: async () => { if (shouldFail) throw new Error('temporary'); },
    };
    await expect(view.migrate('default', [retrying])).rejects.toMatchObject({
      code: HyperSOYOErrorCode.DATABASE_CONNECTION,
    });
    expect((await view.migrations('default')).find((entry) => entry.migration === '003_retry')?.result).toBe('failed');
    shouldFail = false;
    expect(await view.migrate('default', [retrying])).toMatchObject({ executed: ['003_retry'] });
    const final = (await view.migrations('default')).filter((entry) => entry.migration === '003_retry');
    expect(final).toHaveLength(1);
    expect(final[0]?.result).toBe('applied');
    await manager.close();
  });

  it('enforces write permission on connection transactions and invalidates handles after context disposal', async () => {
    const sql = new FakeSql('postgres');
    const manager = new DatabaseManager({ postgres: async () => sql });
    await manager.start({ default: { driver: 'postgres' } });
    const readOnly = manager.forPlugin('reader', ['database.read']);
    const connection = readOnly.connection('default');
    if (connection.driver === 'mongodb') throw new Error('Expected SQL');
    await expect(connection.transaction(async (tx) => tx.query('SELECT 1')))
      .rejects.toBeInstanceOf(PermissionDeniedError);
    expect(sql.events).toEqual([]);
    await manager.close();

    kernel = createCoreKernel({
      logger: silentLogger,
      config: { database: { connections: { default: { driver: 'postgres' } } } },
    });
    let saved: import('@hypersoyo/contracts').DatabaseService | undefined;
    await kernel.register([
      { metadata: createMetadata('database', { version: '0.1.0', type: 'system' }), instance: new DatabasePlugin({ postgres: async () => sql }) },
      createDefinition('ephemeral-db', {
        async register(context) { saved = context.database; },
      }, { permissions: ['database.read'], dependencies: { database: '^0.1.0' } }),
    ]);
    await kernel.plugins.disable('ephemeral-db');
    await expect(saved!.health()).rejects.toMatchObject({ code: 'PLUGIN_CONTEXT_DISPOSED' });
    const staleSql = saved!.connection('default');
    if (staleSql.driver === 'mongodb') throw new Error('Expected SQL');
    await expect(staleSql.query('SELECT 1')).rejects.toMatchObject({ code: 'PLUGIN_CONTEXT_DISPOSED' });
  });

  it('closes only its own opened connections and refuses SQL transactions on MongoDB', async () => {
    const sql = new FakeSql('mysql');
    const mongo = new FakeMongo();
    const manager = new DatabaseManager({
      mysql: async () => sql,
      mongodb: async () => mongo,
    });
    await manager.start({
      default: { driver: 'mysql' }, docs: { driver: 'mongodb' },
    });
    const view = manager.forPlugin('app', ['database.read', 'database.write']);
    await expect(view.transaction('docs', async () => undefined)).rejects.toThrowError(/MongoDB/);
    await manager.close();
    expect(sql.closeCount).toBe(1);
    expect(mongo.closeCount).toBe(1);
  });

  it('supports environment injection and closes partial connections when startup fails', async () => {
      process.env['HYPERSOYO_DB_TEST_PASSWORD'] = 'injected-secret';
    try {
      const parsed = parseConnectionConfigs({
        default: { driver: 'mysql', password: '${HYPERSOYO_DB_TEST_PASSWORD}' },
      });
      expect(parsed['default']?.password).toBe('injected-secret');
    } finally {
      delete process.env['HYPERSOYO_DB_TEST_PASSWORD'];
    }

    const first = new FakeSql('mysql');
    const manager = new DatabaseManager({
      mysql: async (config) => {
        if (config.host === 'bad') throw new Error('connection refused');
        return first;
      },
    });
    await expect(manager.start({
      first: { driver: 'mysql' }, broken: { driver: 'mysql', host: 'bad' },
    })).rejects.toMatchObject({ code: HyperSOYOErrorCode.DATABASE_CONNECTION });
    expect(first.closeCount).toBe(1);
  });
});
