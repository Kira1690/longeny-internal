/**
 * The rejected-reply diagnostic: raw model text is kept ONLY when REJECTED_REPLY_DIR is set.
 * Pure functions over hand-written replies plus a real temp directory. No model, no AWS.
 *
 *   set -a; source .env; set +a; bun test test/rejected-replies.test.ts
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { interpretDraftReply } from '../src/services/care-plan-draft/bedrock-generator.js';
import {
  REJECTED_REPLY_ENV,
  REJECTED_REPLY_FILE,
  recordRejectedReply,
} from '../src/services/rejected-replies.js';
import { sectionsFromReply } from '../src/services/report-sections/bedrock-writer.js';

const item = (over: Record<string, unknown> = {}) => ({
  item_key: 'nutrition_lifestyle_walk_daily',
  label: 'Walk after meals',
  category: 'lifestyle',
  frequency: 'daily',
  target_count: 1,
  instructions: 'A gentle ten minute walk.',
  ...over,
});
const draftText = (items: unknown[]) =>
  JSON.stringify({ title: 'Plan', summary: 'Habits.', items });
const modelReply = (t: string) => ({
  content: [{ type: 'text', text: t }],
  stop_reason: 'end_turn',
});

let dir: string;
let saved: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rejected-'));
  saved = process.env[REJECTED_REPLY_ENV];
});
afterEach(() => {
  if (saved === undefined) delete process.env[REJECTED_REPLY_ENV];
  else process.env[REJECTED_REPLY_ENV] = saved;
  rmSync(dir, { recursive: true, force: true });
});
const lines = () =>
  readFileSync(join(dir, REJECTED_REPLY_FILE), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));

describe('recordRejectedReply', () => {
  test('writes nothing without a directory', () => {
    delete process.env[REJECTED_REPLY_ENV];
    expect(recordRejectedReply('p', 'r', 'text')).toBe(false);
    expect(existsSync(join(dir, REJECTED_REPLY_FILE))).toBe(false);
  });

  test('appends one JSON object per line, creating the directory', () => {
    const nested = join(dir, 'a', 'b');
    const at = new Date('2026-10-20T10:00:00Z');
    expect(recordRejectedReply('care_plan_draft', 'why', 'one', nested, at)).toBe(true);
    expect(recordRejectedReply('report_sections', 'why2', 'two\nlines', nested, at)).toBe(true);
    const rows = readFileSync(join(nested, REJECTED_REPLY_FILE), 'utf8').trim().split('\n');
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[0] as string)).toEqual({
      at: '2026-10-20T10:00:00.000Z',
      purpose: 'care_plan_draft',
      reason: 'why',
      reply: 'one',
    });
    expect(JSON.parse(rows[1] as string).reply).toBe('two\nlines');
  });

  test('an unwritable path is swallowed, never thrown', () => {
    // A regular file where a directory is needed.
    expect(recordRejectedReply('p', 'r', 'x', dir)).toBe(true);
    expect(recordRejectedReply('p', 'r', 'x', join(dir, REJECTED_REPLY_FILE, 'sub'))).toBe(false);
  });
});

describe('interpretDraftReply records rejections only', () => {
  test('a wording rejection is recorded with reason and the full reply', () => {
    process.env[REJECTED_REPLY_ENV] = dir;
    const text = draftText([item({ instructions: 'You have diabetes and need to act.' })]);
    const r = interpretDraftReply(modelReply(text));
    expect(r).toMatchObject({ refused: true, reason: 'invalid_output' });
    const [row] = lines();
    expect(row.purpose).toBe('care_plan_draft');
    expect(row.reason).toContain('diagnosis, cure or medicine-instruction wording');
    expect(row.reply).toBe(text);
  });

  test('not JSON is recorded as malformed_output', () => {
    process.env[REJECTED_REPLY_ENV] = dir;
    interpretDraftReply(modelReply('Sorry, I cannot.'));
    expect(lines()[0].reason).toStartWith('malformed_output');
  });

  test('an accepted draft writes nothing', () => {
    process.env[REJECTED_REPLY_ENV] = dir;
    const r = interpretDraftReply(modelReply(draftText([item()])));
    expect(r.refused).toBe(false);
    expect(existsSync(join(dir, REJECTED_REPLY_FILE))).toBe(false);
  });

  test('with the variable unset a rejection writes nothing', () => {
    delete process.env[REJECTED_REPLY_ENV];
    interpretDraftReply(modelReply('Sorry, I cannot.'));
    expect(existsSync(join(dir, REJECTED_REPLY_FILE))).toBe(false);
  });
});

describe('sectionsFromReply records contract failures only', () => {
  const sec = (over: Record<string, unknown> = {}) => ({
    type: 'summary',
    markerCode: null,
    title: 'Overall',
    body: 'Calm words.',
    severity: null,
    ...over,
  });
  const reply = (o: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(o) }] });

  test('a contract failure is recorded and the object is still returned unchanged', () => {
    process.env[REJECTED_REPLY_ENV] = dir;
    const bad = { contract: 'sections-v1', sections: [sec({ type: 'flag', severity: null })] };
    expect(sectionsFromReply(reply(bad))).toEqual(bad);
    const [row] = lines();
    expect(row.purpose).toBe('report_sections');
    expect(row.reason).toContain('contract:');
    expect(row.reason).toContain('flag needs a severity');
    expect(JSON.parse(row.reply)).toEqual(bad);
  });

  test('a reply with no JSON is recorded, then still throws the 502', () => {
    process.env[REJECTED_REPLY_ENV] = dir;
    const noJson = { content: [{ type: 'text', text: 'I cannot help with that.' }] };
    expect(() => sectionsFromReply(noJson)).toThrow();
    expect(lines()[0].reason).toContain('no valid JSON');
  });

  test('a valid narrative writes nothing', () => {
    process.env[REJECTED_REPLY_ENV] = dir;
    sectionsFromReply(reply({ contract: 'sections-v1', sections: [sec()] }));
    expect(existsSync(join(dir, REJECTED_REPLY_FILE))).toBe(false);
  });
});
