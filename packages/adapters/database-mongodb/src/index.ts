import type {
  DatabaseConnectionConfig,
  DriverMigrationStore,
  MigrationRecord,
  MongoCollection,
  MongoDriverConnection,
  MongoUpdate,
} from '@hypersoyo/contracts';
import {
  Db,
  MongoClient,
  type Collection,
  type Document,
  type Filter,
  type OptionalUnlessRequiredId,
  type UpdateFilter,
} from 'mongodb';

function toRecord(doc: Document): MigrationRecord {
  return {
    connection: String(doc['connection_name']),
    plugin: String(doc['plugin_name']),
    migration: String(doc['migration_id']),
    executedAt: doc['executed_at'] instanceof Date
      ? doc['executed_at'].toISOString()
      : String(doc['executed_at']),
    result: String(doc['result']),
  };
}

class MongoMigrationStore implements DriverMigrationStore {
  public constructor(private readonly db: Db) {}

  private async ensure(): Promise<Collection<Document>> {
    const collection = this.db.collection('_hypersoyo_migrations');
    await collection.createIndex(
      { plugin_name: 1, connection_name: 1, migration_id: 1 },
      { unique: true },
    );
    return collection;
  }

  public async history(connection: string, plugin: string): Promise<readonly MigrationRecord[]> {
    const collection = await this.ensure();
    const docs = await collection
      .find({ connection_name: connection, plugin_name: plugin })
      .sort({ migration_id: 1 })
      .toArray();
    return docs.map(toRecord);
  }

  public async record(entry: Omit<MigrationRecord, 'executedAt'>): Promise<void> {
    const collection = await this.ensure();
    await collection.updateOne(
      {
        plugin_name: entry.plugin,
        connection_name: entry.connection,
        migration_id: entry.migration,
      },
      {
        $set: {
          result: entry.result,
          executed_at: new Date(),
        },
      },
      { upsert: true },
    );
  }
}

function wrapCollection<T extends object>(collection: Collection<Document>): MongoCollection<T> {
  return {
    async findOne(filter = {}) {
      const result = await collection.findOne(filter as Filter<Document>);
      return result as unknown as T | null;
    },
    async findMany(filter = {}, limit = 100) {
      if (!Number.isInteger(limit) || limit < 0 || limit > 10_000) {
        throw new RangeError('Mongo findMany limit must be an integer from 0 to 10000');
      }
      if (limit === 0) return [];
      const docs = await collection.find(filter as Filter<Document>).limit(limit).toArray();
      return docs as unknown as readonly T[];
    },
    async count(filter = {}) {
      return collection.countDocuments(filter as Filter<Document>);
    },
    async insertOne(document) {
      const result = await collection.insertOne(document as unknown as OptionalUnlessRequiredId<Document>);
      return String(result.insertedId);
    },
    async updateOne(filter, update: MongoUpdate) {
      const result = await collection.updateOne(
        filter as Filter<Document>,
        { $set: update } as UpdateFilter<Document>,
      );
      return result.modifiedCount;
    },
    async deleteOne(filter) {
      const result = await collection.deleteOne(filter as Filter<Document>);
      return result.deletedCount;
    },
  };
}

class DefaultMongoConnection implements MongoDriverConnection {
  public readonly driver = 'mongodb' as const;
  public readonly migrations: DriverMigrationStore;
  private closed = false;

  public constructor(
    private readonly client: MongoClient,
    private readonly db: Db,
  ) {
    this.migrations = new MongoMigrationStore(db);
  }

  public collection<T extends object = Record<string, unknown>>(name: string): MongoCollection<T> {
    if (name.trim().length === 0) throw new TypeError('Collection name cannot be empty');
    return wrapCollection<T>(this.db.collection(name));
  }

  public async healthCheck(): Promise<boolean> {
    try {
      await this.db.command({ ping: 1 });
      return !this.closed;
    } catch {
      return false;
    }
  }

  public async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      await this.client.close();
    }
  }
}

function resolveDatabaseName(config: DatabaseConnectionConfig, uri: string): string {
  if (config.database !== undefined) {
    if (config.database.trim().length === 0) {
      throw new Error('MongoDB database name cannot be empty');
    }
    return config.database;
  }
  try {
    const name = decodeURIComponent(new URL(uri).pathname.replace(/^\//, '')).split('/')[0];
    if (name !== undefined && name.trim().length > 0) return name;
  } catch {
    // Fall through to the explicit configuration error.
  }
  throw new Error('MongoDB database name is required in config.database or connection uri');
}

export async function createMongoConnection(config: DatabaseConnectionConfig): Promise<MongoDriverConnection> {
  const uri = config.uri ?? `mongodb://${config.host ?? '127.0.0.1'}:${config.port ?? 27017}`;
  const databaseName = resolveDatabaseName(config, uri);
  const client = new MongoClient(uri, {
    maxPoolSize: config.connectionLimit ?? 10,
    serverSelectionTimeoutMS: config.connectTimeoutMs ?? 5000,
  });
  try {
    await client.connect();
    await client.db(databaseName).command({ ping: 1 });
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
  return new DefaultMongoConnection(client, client.db(databaseName));
}
