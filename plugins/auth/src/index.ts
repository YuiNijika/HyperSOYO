import type {
  HyperPlugin,
  PluginContext,
  RequestContext,
  RequestPrincipal,
  RouteMiddleware,
} from '@hypersoyo/contracts';
import { HttpError, ServiceScope } from '@hypersoyo/contracts';

export type TokenVerifier = (
  token: string,
  context: RequestContext,
) => RequestPrincipal | undefined | Promise<RequestPrincipal | undefined>;

export interface AuthRequirements {
  readonly roles?: readonly string[];
  readonly permissions?: readonly string[];
}

/** Verifier-pluggable authentication. JWT/session/API-key providers can implement TokenVerifier. */
export class AuthService {
  public bearer(
    verifier: TokenVerifier,
    requirements: AuthRequirements = {},
  ): RouteMiddleware {
    return async (request, next) => {
      const authorization = request.headers['authorization'];
      const match = typeof authorization === 'string' ? /^Bearer ([^\s]+)$/i.exec(authorization) : null;
      if (match?.[1] === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Missing or malformed Bearer token');
      }
      const principal = await verifier(match[1], request.context);
      if (principal === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Token verification failed');
      }
      request.context.setPrincipal(principal);
      this.assertRequirements(request.context, requirements);
      return next();
    };
  }

  public require(requirements: AuthRequirements = {}): RouteMiddleware {
    return async (request, next) => {
      if (request.context.principal === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Request is not authenticated');
      }
      this.assertRequirements(request.context, requirements);
      return next();
    };
  }

  private assertRequirements(context: RequestContext, requirements: AuthRequirements): void {
    const principal = context.principal;
    if (principal === undefined) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Request is not authenticated');
    }
    const roles = principal.roles ?? [];
    const permissions = principal.permissions ?? [];
    const missingRole = (requirements.roles ?? []).some((role) => !roles.includes(role));
    const missingPermission = (requirements.permissions ?? [])
      .some((permission) => !permissions.includes(permission) && !permissions.includes('*'));
    if (missingRole || missingPermission) {
      throw new HttpError(403, 'FORBIDDEN', 'Principal lacks required roles or permissions');
    }
  }
}

export default class AuthPlugin implements HyperPlugin {
  private readonly service = new AuthService();
  public readonly publicApi = this.service;

  public async register(context: PluginContext): Promise<void> {
    context.services.provide('auth.service', this.service, { scope: ServiceScope.SINGLETON });
  }
}
