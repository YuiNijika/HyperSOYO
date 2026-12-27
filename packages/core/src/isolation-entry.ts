import { parentPort } from 'node:worker_threads';
import { RpcEndpoint, type RpcMessage, type RpcTransport } from './isolation/rpc.js';
import { startWorkerRuntime } from './isolation/worker-runtime.js';

class ParentPortTransport implements RpcTransport {
  public constructor(private readonly port: NonNullable<typeof parentPort>) {}

  public send(message: RpcMessage): void { this.port.postMessage(message); }
  public setMessageHandler(handler: (message: unknown) => void): void { this.port.addListener('message', handler); }
  public setCloseHandler(handler: (error: Error) => void): void {
    this.port.once('close', () => handler(new Error('Parent port closed')));
  }
  public async close(): Promise<void> { this.port.close(); }
}

class ProcessChannelTransport implements RpcTransport {
  public send(message: RpcMessage): void {
    if (process.connected) process.send?.(message);
  }
  public setMessageHandler(handler: (message: unknown) => void): void {
    process.on('message', (message: unknown) => handler(message));
  }
  public setCloseHandler(handler: (error: Error) => void): void {
    process.once('disconnect', () => handler(new Error('Parent IPC disconnected')));
  }
  public async close(): Promise<void> {
    process.disconnect?.();
  }
}

const transport = parentPort !== null ? new ParentPortTransport(parentPort) : new ProcessChannelTransport();
const endpoint = new RpcEndpoint(transport, 30_000, () => {
  setTimeout(() => process.exit(0), 50).unref();
});
startWorkerRuntime(endpoint);
