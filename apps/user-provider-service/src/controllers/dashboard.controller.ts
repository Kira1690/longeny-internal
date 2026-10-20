import { BadRequestError } from '@longeny/errors';
import type { RequestContext } from '@longeny/middleware';
import type { DashboardService } from '../services/dashboard.service.js';

type Store = Pick<RequestContext, 'userId' | 'userRoles' | 'userPermissions'>;

/** Thin: who may read which dashboard is decided in DashboardService. */
export class DashboardController {
  constructor(private readonly service: DashboardService) {}

  private static noQuery(query: unknown) {
    // The routes take no parameters; an unknown one is a 400 rather than a silently ignored filter.
    if (query && typeof query === 'object' && Object.keys(query).length > 0) {
      throw new BadRequestError('Request validation failed', 'VALIDATION_ERROR', {
        issues: Object.keys(query).map((k) => ({ path: k, message: 'Unknown query parameter' })),
      });
    }
  }

  private static info(request: Request) {
    return {
      path: new URL(request.url).pathname,
      ip:
        request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
        request.headers.get('X-Real-IP') ||
        null,
      userAgent: request.headers.get('User-Agent'),
      correlationId: request.headers.get('X-Correlation-ID'),
      authorization: request.headers.get('Authorization'),
    };
  }

  private static caller(store: Store) {
    return {
      authId: store.userId,
      roles: store.userRoles ?? [],
      permissions: store.userPermissions ?? [],
    };
  }

  forProfile = async ({
    params,
    query,
    store,
    request,
  }: { params: Record<string, string>; query: unknown; store: Store; request: Request }) => {
    DashboardController.noQuery(query);
    const data = await this.service.get(
      DashboardController.caller(store),
      params.id as string,
      DashboardController.info(request),
    );
    return { success: true, data };
  };

  forAccount = async ({
    query,
    store,
    request,
  }: { query: unknown; store: Store; request: Request }) => {
    DashboardController.noQuery(query);
    const data = await this.service.list(
      DashboardController.caller(store),
      DashboardController.info(request),
    );
    return { success: true, data };
  };
}
