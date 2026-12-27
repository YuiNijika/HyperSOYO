export class GatewayHttpError extends Error {
  public constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly issues: readonly unknown[] = [],
    options: { cause?: unknown } = {},
  ) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class RequestValidationError extends GatewayHttpError {
  public constructor(location: string, issues: readonly unknown[], cause?: unknown) {
    super(400, 'VALIDATION_ERROR', `Invalid request ${location}`, issues, { cause });
  }
}

export class ResponseValidationError extends GatewayHttpError {
  public constructor(issues: readonly unknown[]) {
    super(500, 'RESPONSE_VALIDATION_ERROR', 'Plugin returned an invalid response', issues);
  }
}
