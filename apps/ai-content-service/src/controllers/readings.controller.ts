import type { RequestContext } from '@longeny/middleware';
import {
  type CorrectReading,
  type RejectReading,
  benchmarksQuerySchema,
  readingsQuerySchema,
  referenceQuerySchema,
} from '@longeny/validators';
import type { ReadingsService } from '../services/readings.service.js';
import type { Caller, ReportService } from '../services/report.service.js';

type Set = { status?: number | string };
interface Base {
  store: RequestContext;
  request: Request;
  set: Set;
}

/** What the controller needs from the extraction service. */
export interface ReportExtractor {
  extractReport(args: {
    documentId: string;
    profileId: string;
    actorAuthId: string;
    actorType: 'owner' | 'service';
  }): Promise<unknown>;
}

const caller = ({ store, request }: Base): Caller & { request: Request } => ({
  userId: store.userId,
  userRole: store.userRole,
  userRoles: store.userRoles,
  request,
});

const ok = <T>(data: T, meta: Record<string, unknown> = {}) => ({
  success: true as const,
  data,
  meta: { ...meta, timestamp: new Date().toISOString() },
});

/** Thin: every decision about who may do what lives in the services. */
export class ReadingsController {
  constructor(
    private readonly readings: ReadingsService,
    private readonly reports: ReportService,
    private readonly extractor: ReportExtractor,
  ) {}

  extract = async (ctx: Base & { params: { reportId: string } }) => {
    const c = caller(ctx);
    // The owner only: extraction spends model money on their own report.
    const report = await this.reports.forWrite(c, ctx.params.reportId);
    const data = await this.extractor.extractReport({
      documentId: report.id,
      profileId: report.profile_id as string,
      actorAuthId: c.userId,
      actorType: 'owner',
    });
    ctx.set.status = 202;
    return ok(data);
  };

  forReport = async (ctx: Base & { params: { reportId: string } }) =>
    ok(await this.readings.forReport(caller(ctx), ctx.params.reportId), {
      machine_read: true,
      note: 'Proposed values are read by machine and are not confirmed until a clinician confirms them.',
    });

  benchmarks = async (
    ctx: Base & { params: { profileId: string }; query: Record<string, unknown> },
  ) =>
    ok(
      await this.readings.benchmarks(
        caller(ctx),
        ctx.params.profileId,
        benchmarksQuerySchema.parse(ctx.query),
      ),
    );

  history = async (
    ctx: Base & { params: { profileId: string }; query: Record<string, unknown> },
  ) => {
    const query = readingsQuerySchema.parse(ctx.query);
    const { readings, total } = await this.readings.history(
      caller(ctx),
      ctx.params.profileId,
      query,
    );
    return ok(readings, {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.ceil(total / query.limit),
    });
  };

  correct = async (ctx: Base & { params: { readingId: string }; body: CorrectReading }) =>
    ok(await this.readings.correct(caller(ctx), ctx.params.readingId, ctx.body));

  confirm = async (ctx: Base & { params: { readingId: string } }) =>
    ok(await this.readings.confirm(caller(ctx), ctx.params.readingId));

  reject = async (ctx: Base & { params: { readingId: string } }) =>
    ok(await this.readings.reject(caller(ctx), ctx.params.readingId, {}));

  panels = async () => ok(await this.readings.panels());

  reference = async (ctx: Base & { query: Record<string, unknown> }) =>
    ok(await this.readings.reference(referenceQuerySchema.parse(ctx.query)));
}
