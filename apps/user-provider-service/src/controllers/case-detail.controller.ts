import { BadRequestError } from '@longeny/errors';
import type { RequestContext } from '@longeny/middleware';
import { caseDetailQuerySchema } from '@longeny/validators';
import type { CaseDetailService } from '../services/case-detail.service.js';

type Store = Pick<RequestContext, 'userId' | 'userRoles' | 'userPermissions'>;

/** Thin: who may read the case, and what each section holds, is decided in CaseDetailService. */
export class CaseDetailController {
  constructor(private readonly service: CaseDetailService) {}

  get = async ({
    params,
    query,
    store,
    request,
  }: {
    params: Record<string, string>;
    query: unknown;
    store: Store;
    request: Request;
  }) => {
    const parsed = caseDetailQuerySchema.safeParse(query ?? {});
    if (!parsed.success) {
      throw new BadRequestError('Request validation failed', 'VALIDATION_ERROR', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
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
      parsed.data,
      {
        path: url.pathname,
        ip:
          request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
          request.headers.get('X-Real-IP') ||
          null,
        userAgent: request.headers.get('User-Agent'),
        correlationId: request.headers.get('X-Correlation-ID'),
        authorization: request.headers.get('Authorization'),
      },
    );
    return { success: true, data };
  };
}
