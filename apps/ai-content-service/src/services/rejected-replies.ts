import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Diagnostic: keep the raw text of a model reply that our own checks rejected, so a real
 * acceptance run can show WHY (which phrase, which field) instead of only THAT.
 *
 * Off unless the environment variable REJECTED_REPLY_DIR is set. The reply can hold health
 * information, so it is never logged and never written by default; the directory must lie
 * outside committed files (the real-run script uses test/fixtures/private/rejected-replies,
 * which is gitignored). Appends one JSON object per line to `rejected-replies.jsonl`.
 *
 * It must never change behaviour: any failure to write is swallowed.
 */

export const REJECTED_REPLY_ENV = 'REJECTED_REPLY_DIR';
export const REJECTED_REPLY_FILE = 'rejected-replies.jsonl';

export interface RejectedReplyRecord {
  at: string;
  purpose: string;
  reason: string;
  reply: string;
}

/**
 * Append one rejection to `<dir>/rejected-replies.jsonl`. `dir` defaults to the environment
 * variable; with neither, nothing is written. Returns true only when a line was written.
 */
export function recordRejectedReply(
  purpose: string,
  reason: string,
  reply: string,
  dir: string | undefined = process.env[REJECTED_REPLY_ENV],
  now: Date = new Date(),
): boolean {
  if (!dir) return false;
  try {
    mkdirSync(dir, { recursive: true });
    const record: RejectedReplyRecord = { at: now.toISOString(), purpose, reason, reply };
    appendFileSync(join(dir, REJECTED_REPLY_FILE), `${JSON.stringify(record)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}
