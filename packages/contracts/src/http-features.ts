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

/** Bound to one plugin. Registrations are removed when that plugin's context is disposed. */
export interface HttpFeatureRegistry {
  onRequest(handler: HttpOnRequestHandler): void;
  onSend(handler: HttpOnSendHandler): void;
}
