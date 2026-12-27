import type { RouteMiddleware, RouteRequest } from '@hypersoyo/contracts';

/** Compose global, plugin and route middleware with onion-style next() semantics. */
export function composeMiddleware(
  middleware: readonly RouteMiddleware[],
  terminal: (request: RouteRequest) => unknown | Promise<unknown>,
): (request: RouteRequest) => Promise<unknown> {
  return async (request) => {
    let currentIndex = -1;
    const dispatch = async (index: number): Promise<unknown> => {
      if (index <= currentIndex) {
        throw new Error('Middleware next() called more than once');
      }
      currentIndex = index;
      const handler = middleware[index];
      if (handler === undefined) {
        return terminal(request);
      }
      return handler(request, () => dispatch(index + 1));
    };
    return dispatch(0);
  };
}
