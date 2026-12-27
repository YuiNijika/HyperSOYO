import { fork, type ChildProcess } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import type { RpcMessage, RpcTransport } from './rpc.js';

function childExecArgv(): string[] {
  return process.execArgv.filter((arg) => !arg.startsWith('--input-type'));
}

export class WorkerThreadTransport implements RpcTransport {
  private readonly worker: Worker;
  private closed = false;

  public constructor(entryPath: string) {
    this.worker = new Worker(entryPath, { execArgv: childExecArgv() });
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

  public constructor(entryPath: string) {
    this.child = fork(entryPath, [], {
      execArgv: childExecArgv(),
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      env: { ...process.env, HYPERSOYO_CHILD_ISOLATION: '1' },
    });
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
