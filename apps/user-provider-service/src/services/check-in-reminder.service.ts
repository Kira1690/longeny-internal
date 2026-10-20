import { NotFoundError } from '@longeny/errors';
import { createLogger } from '@longeny/utils';
import { eq, inArray, max, sql } from 'drizzle-orm';
import { config } from '../config/index.js';
import { db } from '../db/index.js';
import {
  care_plan_check_in,
  care_plan_task,
  check_in_reminder_log,
  profiles,
} from '../db/schema.js';
import { dayNumber } from './adherence.js';
import { utcDate } from './check-in.service.js';
import type { ProfileService } from './profile.service.js';

const logger = createLogger('check-in-reminders');

export interface ReminderRunResult {
  as_of: string;
  reminder_date: string;
  after_days: number;
  /** Active profiles with at least one active task. */
  evaluated: number;
  /** Profiles that had no check-in for long enough. */
  due: number;
  sent: number;
  failed: number;
  /** Due, but a reminder was already logged for this date. */
  already_reminded: number;
  /** Not due: a check-in is recent enough, or the plan is too new to expect one. */
  not_due: number;
  /** Deactivated between selection and send. */
  skipped_inactive: number;
}

/**
 * CheckInReminderService — one gentle nudge when a profile with a care plan has
 * not checked in for a while.
 *
 * A profile is DUE when it is active, has at least one active task, and the days
 * since its last check-in (or, with none yet, since its plan took effect) have
 * reached CHECKIN_REMINDER_AFTER_DAYS. It is reminded at most once per calendar
 * day: the unique (profile_id, reminder_date) row is inserted BEFORE the send, so
 * two instances of the job, or a retry, cannot both send.
 *
 * The message goes through `notifyProfile`, the same real-email path every other
 * profile notification uses. A profile with no notification target gets a
 * `failed` log row and is not retried until the next day.
 */
export class CheckInReminderService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(private profileService: ProfileService) {}

  /** Start the in-process job. Off when POLL_MS is 0 and always off under test. */
  start() {
    if (config.NODE_ENV === 'test' || config.CHECKIN_REMINDER_POLL_MS === 0 || this.timer) return;
    this.timer = setInterval(() => {
      // A run slower than the interval must not overlap itself.
      if (this.running) return;
      this.running = true;
      this.run(new Date())
        .catch((err) => logger.error({ err }, 'Check-in reminder run failed'))
        .finally(() => {
          this.running = false;
        });
    }, config.CHECKIN_REMINDER_POLL_MS);
    logger.info({ everyMs: config.CHECKIN_REMINDER_POLL_MS }, 'Check-in reminder job started');
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async run(now: Date): Promise<ReminderRunResult> {
    const today = utcDate(now);
    const afterDays = config.CHECKIN_REMINDER_AFTER_DAYS;
    const result: ReminderRunResult = {
      as_of: now.toISOString(),
      reminder_date: today,
      after_days: afterDays,
      evaluated: 0,
      due: 0,
      sent: 0,
      failed: 0,
      already_reminded: 0,
      not_due: 0,
      skipped_inactive: 0,
    };

    // Active profiles with at least one active task, and when their plan began.
    const withTasks = await db
      .select({
        profile_id: care_plan_task.profile_id,
        since: sql<Date>`min(${care_plan_task.active_from})`,
        first_name: profiles.first_name,
      })
      .from(care_plan_task)
      .innerJoin(profiles, eq(profiles.id, care_plan_task.profile_id))
      .where(sql`${care_plan_task.status} = 'active' AND ${profiles.status} = 'active'`)
      .groupBy(care_plan_task.profile_id, profiles.first_name);
    result.evaluated = withTasks.length;
    if (withTasks.length === 0) return result;

    const lastRows = await db
      .select({
        profile_id: care_plan_check_in.profile_id,
        last: max(care_plan_check_in.check_in_date),
      })
      .from(care_plan_check_in)
      .where(
        inArray(
          care_plan_check_in.profile_id,
          withTasks.map((p) => p.profile_id),
        ),
      )
      .groupBy(care_plan_check_in.profile_id);
    const last = new Map(lastRows.map((r) => [r.profile_id, r.last]));

    for (const profile of withTasks) {
      const reference = last.get(profile.profile_id) ?? utcDate(new Date(profile.since));
      if (dayNumber(today) - dayNumber(reference) < afterDays) {
        result.not_due++;
        continue;
      }
      result.due++;

      try {
        await this.profileService.assertActiveProfileForService(profile.profile_id);
      } catch (err) {
        if (err instanceof NotFoundError) {
          result.skipped_inactive++;
          continue;
        }
        throw err;
      }

      const [claim] = await db
        .insert(check_in_reminder_log)
        .values({
          profile_id: profile.profile_id,
          reminder_date: today,
          notification_status: 'pending',
        })
        .onConflictDoNothing()
        .returning({ id: check_in_reminder_log.id });
      if (!claim) {
        result.already_reminded++;
        continue;
      }

      let status: 'sent' | 'failed' = 'failed';
      try {
        const sent = await this.profileService.notifyProfile({
          profileId: profile.profile_id,
          channel: 'email',
          subject: 'A quick check-in on your care plan',
          body: `Hello ${profile.first_name},\n\nIt has been a few days since your last check-in. When you have a moment, please take a minute to record how your care plan is going.\n\nThank you,\nLongeny`,
          metadata: { kind: 'check_in_reminder', reminder_date: today },
        });
        if (sent.delivered > 0) status = 'sent';
      } catch (err) {
        logger.warn({ err, profileId: profile.profile_id }, 'Check-in reminder could not be sent');
      }
      await db
        .update(check_in_reminder_log)
        .set({ notification_status: status })
        .where(eq(check_in_reminder_log.id, claim.id));
      if (status === 'sent') result.sent++;
      else result.failed++;
    }
    return result;
  }
}
