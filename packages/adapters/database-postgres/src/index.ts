import type {
  DatabaseConnectionConfig,
  DatabaseParameters,
  DriverMigrationStore,
  MigrationRecord,
  SqlDriverConnection,
  SqlDriverExecutor,
  SqlResult,
} from '@hypersoyo/contracts';
import { Pool, type PoolClient } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

export interface PostgresDriverConnection extends SqlDriverConnection {
  readonly orm: NodePgDatabase;
}

type QueryTarget = Pool | PoolClient;
type QueryFunction = (
  sql: string,
  params?: DatabaseParameters,
) => Promise<SqlResult<Record<string, unknown>>>;

async function execute<Row extends object>(
  target: QueryTarget,
  sql: string,
  params: DatabaseParameters = [],
): Promise<SqlResult<Row>> {
  const result = await target.query(sql, [...params]);
  return { rows: result.rows as Row[], rowCount: result.rowCount ?? 0 };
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

class PostgresMigrationStore implements DriverMigrationStore {
  public constructor(private readonly query: QueryFunction) {}

  private async ensure(): Promise<void> {
    await this.query(`CREATE TABLE IF NOT EXISTS _hypersoyo_migrations (
      plugin_name VARCHAR(191) NOT NULL,
      connection_name VARCHAR(191) NOT NULL,
      migration_id VARCHAR(191) NOT NULL,
      result VARCHAR(64) NOT NULL,
      executed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (plugin_name, connection_name, migration_id)
    )`);
  }

  public async history(connection: string, plugin: string): Promise<readonly MigrationRecord[]> {
    await this.ensure();
    const result = await this.query(
      'SELECT plugin_name, connection_name, migration_id, result, executed_at FROM _hypersoyo_migrations WHERE plugin_name = $1 AND connection_name = $2 ORDER BY migration_id',
      [plugin, connection],
    );
    return result.rows.map(toRecord);
  }

  public async record(entry: Omit<MigrationRecord, 'executedAt'>): Promise<void> {
    await this.ensure();
    await this.query(
      'INSERT INTO _hypersoyo_migrations (plugin_name, connection_name, migration_id, result, executed_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (plugin_name, connection_name, migration_id) DO UPDATE SET result = EXCLUDED.result, executed_at = EXCLUDED.executed_at',
      [entry.plugin, entry.connection, entry.migration, entry.result, new Date()],
    );
  }
}

class DefaultPostgresConnection implements PostgresDriverConnection {
  public readonly driver = 'postgres' as const;
  public readonly migrations: DriverMigrationStore;
  private closed = false;

  public constructor(
    private readonly pool: Pool,
    public readonly orm: NodePgDatabase,
  ) {
    this.migrations = new PostgresMigrationStore((sql, params) => this.executeQuery(sql, params));
  }

  public executeQuery<Row extends object = Record<string, unknown>>(
    sql: string,
    params: DatabaseParameters = [],
  ): Promise<SqlResult<Row>> {
    return execute<Row>(this.pool, sql, params);
  }

  public async transaction<T>(operation: (transaction: SqlDriverExecutor) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    const executor: SqlDriverExecutor = {
      executeQuery: <Row extends object = Record<string, unknown>>(sql: string, params: DatabaseParameters = []) =>
        execute<Row>(client, sql, params),
    };
    try {
      await client.query('BEGIN');
      const result = await operation(executor);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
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

export async function createPostgresConnection(config: DatabaseConnectionConfig): Promise<PostgresDriverConnection> {
  const pool = new Pool(config.uri !== undefined
    ? {
        connectionString: config.uri,
        max: config.connectionLimit ?? 10,
        connectionTimeoutMillis: config.connectTimeoutMs ?? 5000,
      }
    : {
        host: config.host ?? '127.0.0.1',
        port: config.port ?? 5432,
        database: config.database,
        user: config.username,
        password: config.password,
        max: config.connectionLimit ?? 10,
        connectionTimeoutMillis: config.connectTimeoutMs ?? 5000,
        ssl: config.ssl ? { rejectUnauthorized: true } : undefined,
      });
  try {
    await pool.query('SELECT 1');
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }
  return new DefaultPostgresConnection(pool, drizzle(pool));
}
