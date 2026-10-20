import { BadRequestError } from '@longeny/errors';
import type { RequestContext } from '@longeny/middleware';
import { type HealthMapGoalInput, healthMapDomainSchema } from '@longeny/validators';
import type { HealthMapService } from '../services/health-map.service.js';

type Store = Pick<RequestContext, 'userId' | 'userRoles' | 'userPermissions'>;
type Params = Record<string, string>;

/** Thin: who may read which view, and who may set a goal, is decided in HealthMapService. */
export class HealthMapController {
  constructor(private readonly service: HealthMapService) {}

  get = async ({
    params,
    query,
    store,
    request,
  }: { params: Params; query: unknown; store: Store; request: Request }) => {
    // The route takes no parameters; an unknown one is a 400 rather than a silently ignored filter.
    if (query && typeof query === 'object' && Object.keys(query).length > 0) {
      throw new BadRequestError('Request validation failed', 'VALIDATION_ERROR', {
        issues: Object.keys(query).map((k) => ({ path: k, message: 'Unknown query parameter' })),
      });
    }
    const url = new URL(request.url);
    const data = await this.service.get(
      {
        authId: store.userId,
        roles: store.userRoles ?? [],
        permissions: store.userPermissions ?? [],
      },
      params.id as string,
      {
        path: url.pathname,
        ip:
          request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
          request.headers.get('X-Real-IP') ||
          null,
        userAgent: request.headers.get('User-Agent'),
        correlationId: request.headers.get('X-Correlation-ID'),
      },
    );
    return { success: true, data };
  };

  setGoal = async ({
    params,
    body,
    store,
  }: { params: Params; body: HealthMapGoalInput; store: Store }) => {
    const parsed = healthMapDomainSchema.safeParse(params.domain);
    if (!parsed.success) {
      throw new BadRequestError('Request validation failed', 'VALIDATION_ERROR', {
        issues: [{ path: 'domain', message: 'Not one of the eight RRO domains' }],
      });
    }
    const data = await this.service.setGoal(
      {
        authId: store.userId,
        roles: store.userRoles ?? [],
        permissions: store.userPermissions ?? [],
      },
      params.id as string,
      parsed.data,
      body,
    );
    return { success: true, data };
  };
}
