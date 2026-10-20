import { BadRequestError } from '@longeny/errors';
import type { RequestContext } from '@longeny/middleware';
import type { ZodTypeAny, z } from 'zod';
import type { AdherenceService } from '../services/adherence.service.js';
import type { CarePlanTaskService } from '../services/care-plan-task.service.js';
import type { CheckInReminderService } from '../services/check-in-reminder.service.js';
import type { CheckInService } from '../services/check-in.service.js';
import type { ClinicianNoteService } from '../services/clinician-note.service.js';
import {
  type CheckInInput,
  adherenceQuerySchema,
  carePlanTaskQuerySchema,
  checkInListQuerySchema,
  computeOutcomesSchema,
  pagedQuerySchema,
  runRemindersSchema,
} from '../validators/index.js';

type Store = Pick<RequestContext, 'userId' | 'userRoles'>;
/** Elysia types path params from a literal prefix; the shared route builder passes a variable, so `id` is read loosely. */
type ProfileParams = Record<string, string>;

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

/**
 * CareTrackingController — shapes requests in and responses out for care plan
 * tasks, clinician notes, check-ins, adherence and outcomes. Every rule lives in
 * the services.
 */
export class CareTrackingController {
  constructor(
    private tasks: CarePlanTaskService,
    private notes: ClinicianNoteService,
    private checkIns: CheckInService,
    private adherence: AdherenceService,
    private reminders: CheckInReminderService,
  ) {}

  private caller(store: Store) {
    return { authId: store.userId, roles: store.userRoles };
  }

  listTasks = async ({
    params,
    query,
    store,
  }: { params: ProfileParams; query: unknown; store: Store }) => {
    const { status } = parse(carePlanTaskQuerySchema, query);
    const data = await this.tasks.listTasks(this.caller(store), params.id as string, status);
    return { success: true, data };
  };

  addNote = async ({
    params,
    body,
    store,
    set,
  }: {
    params: ProfileParams;
    body: { body: string };
    store: Store;
    set: { status?: number | string };
  }) => {
    const data = await this.notes.addNote(this.caller(store), params.id as string, body.body);
    set.status = 201;
    return { success: true, data };
  };

  listNotes = async ({
    params,
    query,
    store,
  }: { params: ProfileParams; query: unknown; store: Store }) => {
    const { page, limit } = parse(pagedQuerySchema, query);
    const result = await this.notes.listNotes(this.caller(store), params.id as string, page, limit);
    return { success: true, ...result };
  };

  createCheckIn = async ({
    params,
    body,
    store,
    set,
  }: {
    params: ProfileParams;
    body: CheckInInput;
    store: Store;
    set: { status?: number | string };
  }) => {
    const data = await this.checkIns.create(this.caller(store), params.id as string, body);
    set.status = 201;
    return { success: true, data };
  };

  listCheckIns = async ({
    params,
    query,
    store,
  }: { params: ProfileParams; query: unknown; store: Store }) => {
    const result = await this.checkIns.list(
      this.caller(store),
      params.id as string,
      parse(checkInListQuerySchema, query),
    );
    return { success: true, ...result };
  };

  getAdherence = async ({
    params,
    query,
    store,
  }: { params: ProfileParams; query: unknown; store: Store }) => {
    const data = await this.adherence.getAdherence(
      this.caller(store),
      params.id as string,
      parse(adherenceQuerySchema, query),
    );
    return { success: true, data };
  };

  listOutcomes = async ({
    params,
    query,
    store,
  }: { params: ProfileParams; query: unknown; store: Store }) => {
    const { page, limit } = parse(pagedQuerySchema, query);
    const result = await this.adherence.listOutcomes(
      this.caller(store),
      params.id as string,
      page,
      limit,
    );
    return { success: true, ...result };
  };

  // ── Internal (HMAC) ──

  runReminders = async ({ body }: { body: unknown }) => {
    const { now } = parse(runRemindersSchema, typeof body === 'object' ? body : {});
    const data = await this.reminders.run(now ? new Date(now) : new Date());
    return { success: true, data };
  };

  computeOutcomes = async ({ body }: { body: unknown }) => {
    const data = await this.adherence.computeOutcomes(parse(computeOutcomesSchema, body));
    return { success: true, data };
  };
}
