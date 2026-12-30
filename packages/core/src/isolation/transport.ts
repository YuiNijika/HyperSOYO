import { fork, type ChildProcess, type ForkOptions } from 'node:child_process';
import { Worker, type ResourceLimits, type WorkerOptions } from 'node:worker_threads';
import type { RpcMessage, RpcTransport } from './rpc.js';

export interface TransportSandboxOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly uid?: number;
  readonly gid?: number;
  readonly resourceLimits?: ResourceLimits;
  readonly maxOldSpaceSizeMb?: number;
}

/** Isolated runtimes must never inherit host preload or debug flags (--require, --import, --loader, --inspect). */
const ALLOWED_CHILD_EXEC_ARGV = /^--(?:experimental-strip-types|experimental-transform-types|disable-warning|no-warnings)(?:=|$)/;

function childExecArgv(): string[] {
  return process.execArgv.filter((arg) => ALLOWED_CHILD_EXEC_ARGV.test(arg));
}

/** Minimal environment required to run Node; never inherits host secrets by default. */
const DEFAULT_ENV_ALLOWLIST = [
  'PATH', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'COMSPEC',
];
const SENSITIVE_ENV_NAME = /password|PASS|SECRET|TOKEN|KEY|CREDENTIAL|AUTH/i;

function defaultChildEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of DEFAULT_ENV_ALLOWLIST) {
    const value = process.env[name];
    if (value !== undefined && !SENSITIVE_ENV_NAME.test(name)) env[name] = value;
  }
  return env;
}

function childEnvironment(env: Readonly<Record<string, string>> | undefined): NodeJS.ProcessEnv {
  return {
    ...(env !== undefined ? env : defaultChildEnvironment()),
    HYPERSOYO_CHILD_ISOLATION: '1',
  };
}

export class WorkerThreadTransport implements RpcTransport {
  private readonly worker: Worker;
  private closed = false;

  public constructor(entryPath: string, sandbox: TransportSandboxOptions = {}) {
    const options: WorkerOptions = { execArgv: childExecArgv() };
    options.env = childEnvironment(sandbox.env);
    if (sandbox.resourceLimits !== undefined || sandbox.maxOldSpaceSizeMb !== undefined) {
      const limits: ResourceLimits = { ...sandbox.resourceLimits };
      if (sandbox.maxOldSpaceSizeMb !== undefined && limits.maxOldGenerationSizeMb === undefined) {
        limits.maxOldGenerationSizeMb = sandbox.maxOldSpaceSizeMb;
      }
      options.resourceLimits = limits;
    }
    this.worker = new Worker(entryPath, options);
  }

  public send(message: RpcMessage): void {
    if (this.closed) throw new Error('Worker transport is closed');
    this.worker.postMessage(message);
  }

  public setMessageHandler(handler: (message: unknown) => void): void {
    this.worker.on('message', (message: unknown) => handler(message));
  }

  public setCloseHandler(handler: (error: Error) => void): void {
    this.worker.once('error', (error: Error) => handler(error));
    this.worker.once('exit', (code: number) => {
      if (this.closed) return;
      handler(new Error(`Isolated worker exited unexpectedly with code ${code}`));
    });
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.worker.terminate();
  }
}

export class ChildProcessTransport implements RpcTransport {
  private readonly child: ChildProcess;
  private closed = false;

  public constructor(entryPath: string, sandbox: TransportSandboxOptions = {}) {
    const execArgv = childExecArgv();
    if (sandbox.maxOldSpaceSizeMb !== undefined) {
      execArgv.push(`--max-old-space-size=${sandbox.maxOldSpaceSizeMb}`);
    }
    const forkOptions: ForkOptions = {
      execArgv,
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      serialization: 'advanced',
      env: childEnvironment(sandbox.env),
    };
    if (sandbox.cwd !== undefined) forkOptions.cwd = sandbox.cwd;
    if (sandbox.uid !== undefined) forkOptions.uid = sandbox.uid;
    if (sandbox.gid !== undefined) forkOptions.gid = sandbox.gid;
    this.child = fork(entryPath, [], forkOptions);
  }

  public send(message: RpcMessage): void {
    if (this.closed || !this.child.connected) throw new Error('Child transport is closed');
    this.child.send(message, (error) => {
      if (error !== null && error !== undefined) this.child.emit('error', error);
    });
  }

  public setMessageHandler(handler: (message: unknown) => void): void {
    this.child.on('message', (message: unknown) => handler(message));
  }

  public setCloseHandler(handler: (error: Error) => void): void {
    this.child.once('error', (error: Error) => handler(error));
    this.child.once('exit', (code: number | null, signal: string | null) => {
      if (this.closed) return;
      handler(new Error(`Isolated child exited unexpectedly (code=${code}, signal=${signal})`));
    });
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const child = this.child;
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
        resolve();
      }, 1500);
      timer.unref();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill('SIGTERM');
    });
  }
}
