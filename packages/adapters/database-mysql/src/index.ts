import type {
  DatabaseConnectionConfig,
  DatabaseParameters,
  DriverMigrationStore,
  MigrationRecord,
  SqlDriverConnection,
  SqlDriverExecutor,
  SqlResult,
} from '@hypersoyo/contracts';
import { createPool, type Pool, type PoolConnection } from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import type { MySql2Database } from 'drizzle-orm/mysql2';

export interface MySqlDriverConnection extends SqlDriverConnection {
  readonly orm: MySql2Database;
}

type QueryFunction = (
  sql: string,
  params?: DatabaseParameters,
) => Promise<SqlResult<Record<string, unknown>>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function normalizeResult<Row extends object>(payload: unknown): SqlResult<Row> {
  if (Array.isArray(payload)) {
    const rows = payload.filter(isRecord) as unknown as readonly Row[];
    return { rows, rowCount: rows.length };
  }
  if (isRecord(payload)) {
    const affected = typeof payload['affectedRows'] === 'number' ? payload['affectedRows'] : 0;
    const insertId = payload['insertId'];
    return {
      rows: [],
      rowCount: affected,
      ...(typeof insertId === 'number' || typeof insertId === 'string' ? { insertId } : {}),
    };
  }
  return { rows: [], rowCount: 0 };
}

/** @internal Exported for driver tests; executes parameterized SQL via prepared statements. */
export async function executeMySqlQuery<Row extends object>(
  target: Pick<Pool | PoolConnection, 'query' | 'execute'>,
  sql: string,
  params: DatabaseParameters = [],
): Promise<SqlResult<Row>> {
  const values = [...params] as Parameters<Pool['execute']>[1];
  const [payload] = (params.length > 0
    ? await target.execute(sql, values)
    : await target.query(sql)) as [unknown, unknown];
  return normalizeResult<Row>(payload);
}

async function execute<Row extends object>(
  target: Pool | PoolConnection,
  sql: string,
  params: DatabaseParameters = [],
): Promise<SqlResult<Row>> {
  return executeMySqlQuery<Row>(target, sql, params);
}

function toRecord(row: Record<string, unknown>): MigrationRecord {
  const time = row['executed_at'];
  return {
    connection: String(row['connection_name']),
    plugin: String(row['plugin_name']),
    migration: String(row['migration_id']),
    executedAt: time instanceof Date ? time.toISOString() : String(time),
    result: String(row['result']),
  };
}

class MySqlMigrationStore implements DriverMigrationStore {
  public constructor(private readonly query: QueryFunction) {}

  private async ensure(): Promise<void> {
    await this.query(`CREATE TABLE IF NOT EXISTS _hypersoyo_migrations (
      plugin_name VARCHAR(191) NOT NULL,
      connection_name VARCHAR(191) NOT NULL,
      migration_id VARCHAR(191) NOT NULL,
      result VARCHAR(64) NOT NULL,
      executed_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      PRIMARY KEY (plugin_name, connection_name, migration_id)
    )`);
  }

  public async history(connection: string, plugin: string): Promise<readonly MigrationRecord[]> {
    await this.ensure();
    const result = await this.query(
      'SELECT plugin_name, connection_name, migration_id, result, executed_at FROM _hypersoyo_migrations WHERE plugin_name = ? AND connection_name = ? ORDER BY migration_id',
      [plugin, connection],
    );
    return result.rows.map(toRecord);
  }

  public async record(entry: Omit<MigrationRecord, 'executedAt'>): Promise<void> {
    await this.ensure();
    await this.query(
      'INSERT INTO _hypersoyo_migrations (plugin_name, connection_name, migration_id, result, executed_at) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE result = VALUES(result), executed_at = VALUES(executed_at)',
      [entry.plugin, entry.connection, entry.migration, entry.result, new Date()],
    );
  }
}

class DefaultMySqlConnection implements MySqlDriverConnection {
  public readonly driver = 'mysql' as const;
  public readonly migrations: DriverMigrationStore;
  private closed = false;

  public constructor(
    private readonly pool: Pool,
    public readonly orm: MySql2Database,
  ) {
    this.migrations = new MySqlMigrationStore((sql, params) => this.executeQuery(sql, params));
  }

  public executeQuery<Row extends object = Record<string, unknown>>(
    sql: string,
    params: DatabaseParameters = [],
  ): Promise<SqlResult<Row>> {
    return execute<Row>(this.pool, sql, params);
  }

  public async transaction<T>(operation: (transaction: SqlDriverExecutor) => Promise<T>): Promise<T> {
    const connection = await this.pool.getConnection();
    const executor: SqlDriverExecutor = {
      executeQuery: <Row extends object = Record<string, unknown>>(sql: string, params: DatabaseParameters = []) =>
        execute<Row>(connection, sql, params),
    };
    try {
      await connection.beginTransaction();
      const result = await operation(executor);
      await connection.commit();
      return result;
    } catch (error) {
      try {
        await connection.rollback();
      } catch {
        // Preserve the original failure; the pool will discard broken connections.
      }
      throw error;
    } finally {
      connection.release();
    }
  }

  public async healthCheck(): Promise<boolean> {
    try {
      await this.executeQuery('SELECT 1 AS ok');
      return !this.closed;
    } catch {
      return false;
    }
  }

  public async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      await this.pool.end();
    }
  }
}

/** @internal Exported for driver tests; builds pool options with TLS certificate verification. */
export function createMySqlPoolOptions(config: DatabaseConnectionConfig): Parameters<typeof createPool>[0] {
  const ssl = config.ssl === true ? { ssl: { rejectUnauthorized: true } } : {};
  return (config.uri !== undefined
    ? {
        uri: config.uri,
        connectionLimit: config.connectionLimit ?? 10,
        connectTimeout: config.connectTimeoutMs ?? 5000,
        ...ssl,
      }
    : {
        host: config.host ?? '127.0.0.1',
        port: config.port ?? 3306,
        ...(config.database !== undefined ? { database: config.database } : {}),
        ...(config.username !== undefined ? { user: config.username } : {}),
        ...(config.password !== undefined ? { password: config.password } : {}),
        connectionLimit: config.connectionLimit ?? 10,
        connectTimeout: config.connectTimeoutMs ?? 5000,
        ...ssl,
      }) as Parameters<typeof createPool>[0];
}

export async function createMySqlConnection(config: DatabaseConnectionConfig): Promise<MySqlDriverConnection> {
  const pool = createPool(createMySqlPoolOptions(config));
  try {
    await pool.query('SELECT 1');
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }
  return new DefaultMySqlConnection(pool, drizzle(pool));
}
