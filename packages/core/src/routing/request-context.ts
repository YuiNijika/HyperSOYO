import type {
  Logger,
  RequestContext,
  RequestContextOptions,
  RequestPrincipal,
  ServiceResolver,
} from '@hypersoyo/contracts';

type RequestContextBase = Omit<RequestContextOptions, 'logger' | 'services'>;

export class DefaultRequestContext implements RequestContext {
  public readonly id: string;
  public readonly method: RequestContextOptions['method'];
  public readonly path: string;
  public readonly url: string;
  public readonly ip: string;
  public readonly plugin: string;
  public readonly signal: AbortSignal;
  public readonly logger: Logger;
  public readonly services: ServiceResolver;
  private readonly state = new Map<string, unknown>();
  private currentPrincipal?: RequestPrincipal;

  public constructor(
    options: RequestContextBase,
    logger: Logger,
    services: (context: RequestContext) => ServiceResolver,
  ) {
    this.id = options.id;
    this.method = options.method;
    this.path = options.path;
    this.url = options.url;
    this.ip = options.ip;
    this.plugin = options.plugin;
    this.signal = options.signal;
    this.logger = logger.child({ requestId: options.id });
    this.services = services(this);
  }

  public get principal(): RequestPrincipal | undefined {
    return this.currentPrincipal;
  }

  public get<T>(key: string): T | undefined {
    return this.state.get(this.assertKey(key)) as T | undefined;
  }

  public require<T>(key: string): T {
    const normalized = this.assertKey(key);
    if (!this.state.has(normalized)) {
      throw new TypeError(`Request state is not available: ${normalized}`);
    }
    return this.state.get(normalized) as T;
  }

  public set<T>(key: string, value: T): void {
    this.state.set(this.assertKey(key), value);
  }

  public setPrincipal(principal: RequestPrincipal): void {
    if (principal.subject.trim().length === 0) {
      throw new TypeError('Request principal subject cannot be empty');
    }
    this.currentPrincipal = Object.freeze({
      ...principal,
      ...(principal.roles !== undefined ? { roles: Object.freeze([...principal.roles]) } : {}),
      ...(principal.permissions !== undefined
        ? { permissions: Object.freeze([...principal.permissions]) }
        : {}),
    });
  }

  private assertKey(key: string): string {
    if (key.trim().length === 0) {
      throw new TypeError('Request state key cannot be empty');
    }
    return key;
  }
}
