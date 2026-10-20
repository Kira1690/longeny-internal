import { BadRequestError } from '@longeny/errors';
import type { RequestContext } from '@longeny/middleware';
import {
  consoleAuditQuerySchema,
  consoleProvidersQuerySchema,
  consoleSummaryQuerySchema,
} from '@longeny/validators';
import type { ZodTypeAny, z } from 'zod';
import type { AdminConsoleService, ConsoleRequestInfo } from '../services/admin-console.service.js';

type Store = Pick<RequestContext, 'userId' | 'userRoles'>;
type Ctx = { query: unknown; store: Store; request: Request };

function parse<S extends ZodTypeAny>(schema: S, query: unknown): z.infer<S> {
  const parsed = schema.safeParse(query ?? {});
  if (!parsed.success) {
    throw new BadRequestError('Request validation failed', 'VALIDATION_ERROR', {
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return parsed.data;
}

/** Thin: who may read is decided by the route guards (role + admin_console:read). */
export class AdminConsoleController {
  constructor(private readonly service: AdminConsoleService) {}

  private static info(request: Request): ConsoleRequestInfo {
    return {
      path: new URL(request.url).pathname,
      ip:
        request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
        request.headers.get('X-Real-IP') ||
        null,
      userAgent: request.headers.get('User-Agent'),
      correlationId: request.headers.get('X-Correlation-ID'),
    };
  }

  private static caller(store: Store) {
    return { authId: store.userId, roles: store.userRoles ?? [] };
  }

  summary = async ({ query, store, request }: Ctx) => {
    const { data } = await this.service.summary(
      AdminConsoleController.caller(store),
      parse(consoleSummaryQuerySchema, query),
      AdminConsoleController.info(request),
    );
    return { success: true, data };
  };

  providers = async ({ query, store, request }: Ctx) => {
    const { data, meta } = await this.service.providers(
      AdminConsoleController.caller(store),
      parse(consoleProvidersQuerySchema, query),
      AdminConsoleController.info(request),
    );
    return { success: true, data, meta };
  };

  audit = async ({ query, store, request }: Ctx) => {
    const { data, meta } = await this.service.auditLog(
      AdminConsoleController.caller(store),
      parse(consoleAuditQuerySchema, query),
      AdminConsoleController.info(request),
    );
    return { success: true, data, meta };
  };
}
