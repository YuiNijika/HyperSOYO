import type {
  HyperPlugin,
  PluginContext,
  RouteResponse,
} from '@hypersoyo/contracts';
import { createRouteResponse, ServiceScope } from '@hypersoyo/contracts';

export interface ApiResponse<T> {
  readonly code: number;
  readonly message: string;
  readonly data: T;
}

export type ApiResult<T> = RouteResponse<ApiResponse<T>>;

export interface PaginatedData<T> {
  readonly items: readonly T[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly pages: number;
}

export interface CreatedOptions {
  readonly location?: string;
  readonly message?: string;
}

export type ResponseMethod<Args extends unknown[], Result> = (...args: Args) => Result;
type ExtensionInstaller = (target: BaseService) => void;

const METHOD_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * Unified API response factory. Extensions return an isolated, typed copy.
 * RouteResponse metadata is consumed by the HTTP adapter, not serialized.
 */
export class BaseService {
  private readonly customMethods = new Map<string, ExtensionInstaller>();

  public respond<T>(statusCode: number, data: T, message = 'success'): ApiResult<T> {
    return createRouteResponse(statusCode, { code: statusCode, message, data });
  }

  public success<T>(data: T, message = 'success', code = 200): ApiResult<T> {
    return this.respond(code, data, message);
  }

  public ok<T>(data: T, message = 'success'): ApiResult<T> {
    return this.respond(200, data, message);
  }

  public created<T>(data: T, options: CreatedOptions = {}): ApiResult<T> {
    const body = { code: 201, message: options.message ?? 'created', data };
    return options.location === undefined
      ? createRouteResponse(201, body)
      : createRouteResponse(201, body, { location: options.location });
  }

  public accepted<T>(data: T, message = 'accepted'): ApiResult<T> {
    return this.respond(202, data, message);
  }

  public noContent(): RouteResponse<undefined> {
    return createRouteResponse(204, undefined);
  }

  public error(message: string, code = 500): ApiResult<null> {
    if (!Number.isInteger(code) || code < 400 || code > 599) {
      throw new RangeError('Error response code must be an integer from 400 to 599');
    }
    return this.respond(code, null, message);
  }

  public paginate<T>(
    items: readonly T[],
    total: number,
    page: number,
    pageSize: number,
  ): ApiResult<PaginatedData<T>> {
    if (
      !Number.isInteger(total) || total < 0 ||
      !Number.isInteger(page) || page < 1 ||
      !Number.isInteger(pageSize) || pageSize < 1
    ) {
      throw new RangeError('total must be non-negative; page and pageSize must be positive integers');
    }
    return this.success({
      items,
      total,
      page,
      pageSize,
      pages: Math.ceil(total / pageSize),
    });
  }

  public extend<Name extends string, Args extends unknown[], Result>(
    name: Name,
    handler: (this: BaseService, ...args: Args) => Result,
  ): this & { [K in Name]: ResponseMethod<Args, Result> } {
    if (!METHOD_NAME.test(name) || name === 'then' || Reflect.has(this, name)) {
      throw new TypeError(`Invalid or duplicate response method: ${name}`);
    }
    const extended = this.clone();
    extended.installExtension(name, handler);
    return extended as this & { [K in Name]: ResponseMethod<Args, Result> };
  }

  /** @internal Used by typed extension clones. */
  public installExtension<Args extends unknown[], Result>(
    name: string,
    handler: (this: BaseService, ...args: Args) => Result,
  ): void {
    if (!METHOD_NAME.test(name) || name === 'then' || Reflect.has(this, name)) {
      throw new TypeError(`Invalid or duplicate response method: ${name}`);
    }
    this.customMethods.set(name, (target) => target.installExtension(name, handler));
    Object.defineProperty(this, name, {
      configurable: false,
      enumerable: false,
      writable: false,
      value: (...args: Args): Result => handler.apply(this, args),
    });
  }

  private clone(): this {
    const clone = new BaseService();
    for (const install of this.customMethods.values()) {
      install(clone);
    }
    return clone as this;
  }
}

export default class BasePlugin implements HyperPlugin {
  private readonly service = new BaseService();
  public readonly publicApi = this.service;

  public async register(context: PluginContext): Promise<void> {
    context.services.provide('base.service', this.service, { scope: ServiceScope.SINGLETON });
  }
}
