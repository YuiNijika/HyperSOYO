export type SqlDriverName = 'mysql' | 'postgres';
export type DatabaseDriverName = SqlDriverName | 'mongodb';

export interface DatabaseConnectionConfig {
  readonly driver: DatabaseDriverName;
  readonly host?: string;
  readonly port?: number;
  readonly database?: string;
  readonly username?: string;
  readonly password?: string;
  readonly uri?: string;
  readonly ssl?: boolean;
  readonly connectionLimit?: number;
  readonly connectTimeoutMs?: number;
}

export type DatabaseParameters = readonly unknown[];

export interface SqlResult<Row extends object = Record<string, unknown>> {
  readonly rows: readonly Row[];
  readonly rowCount: number;
  readonly insertId?: string | number;
}

export interface SqlDriverExecutor {
  executeQuery<Row extends object = Record<string, unknown>>(
    sql: string,
    params?: DatabaseParameters,
  ): Promise<SqlResult<Row>>;
}

export interface MigrationRecord {
  readonly connection: string;
  readonly plugin: string;
  readonly migration: string;
  readonly executedAt: string;
  readonly result: string;
}

export interface DriverMigrationStore {
  history(connection: string, plugin: string): Promise<readonly MigrationRecord[]>;
  record(entry: Omit<MigrationRecord, 'executedAt'>): Promise<void>;
}

export interface SqlDriverConnection extends SqlDriverExecutor {
  readonly driver: SqlDriverName;
  transaction<T>(operation: (transaction: SqlDriverExecutor) => Promise<T>): Promise<T>;
  healthCheck(): Promise<boolean>;
  close(): Promise<void>;
  readonly migrations: DriverMigrationStore;
}

export type MongoFilter = Readonly<Record<string, unknown>>;
export type MongoUpdate = Readonly<Record<string, unknown>>;

export interface MongoCollection<T extends object = Record<string, unknown>> {
  findOne(filter?: MongoFilter): Promise<T | null>;
  findMany(filter?: MongoFilter, limit?: number): Promise<readonly T[]>;
  count(filter?: MongoFilter): Promise<number>;
  insertOne(document: T): Promise<string>;
  updateOne(filter: MongoFilter, update: MongoUpdate): Promise<number>;
  deleteOne(filter: MongoFilter): Promise<number>;
}

export interface MongoDriverConnection {
  readonly driver: 'mongodb';
  collection<T extends object = Record<string, unknown>>(name: string): MongoCollection<T>;
  healthCheck(): Promise<boolean>;
  close(): Promise<void>;
  readonly migrations: DriverMigrationStore;
}

export type DriverConnection = SqlDriverConnection | MongoDriverConnection;

export interface SqlTransaction {
  query<Row extends object = Record<string, unknown>>(
    sql: string,
    params?: DatabaseParameters,
  ): Promise<SqlResult<Row>>;
  execute<Row extends object = Record<string, unknown>>(
    sql: string,
    params?: DatabaseParameters,
  ): Promise<SqlResult<Row>>;
}

export interface SqlConnection extends SqlTransaction {
  readonly driver: SqlDriverName;
  transaction<T>(operation: (transaction: SqlTransaction) => Promise<T>): Promise<T>;
}

export interface MongoConnection {
  readonly driver: 'mongodb';
  collection<T extends object = Record<string, unknown>>(name: string): MongoCollection<T>;
}

export type DatabaseConnection = SqlConnection | MongoConnection;

export type MigrationContext =
  | {
      readonly driver: SqlDriverName;
      execute<Row extends object = Record<string, unknown>>(
        sql: string,
        params?: DatabaseParameters,
      ): Promise<SqlResult<Row>>;
    }
  | { readonly driver: 'mongodb'; collection<T extends object = Record<string, unknown>>(name: string): MongoCollection<T> };

export interface Migration {
  readonly id: string;
  up(context: MigrationContext): Promise<void>;
}

export interface MigrationReport {
  readonly connection: string;
  readonly executed: readonly string[];
  readonly skipped: readonly string[];
}

/** Permissions and owner identity are already bound by DatabaseService.forPlugin(). */
export interface DatabaseService {
  connection(name: string): DatabaseConnection;
  transaction<T>(
    name: string,
    operation: (transaction: SqlTransaction) => Promise<T>,
  ): Promise<T>;
  migrate(name: string, migrations: readonly Migration[]): Promise<MigrationReport>;
  migrations(name: string): Promise<readonly MigrationRecord[]>;
  health(): Promise<Readonly<Record<string, boolean>>>;
}

export interface DatabaseServiceProvider {
  forPlugin(pluginName: string, permissions: readonly string[], assertActive?: () => void): DatabaseService;
}

export type DatabaseDriverFactory = (
  config: DatabaseConnectionConfig,
) => Promise<DriverConnection>;
