import type {
  DatabaseConnection,
  DatabaseConnectionConfig,
  DatabaseDriverFactory,
  DatabaseDriverName,
  DatabaseParameters,
  DatabaseService,
  DatabaseServiceProvider,
  DriverConnection,
  DriverMigrationStore,
  Migration,
  MigrationContext,
  MigrationReport,
  MongoCollection,
  SqlConnection,
  SqlDriverConnection,
  SqlDriverExecutor,
  SqlTransaction,
} from '@hypersoyo/contracts';
import {
  HyperSOYOError,
  HyperSOYOErrorCode,
  PermissionDeniedError,
  ServiceAccessError,
} from '@hypersoyo/contracts';
import { createMySqlConnection } from '@hypersoyo/database-mysql';
import { createPostgresConnection } from '@hypersoyo/database-postgres';
import { createMongoConnection } from '@hypersoyo/database-mongodb';

interface ManagedConnection {
  readonly config: DatabaseConnectionConfig;
  readonly driver: DriverConnection;
}

export type DriverFactoryMap = Readonly<Partial<Record<DatabaseDriverName, DatabaseDriverFactory>>>;

const DEFAULT_FACTORIES: Readonly<Record<DatabaseDriverName, DatabaseDriverFactory>> = {
  mysql: createMySqlConnection,
  postgres: createPostgresConnection,
  mongodb: createMongoConnection,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expandEnvironment(value: unknown): unknown {
  if (typeof value === 'string') {
    const match = /^\$\{([A-Z0-9_]+)\}$/.exec(value);
    if (match?.[1] !== undefined) {
      const resolved = process.env[match[1]];
      if (resolved === undefined) throw new TypeError(`Missing environment variable: ${match[1]}`);
      return resolved;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(expandEnvironment);
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expandEnvironment(item)]));
  }
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new TypeError(`${field} must be a string`);
  return value;
}

function optionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive integer`);
  }
  return value;
}

export function parseConnectionConfigs(config: Readonly<Record<string, unknown>>): Record<string, DatabaseConnectionConfig> {
  const expanded = expandEnvironment(config);
  if (!isRecord(expanded)) throw new TypeError('Database connections config must be an object');
  const result: Record<string, DatabaseConnectionConfig> = {};
  for (const [name, raw] of Object.entries(expanded)) {
    if (name.trim().length === 0 || !isRecord(raw)) {
      throw new TypeError(`Invalid database connection config: ${name}`);
    }
    const driver = raw['driver'];
    if (driver !== 'mysql' && driver !== 'postgres' && driver !== 'mongodb') {
      throw new TypeError(`Unsupported database driver for ${name}: ${String(driver)}`);
    }
    const host = optionalString(raw['host'], 'host');
    const port = optionalNumber(raw['port'], 'port');
    const database = optionalString(raw['database'], 'database');
    const username = optionalString(raw['username'], 'username');
    const password = optionalString(raw['password'], 'password');
    const uri = optionalString(raw['uri'], 'uri');
    const connectionLimit = optionalNumber(raw['connectionLimit'], 'connectionLimit');
    const connectTimeoutMs = optionalNumber(raw['connectTimeoutMs'], 'connectTimeoutMs');
    const connection: DatabaseConnectionConfig = {
      driver,
      ...(host !== undefined ? { host } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(database !== undefined ? { database } : {}),
      ...(username !== undefined ? { username } : {}),
      ...(password !== undefined ? { password } : {}),
      ...(uri !== undefined ? { uri } : {}),
      ...(typeof raw['ssl'] === 'boolean' ? { ssl: raw['ssl'] } : {}),
      ...(connectionLimit !== undefined ? { connectionLimit } : {}),
      ...(connectTimeoutMs !== undefined ? { connectTimeoutMs } : {}),
    };
    result[name] = connection;
  }
  return result;
}

function requirePermission(plugin: string, permissions: readonly string[], permission: string): void {
  if (!permissions.includes(permission)) throw new PermissionDeniedError(plugin, permission);
}

function isSql(driver: DriverConnection): driver is SqlDriverConnection {
  return driver.driver !== 'mongodb';
}

function assertReadOnlySql(sql: string, driver: DatabaseDriverName = 'mysql'): void {
  const tokens: string[] = [];
  let lastSignificant = 0;
  let index = 0;
  while (index < sql.length) {
    const char = sql[index]!;
    if (/\s/.test(char)) { index += 1; continue; }
    if (sql.startsWith('--', index)) {
      const next = sql[index + 2];
      // MySQL only treats "--" as a comment when followed by whitespace or end of input.
      if (next === undefined || /\s/.test(next) || next === '\0') {
        const end = sql.indexOf('\n', index + 2);
        index = end === -1 ? sql.length : end + 1;
        continue;
      }
      index += 1;
      continue;
    }
    if (sql.startsWith('/*!', index)) {
      throw new ServiceAccessError('MySQL executable comments are not allowed in query()');
    }
    if (sql.startsWith('/*', index)) {
      const end = sql.indexOf('*/', index + 2);
      if (end === -1) throw new ServiceAccessError('Unterminated SQL block comment');
      index = end + 2;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      const quote = char;
      index += 1;
      while (index < sql.length) {
        if (sql[index] === quote) {
          if (sql[index + 1] === quote) { index += 2; continue; }
          index += 1;
          break;
        }
        // MySQL treats backslash as a string escape; PostgreSQL standard strings do not.
        if (sql[index] === '\\' && quote === "'" && driver === 'mysql') index += 1;
        index += 1;
      }
      lastSignificant = index;
      continue;
    }
    if (char === '$') {
      const tag = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(index));
      if (tag !== null) {
        const end = sql.indexOf(tag[0], index + tag[0].length);
        if (end === -1) throw new ServiceAccessError('Unterminated dollar-quoted SQL literal');
        index = end + tag[0].length;
        lastSignificant = index;
        continue;
      }
    }
    if (char === ';') {
      lastSignificant = index + 1;
      if (sql.slice(index + 1).trim().length > 0) throw new ServiceAccessError('Multiple SQL statements are not allowed in query()');
      index += 1;
      continue;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(index));
    if (word !== null) {
      tokens.push(word[0].toUpperCase());
      index += word[0].length;
      lastSignificant = index;
      continue;
    }
    lastSignificant = index + 1;
    index += 1;
  }
  void lastSignificant;
  const first = tokens[0];
  if (first !== 'SELECT' && first !== 'SHOW' && first !== 'DESCRIBE' && first !== 'DESC' && first !== 'WITH') {
    throw new ServiceAccessError('Only read-only SQL statements may be used with query(); use execute() for writes');
  }
  const forbidden = new Set([
    'INSERT', 'UPDATE', 'DELETE', 'DROP', 'ALTER', 'CREATE', 'TRUNCATE', 'GRANT', 'REVOKE',
    'MERGE', 'REPLACE', 'LOAD', 'COPY', 'CALL', 'EXEC', 'EXECUTE', 'DO', 'SET', 'RESET',
    'LOCK', 'UNLOCK', 'INTO', 'OUTFILE', 'INFILE',
  ]);
  if (tokens.some((token) => forbidden.has(token))) {
    throw new ServiceAccessError('Write or side-effect SQL keywords are not allowed in query()');
  }
}

function transactionView(
  transaction: SqlDriverExecutor,
  check: (permission: string) => void,
  driver: DatabaseDriverName,
): SqlTransaction {
  return {
    query: (sql, params) => { check('database.read'); assertReadOnlySql(sql, driver); return transaction.executeQuery(sql, params); },
    execute: (sql, params) => { check('database.write'); return transaction.executeQuery(sql, params); },
  };
}

function sqlView(
  driver: SqlDriverConnection,
  check: (permission: string) => void,
): SqlConnection {
  return {
    driver: driver.driver,
    query: async <Row extends object = Record<string, unknown>>(sql: string, params: DatabaseParameters = []) => {
      check('database.read');
      assertReadOnlySql(sql, driver.driver);
      return driver.executeQuery<Row>(sql, params);
    },
    execute: async <Row extends object = Record<string, unknown>>(sql: string, params: DatabaseParameters = []) => {
      check('database.write');
      return driver.executeQuery<Row>(sql, params);
    },
    transaction: async <T>(operation: (transaction: SqlTransaction) => Promise<T>) => {
      check('database.write');
      return driver.transaction((transaction) => operation(transactionView(transaction, check, driver.driver)));
    },
  };
}

function collectionView<T extends object>(
  collection: MongoCollection<T>,
  check: (permission: string) => void,
): MongoCollection<T> {
  return {
    findOne: async (filter) => { check('database.read'); return collection.findOne(filter); },
    findMany: async (filter, limit) => { check('database.read'); return collection.findMany(filter, limit); },
    count: async (filter) => { check('database.read'); return collection.count(filter); },
    insertOne: async (document) => { check('database.write'); return collection.insertOne(document); },
    updateOne: async (filter, update) => { check('database.write'); return collection.updateOne(filter, update); },
    deleteOne: async (filter) => { check('database.write'); return collection.deleteOne(filter); },
  };
}

export class DatabaseManager implements DatabaseServiceProvider {
  private readonly connections = new Map<string, ManagedConnection>();
  private closed = false;

  public constructor(private readonly factories: DriverFactoryMap = {}) {}

  public async start(config: Readonly<Record<string, unknown>>): Promise<void> {
    if (this.connections.size > 0 && !this.closed) {
      throw new HyperSOYOError(HyperSOYOErrorCode.DATABASE_CONFIGURATION, 'DatabaseManager is already started');
    }
    this.closed = false;
    const configs = parseConnectionConfigs(config);
    try {
      for (const [name, connectionConfig] of Object.entries(configs)) {
        const factory = this.factories[connectionConfig.driver] ?? DEFAULT_FACTORIES[connectionConfig.driver];
        const driver = await factory(connectionConfig);
        this.connections.set(name, { config: connectionConfig, driver });
      }
    } catch (error) {
      await this.close();
      throw new HyperSOYOError(
        HyperSOYOErrorCode.DATABASE_CONNECTION,
        `Database startup failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  public forPlugin(pluginName: string, permissions: readonly string[], assertActive?: () => void): DatabaseService {
    const check = (permission: string): void => {
      assertActive?.();
      requirePermission(pluginName, permissions, permission);
    };
    return {
      connection: (name) => this.connectionView(name, check),
      transaction: async (name, operation) => {
        check('database.write');
        const managed = this.get(name);
        if (!isSql(managed.driver)) {
          throw new HyperSOYOError(
            HyperSOYOErrorCode.DATABASE_UNSUPPORTED,
            `Connection ${name} uses MongoDB; use session-specific driver capabilities instead of SQL transaction semantics`,
          );
        }
        return managed.driver.transaction((tx) => operation(transactionView(tx, check, managed.driver.driver)));
      },
      migrate: async (name, migrations) => {
        check('database.write');
        return this.runMigrations(name, pluginName, migrations);
      },
      migrations: async (name) => {
        check('database.read');
        return this.get(name).driver.migrations.history(name, pluginName);
      },
      health: async () => {
        check('database.read');
        const entries = await Promise.all(
          [...this.connections.entries()].map(async ([name, managed]) => [name, await managed.driver.healthCheck()] as const),
        );
        return Object.fromEntries(entries);
      },
    };
  }

  private connectionView(name: string, check: (permission: string) => void): DatabaseConnection {
    const managed = this.get(name);
    if (isSql(managed.driver)) {
      return sqlView(managed.driver, check);
    }
    const mongo = managed.driver;
    return {
      driver: 'mongodb',
      collection: <T extends object = Record<string, unknown>>(collectionName: string) =>
        collectionView(mongo.collection<T>(collectionName), check),
    };
  }

  private async runMigrations(
    connectionName: string,
    pluginName: string,
    migrations: readonly Migration[],
  ): Promise<MigrationReport> {
    const managed = this.get(connectionName);
    const ordered = [...migrations].sort((left, right) => left.id.localeCompare(right.id));
    const ids = new Set<string>();
    for (const migration of ordered) {
      if (!/^[A-Za-z0-9_.-]+$/.test(migration.id) || ids.has(migration.id)) {
        throw new HyperSOYOError(
          HyperSOYOErrorCode.DATABASE_CONFIGURATION,
          `Invalid or duplicate migration id: ${migration.id}`,
        );
      }
      ids.add(migration.id);
    }
    const store: DriverMigrationStore = managed.driver.migrations;
    const history = await store.history(connectionName, pluginName);
    const applied = new Set(history.filter((entry) => entry.result === 'applied').map((entry) => entry.migration));
    const executed: string[] = [];
    const skipped: string[] = [];

    for (const migration of ordered) {
      if (applied.has(migration.id)) {
        skipped.push(migration.id);
        continue;
      }
      const context = this.migrationContext(managed.driver);
      try {
        await migration.up(context);
        await store.record({
          connection: connectionName,
          plugin: pluginName,
          migration: migration.id,
          result: 'applied',
        });
        executed.push(migration.id);
      } catch (error) {
        await store.record({
          connection: connectionName,
          plugin: pluginName,
          migration: migration.id,
          result: 'failed',
        }).catch(() => undefined);
        throw new HyperSOYOError(
          HyperSOYOErrorCode.DATABASE_CONNECTION,
          `Migration ${migration.id} failed on ${connectionName}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }
    return { connection: connectionName, executed, skipped };
  }

  private migrationContext(driver: DriverConnection): MigrationContext {
    if (isSql(driver)) {
      return {
        driver: driver.driver,
        execute: <Row extends object = Record<string, unknown>>(sql: string, params?: DatabaseParameters) =>
          driver.executeQuery<Row>(sql, params),
      };
    }
    return {
      driver: 'mongodb',
      collection: (name) => driver.collection(name),
    };
  }

  private get(name: string): ManagedConnection {
    const managed = this.connections.get(name);
    if (managed === undefined || this.closed) {
      throw new HyperSOYOError(
        HyperSOYOErrorCode.DATABASE_CONNECTION,
        `Database connection is not available: ${name}`,
      );
    }
    return managed;
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const drivers = [...this.connections.values()].map((entry) => entry.driver);
    this.connections.clear();
    const results = await Promise.allSettled(drivers.map((driver) => driver.close()));
    const errors = results.filter((result) => result.status === 'rejected');
    if (errors.length > 0) {
      throw new AggregateError(errors, 'Database connection cleanup reported errors');
    }
  }
}
