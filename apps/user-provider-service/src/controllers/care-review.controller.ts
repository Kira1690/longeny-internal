import { BadRequestError } from '@longeny/errors';
import type { RequestContext } from '@longeny/middleware';
import {
  type OutcomeReviewCreateInput,
  outcomeReviewQuerySchema,
  reassessmentDoneSchema,
  reassessmentListQuerySchema,
  reassessmentScanSchema,
  reassessmentTriggerSchema,
} from '@longeny/validators';
import type { ZodTypeAny, z } from 'zod';
import type { OutcomeReviewService } from '../services/outcome-review.service.js';
import type { ReassessmentService } from '../services/reassessment.service.js';

type Store = Pick<RequestContext, 'userId' | 'userRoles' | 'userPermissions'>;
type Params = Record<string, string>;

/** Parse a query or optional body: field paths and messages only, never the submitted values. */
function parse<S extends ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  const parsed = schema.safeParse(value ?? {});
  if (!parsed.success) {
    throw new BadRequestError('Request validation failed', 'VALIDATION_ERROR', {
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return parsed.data;
}

/** Thin: who may read and who may decide is settled in the services. */
export class CareReviewController {
  constructor(
    private readonly reviews: OutcomeReviewService,
    private readonly reassessments: ReassessmentService,
  ) {}

  private caller(store: Store) {
    return { authId: store.userId, roles: store.userRoles ?? [] };
  }

  private actor(store: Store) {
    return {
      authId: store.userId,
      roles: store.userRoles ?? [],
      permissions: store.userPermissions ?? [],
    };
  }

  getOutcomeReview = async ({
    params,
    query,
    store,
  }: { params: Params; query: unknown; store: Store }) => {
    const { history } = parse(outcomeReviewQuerySchema, query);
    const data = await this.reviews.get(this.caller(store), params.id as string, history);
    return { success: true, data };
  };

  createOutcomeReview = async ({
    params,
    body,
    store,
    set,
  }: {
    params: Params;
    body: OutcomeReviewCreateInput;
    store: Store;
    set: { status?: number | string };
  }) => {
    const data = await this.reviews.create(this.actor(store), params.id as string, body);
    set.status = 201;
    return { success: true, data };
  };

  listReassessments = async ({
    params,
    query,
    store,
  }: { params: Params; query: unknown; store: Store }) => {
    const { status } = parse(reassessmentListQuerySchema, query);
    const data = await this.reassessments.list(this.caller(store), params.id as string, status);
    return { success: true, data };
  };

  doneReassessment = async ({
    params,
    body,
    store,
  }: { params: Params; body: unknown; store: Store }) => {
    const { note } = parse(reassessmentDoneSchema, body);
    const data = await this.reassessments.done(
      this.actor(store),
      params.id as string,
      params.rid as string,
      note,
    );
    return { success: true, data };
  };

  // ── Internal (HMAC) ──

  queueTrigger = async ({ params, body }: { params: Params; body: unknown }) => {
    const { reason, sourceRef } = parse(reassessmentTriggerSchema, body);
    const data = await this.reassessments.queueEvent(params.profileId as string, reason, sourceRef);
    return { success: true, data };
  };

  scan = async ({ body }: { body: unknown }) => {
    const { asOf } = parse(reassessmentScanSchema, typeof body === 'object' ? body : {});
    const data = await this.reassessments.scan(asOf ? new Date(asOf) : new Date());
    return { success: true, data };
  };
}
