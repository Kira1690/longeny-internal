import { BadRequestError } from '@longeny/errors';
import type { RequestContext } from '@longeny/middleware';
import {
  adherenceReportQuerySchema,
  adminOutcomesQuerySchema,
  transitionsReportQuerySchema,
} from '@longeny/validators';
import type { ZodTypeAny, z } from 'zod';
import type {
  OutcomesReportingService,
  ReportRequestInfo,
} from '../services/outcomes-reporting.service.js';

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

/** Thin: who may read which report is decided by the route guards and OutcomesReportingService. */
export class OutcomesReportingController {
  constructor(private readonly service: OutcomesReportingService) {}

  private static info(request: Request): ReportRequestInfo {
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

  transitions = async ({ query, store, request }: Ctx) => {
    const { data, meta } = await this.service.transitions(
      OutcomesReportingController.caller(store),
      parse(transitionsReportQuerySchema, query),
      OutcomesReportingController.info(request),
    );
    return { success: true, data, meta };
  };

  adherence = async ({ query, store, request }: Ctx) => {
    const { data } = await this.service.adherence(
      OutcomesReportingController.caller(store),
      parse(adherenceReportQuerySchema, query),
      OutcomesReportingController.info(request),
    );
    return { success: true, data };
  };

  adminOutcomes = async ({ query, store, request }: Ctx) => {
    const { data } = await this.service.adminOutcomes(
      OutcomesReportingController.caller(store),
      parse(adminOutcomesQuerySchema, query),
      OutcomesReportingController.info(request),
    );
    return { success: true, data };
  };
}
