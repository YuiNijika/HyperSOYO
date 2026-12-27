export enum HyperSOYOErrorCode {
  PLUGIN_NOT_FOUND = 'PLUGIN_NOT_FOUND',
  DUPLICATE_PLUGIN = 'DUPLICATE_PLUGIN',
  MANIFEST_VALIDATION = 'MANIFEST_VALIDATION',
  PLUGIN_LOAD = 'PLUGIN_LOAD',
  PLUGIN_INITIALIZATION = 'PLUGIN_INITIALIZATION',
  PLUGIN_BATCH_INITIALIZATION = 'PLUGIN_BATCH_INITIALIZATION',
  DEPENDENCY_RESOLUTION = 'DEPENDENCY_RESOLUTION',
  CIRCULAR_DEPENDENCY = 'CIRCULAR_DEPENDENCY',
  INVALID_PLUGIN_STATE = 'INVALID_PLUGIN_STATE',
  PLUGIN_CONTEXT_DISPOSED = 'PLUGIN_CONTEXT_DISPOSED',
  SERVICE_NOT_FOUND = 'SERVICE_NOT_FOUND',
  DUPLICATE_SERVICE = 'DUPLICATE_SERVICE',
  SERVICE_ACCESS = 'SERVICE_ACCESS',
  CAPABILITY_UNAVAILABLE = 'CAPABILITY_UNAVAILABLE',
  ROUTE_CONFLICT = 'ROUTE_CONFLICT',
  ROUTE_REGISTRATION = 'ROUTE_REGISTRATION',
  PERMISSION_DENIED = 'PERMISSION_DENIED',
  HTTP_ERROR = 'HTTP_ERROR',
  DATABASE_CONFIGURATION = 'DATABASE_CONFIGURATION',
  DATABASE_CONNECTION = 'DATABASE_CONNECTION',
  DATABASE_UNSUPPORTED = 'DATABASE_UNSUPPORTED',
  PLUGIN_DRAIN_TIMEOUT = 'PLUGIN_DRAIN_TIMEOUT',
  RUNTIME_STATE_PERSISTENCE = 'RUNTIME_STATE_PERSISTENCE',
  PLUGIN_PACKAGE = 'PLUGIN_PACKAGE',
}

export interface HyperSOYOErrorOptions {
  cause?: unknown;
  details?: Readonly<Record<string, unknown>>;
}

export class HyperSOYOError extends Error {
  public readonly code: HyperSOYOErrorCode;
  public readonly details?: Readonly<Record<string, unknown>>;

  public constructor(
    code: HyperSOYOErrorCode,
    message: string,
    options: HyperSOYOErrorOptions = {},
  ) {
    super(message, { cause: options.cause });
    this.name = new.target.name;
    this.code = code;
    if (options.details !== undefined) {
      this.details = options.details;
    }
  }
}

export class PluginNotFoundError extends HyperSOYOError {
  public constructor(pluginName: string) {
    super(HyperSOYOErrorCode.PLUGIN_NOT_FOUND, `Plugin not found: ${pluginName}`, {
      details: { pluginName },
    });
  }
}

export class DuplicatePluginError extends HyperSOYOError {
  public constructor(pluginName: string) {
    super(HyperSOYOErrorCode.DUPLICATE_PLUGIN, `Plugin already registered: ${pluginName}`, {
      details: { pluginName },
    });
  }
}

export class ManifestValidationError extends HyperSOYOError {
  public constructor(pluginName: string, issues: readonly unknown[], cause?: unknown) {
    super(
      HyperSOYOErrorCode.MANIFEST_VALIDATION,
      `Invalid plugin manifest: ${pluginName}`,
      { cause, details: { pluginName, issues } },
    );
  }
}

export class PluginLoadError extends HyperSOYOError {
  public constructor(pluginName: string, cause: unknown) {
    super(HyperSOYOErrorCode.PLUGIN_LOAD, `Unable to load plugin: ${pluginName}`, {
      cause,
      details: { pluginName },
    });
  }
}

export class DependencyResolutionError extends HyperSOYOError {
  public constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super(
      HyperSOYOErrorCode.DEPENDENCY_RESOLUTION,
      message,
      details === undefined ? {} : { details },
    );
  }
}

export class CircularDependencyError extends HyperSOYOError {
  public constructor(public readonly dependencyChain: readonly string[]) {
    super(
      HyperSOYOErrorCode.CIRCULAR_DEPENDENCY,
      `Circular plugin dependency: ${dependencyChain.join(' -> ')}`,
      { details: { dependencyChain } },
    );
  }
}

export class InvalidPluginStateError extends HyperSOYOError {
  public constructor(pluginName: string, from: string, to: string) {
    super(
      HyperSOYOErrorCode.INVALID_PLUGIN_STATE,
      `Invalid plugin state transition for ${pluginName}: ${from} -> ${to}`,
      { details: { pluginName, from, to } },
    );
  }
}

export class PluginInitializationError extends HyperSOYOError {
  public constructor(pluginName: string, cause: unknown) {
    super(
      HyperSOYOErrorCode.PLUGIN_INITIALIZATION,
      `Plugin initialization failed: ${pluginName}`,
      { cause, details: { pluginName } },
    );
  }
}

export class PluginBatchInitializationError extends HyperSOYOError {
  public constructor(public readonly errors: readonly unknown[]) {
    super(
      HyperSOYOErrorCode.PLUGIN_BATCH_INITIALIZATION,
      `One or more plugins failed to initialize (${errors.length})`,
      { details: { errorCount: errors.length } },
    );
  }
}

export class PluginContextDisposedError extends HyperSOYOError {
  public constructor(pluginName: string) {
    super(
      HyperSOYOErrorCode.PLUGIN_CONTEXT_DISPOSED,
      `Plugin context is no longer active: ${pluginName}`,
      { details: { pluginName } },
    );
  }
}

export class ServiceNotFoundError extends HyperSOYOError {
  public constructor(serviceName: string) {
    super(HyperSOYOErrorCode.SERVICE_NOT_FOUND, `Service not found: ${serviceName}`, {
      details: { serviceName },
    });
  }
}

export class DuplicateServiceError extends HyperSOYOError {
  public constructor(serviceName: string) {
    super(HyperSOYOErrorCode.DUPLICATE_SERVICE, `Service already registered: ${serviceName}`, {
      details: { serviceName },
    });
  }
}

export class ServiceAccessError extends HyperSOYOError {
  public constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super(
      HyperSOYOErrorCode.SERVICE_ACCESS,
      message,
      details === undefined ? {} : { details },
    );
  }
}

export class CapabilityUnavailableError extends HyperSOYOError {
  public constructor(capability: string, phase: string) {
    super(
      HyperSOYOErrorCode.CAPABILITY_UNAVAILABLE,
      `Capability ${capability} is unavailable until ${phase}`,
      { details: { capability, phase } },
    );
  }
}

export class RouteConflictError extends HyperSOYOError {
  public constructor(message: string, details: Readonly<Record<string, unknown>>) {
    super(HyperSOYOErrorCode.ROUTE_CONFLICT, message, { details });
  }
}

export class RouteRegistrationError extends HyperSOYOError {
  public constructor(message: string, details: Readonly<Record<string, unknown>>) {
    super(HyperSOYOErrorCode.ROUTE_REGISTRATION, message, { details });
  }
}

export class PermissionDeniedError extends HyperSOYOError {
  public constructor(pluginName: string, permission: string) {
    super(
      HyperSOYOErrorCode.PERMISSION_DENIED,
      `Plugin ${pluginName} lacks required permission: ${permission}`,
      { details: { pluginName, permission } },
    );
  }
}

export class HttpError extends HyperSOYOError {
  public constructor(
    public readonly statusCode: number,
    public readonly responseCode: string,
    message: string,
    options: HyperSOYOErrorOptions = {},
  ) {
    if (!Number.isInteger(statusCode) || statusCode < 400 || statusCode > 599) {
      throw new RangeError('HttpError statusCode must be an integer from 400 to 599');
    }
    super(HyperSOYOErrorCode.HTTP_ERROR, message, options);
  }
}
