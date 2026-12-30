export interface HttpFeatureRequest {
  readonly method: string;
  readonly url: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly ip: string;
  readonly secure: boolean;
}

export interface HttpFeatureResponse {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface HttpResponseControl {
  readonly statusCode: number;
  setHeader(name: string, value: string): void;
}

export type HttpOnRequestHandler = (
  request: HttpFeatureRequest,
) => void | HttpFeatureResponse | Promise<void | HttpFeatureResponse>;

export type HttpOnSendHandler = (
  request: HttpFeatureRequest,
  response: HttpResponseControl,
) => void | Promise<void>;

export interface HttpFeatureOptions {
  /** Higher priority handlers run earlier within the regular phase; clamped to [-100, 100]. */
  readonly priority?: number;
  /**
   * Reserved security phase. On request, these hooks run before all regular hooks;
   * on send, they run after all regular hooks so security headers cannot be overwritten.
   * Requires the host-granted `http.security` capability.
   */
  readonly phase?: 'security';
}

/** Bound to one plugin. Registrations are removed when that plugin's context is disposed. */
export interface HttpFeatureRegistry {
  onRequest(handler: HttpOnRequestHandler, options?: HttpFeatureOptions): void;
  onSend(handler: HttpOnSendHandler, options?: HttpFeatureOptions): void;
}
