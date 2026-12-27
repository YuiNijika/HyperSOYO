import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

interface RuntimeEntry {
  readonly enabled: boolean;
  readonly updatedAt: string;
}

type RuntimeDocument = Record<string, RuntimeEntry>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class RuntimeStateStore {
  private readonly path: string;
  private values: RuntimeDocument = {};
  private loadPromise?: Promise<void>;
  private queue: Promise<void> = Promise.resolve();

  public constructor(path: string) {
    this.path = resolve(path);
  }

  public load(): Promise<void> {
    if (this.loadPromise === undefined) {
      this.loadPromise = this.loadFile();
    }
    return this.loadPromise;
  }

  public get(pluginName: string): boolean | undefined {
    return this.values[pluginName]?.enabled;
  }

  public async setEnabled(pluginName: string, enabled: boolean): Promise<void> {
    await this.load();
    const operation = this.queue.then(async () => {
      const next: RuntimeDocument = {
        ...this.values,
        [pluginName]: { enabled, updatedAt: new Date().toISOString() },
      };
      await this.writeAtomic(next);
      this.values = next;
    });
    this.queue = operation.catch(() => undefined);
    return operation;
  }

  private async loadFile(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        this.values = {};
        return;
      }
      throw error;
    }
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) throw new TypeError('Runtime state file must contain a JSON object');
    for (const [name, value] of Object.entries(parsed)) {
      if (!isRecord(value) || typeof value['enabled'] !== 'boolean') {
        throw new TypeError(`Invalid runtime state entry: ${name}`);
      }
      this.values[name] = {
        enabled: value['enabled'],
        updatedAt: typeof value['updatedAt'] === 'string' ? value['updatedAt'] : '',
      };
    }
  }

  private async writeAtomic(document: RuntimeDocument): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(document, null, 2), { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, this.path);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
