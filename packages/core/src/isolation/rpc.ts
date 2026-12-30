import { randomUUID } from 'node:crypto';
import { HttpError } from '@hypersoyo/contracts';

export interface SerializedRpcError {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
  readonly statusCode?: number;
  readonly responseCode?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type RpcMessage =
  | { readonly type: 'request'; readonly id: string; readonly method: string; readonly params: unknown }
  | { readonly type: 'response'; readonly id: string; readonly ok: true; readonly result: unknown }
  | { readonly type: 'response'; readonly id: string; readonly ok: false; readonly error: SerializedRpcError }
  | { readonly type: 'notify'; readonly method: string; readonly params: unknown };

export function serializeRpcError(error: unknown): SerializedRpcError {
  const source = error instanceof Error ? error : new Error(String(error));
  const extra = source as Error & {
    code?: unknown;
    statusCode?: unknown;
    responseCode?: unknown;
    details?: Readonly<Record<string, unknown>>;
  };
  return {
    name: source.name,
    message: source.message,
    ...(typeof extra.code === 'string' ? { code: extra.code } : {}),
    ...(typeof extra.statusCode === 'number' ? { statusCode: extra.statusCode } : {}),
    ...(typeof extra.responseCode === 'string' ? { responseCode: extra.responseCode } : {}),
    ...(extra.details !== undefined ? { details: extra.details } : {}),
  };
}

export function deserializeRpcError(value: SerializedRpcError): Error {
  if (value.statusCode !== undefined && value.responseCode !== undefined) {
    return new HttpError(
      value.statusCode,
      value.responseCode,
      value.message,
      value.details !== undefined ? { details: value.details } : {},
    );
  }
  const error = new Error(value.message);
  error.name = value.name;
  if (value.code !== undefined) (error as Error & { code?: string }).code = value.code;
  if (value.details !== undefined) (error as Error & { details?: unknown }).details = value.details;
  return error;
}

export interface RpcTransport {
  send(message: RpcMessage): void;
  setMessageHandler(handler: (message: unknown) => void): void;
  setCloseHandler(handler: (error: Error) => void): void;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isRpcMessage(value: unknown): value is RpcMessage {
  if (!isRecord(value) || typeof value['type'] !== 'string') return false;
  if (value['type'] === 'request') return typeof value['id'] === 'string' && typeof value['method'] === 'string';
  if (value['type'] === 'response') return typeof value['id'] === 'string' && typeof value['ok'] === 'boolean';
  if (value['type'] === 'notify') return typeof value['method'] === 'string';
  return false;
}

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

export type RpcHandler = (params: unknown) => unknown | Promise<unknown>;

export class RpcEndpoint {
  private readonly handlers = new Map<string, RpcHandler>();
  private readonly pending = new Map<string, PendingCall>();
  private closed = false;

  public constructor(
    private readonly transport: RpcTransport,
    private readonly defaultTimeoutMs = 10_000,
    private readonly onClose?: (error: Error) => void,
    private readonly onNotifyError?: (error: unknown) => void,
  ) {
    transport.setMessageHandler((message) => { void this.handle(message); });
    transport.setCloseHandler((error) => this.close(error));
  }

  public on(method: string, handler: RpcHandler): void {
    this.handlers.set(method, handler);
  }

  public request<T>(method: string, params: unknown, timeoutMs = this.defaultTimeoutMs): Promise<T> {
    if (this.closed) return Promise.reject(new Error('RPC transport is closed'));
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.close(new Error(`RPC request timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      try {
        this.transport.send({ type: 'request', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  public notify(method: string, params: unknown): void {
    if (this.closed) return;
    try {
      this.transport.send({ type: 'notify', method, params });
    } catch {
      // Notification delivery is best-effort; the transport close handler handles fatal failures.
    }
  }

  public close(error = new Error('RPC transport closed')): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.onClose?.(error);
  }

  public async dispose(): Promise<void> {
    this.close();
    await this.transport.close();
  }

  private async handle(raw: unknown): Promise<void> {
    if (this.closed || !isRpcMessage(raw)) return;
    if (raw.type === 'response') {
      const pending = this.pending.get(raw.id);
      if (pending === undefined) return;
      this.pending.delete(raw.id);
      clearTimeout(pending.timer);
      if (raw.ok) pending.resolve(raw.result);
      else pending.reject(deserializeRpcError(raw.error));
      return;
    }
    if (raw.type === 'notify') {
      const handler = this.handlers.get(raw.method);
      if (handler !== undefined) {
        try { await handler(raw.params); } catch (error) { this.onNotifyError?.(error); }
      }
      return;
    }
    const handler = this.handlers.get(raw.method);
    if (handler === undefined) {
      this.transport.send({
        type: 'response', id: raw.id, ok: false,
        error: serializeRpcError(new Error(`Unknown RPC method: ${raw.method}`)),
      });
      return;
    }
    try {
      const result = await handler(raw.params);
      this.transport.send({ type: 'response', id: raw.id, ok: true, result });
    } catch (error) {
      try {
        this.transport.send({
          type: 'response', id: raw.id, ok: false, error: serializeRpcError(error),
        });
      } catch {
        this.transport.send({
          type: 'response', id: raw.id, ok: false,
          error: serializeRpcError(new Error('RPC error details were not structured-cloneable')),
        });
      }
    }
  }
}
