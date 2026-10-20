import type { RequestContext } from '@longeny/middleware';
import { reportSectionsQuerySchema } from '@longeny/validators';
import type { ReportSectionsService } from '../services/report-sections.service.js';
import type { Caller } from '../services/report.service.js';

type Set = { status?: number | string };
interface Base {
  store: RequestContext;
  request: Request;
  set: Set;
}

const caller = ({ store, request }: Base): Caller & { request: Request } => ({
  userId: store.userId,
  userRole: store.userRole,
  userRoles: store.userRoles,
  request,
});

const ok = <T>(data: T) => ({
  success: true as const,
  data,
  meta: { timestamp: new Date().toISOString() },
});

/** Thin: who may do what lives in the service. */
export class ReportSectionsController {
  constructor(private readonly sections: ReportSectionsService) {}

  generate = async (ctx: Base & { params: { reportId: string } }) =>
    ok(await this.sections.generate(caller(ctx), ctx.params.reportId));

  list = async (ctx: Base & { params: { reportId: string }; query: Record<string, unknown> }) =>
    ok(
      await this.sections.list(
        caller(ctx),
        ctx.params.reportId,
        reportSectionsQuerySchema.parse(ctx.query),
      ),
    );
}
