import { BadRequestError, NotFoundError } from '@longeny/errors';
import { sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { PRICING_VERSION } from './pricing.js';

const n = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

/** `since` as a Date, or null when absent. A value that is not a date is a 400, not "everything". */
export function parseSince(raw: string | undefined): Date | null {
  if (raw === undefined || raw === '') return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw new BadRequestError('since must be an ISO 8601 date');
  return d;
}

export interface ReportUsage {
  reportId: string;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  modelCostUsd: number;
  /** Pages billed by Textract. Fake-OCR pages are not in it. */
  textractPages: number;
  textractCostUsd: number;
  /** Paid cost only: rows with provider 'fake' are excluded (they cost 0 and are not spend). */
  totalCostUsd: number;
  /** Pages read by the fake OCR (local runs). Shown apart; never priced, never in a total. */
  fakePages: number;
  /** Successful calls whose model had no known price: the total is a floor, not the cost. */
  unpricedCalls: number;
  failedCalls: number;
  firstAt: string;
  lastAt: string;
  pricingVersion: string;
}

/**
 * Cost figures count paid providers only. The local fake OCR is metered under provider 'fake'
 * with cost 0 and shown as `fakePages`; it can never be part of a total.
 */

/** What one report cost. Numbers only: no PHI, no text, just ids and counts. */
export async function reportUsage(reportId: string): Promise<ReportUsage> {
  const rows = (await db.execute(
    sql`SELECT * FROM ai_usage_by_report WHERE document_id = ${reportId}`,
  )) as unknown as Record<string, unknown>[];
  const r = rows[0];
  if (!r) throw new NotFoundError('Usage');
  return {
    reportId,
    modelCalls: n(r.model_calls),
    inputTokens: n(r.input_tokens),
    outputTokens: n(r.output_tokens),
    modelCostUsd: n(r.model_cost_usd),
    textractPages: n(r.textract_pages),
    textractCostUsd: n(r.textract_cost_usd),
    totalCostUsd: n(r.total_cost_usd),
    fakePages: n(r.fake_pages),
    unpricedCalls: n(r.unpriced_calls),
    failedCalls: n(r.failed_calls),
    firstAt: new Date(r.first_at as string).toISOString(),
    lastAt: new Date(r.last_at as string).toISOString(),
    pricingVersion: PRICING_VERSION,
  };
}

export async function profileUsage(profileId: string, since: Date | null) {
  const from = since ?? new Date(0);
  const days = (await db.execute(sql`
    SELECT day, model_calls, input_tokens, output_tokens, textract_pages, total_cost_usd, failed_calls, fake_pages
      FROM ai_usage_by_profile_day
     WHERE profile_id = ${profileId} AND day >= date_trunc('day', ${from.toISOString()}::timestamptz)
     ORDER BY day`)) as unknown as Record<string, unknown>[];
  const perDay = days.map((d) => ({
    day: new Date(d.day as string).toISOString().slice(0, 10),
    modelCalls: n(d.model_calls),
    inputTokens: n(d.input_tokens),
    outputTokens: n(d.output_tokens),
    textractPages: n(d.textract_pages),
    totalCostUsd: n(d.total_cost_usd),
    failedCalls: n(d.failed_calls),
    fakePages: n(d.fake_pages),
  }));
  const sum = (k: keyof (typeof perDay)[number]) => perDay.reduce((a, d) => a + Number(d[k]), 0);
  return {
    profileId,
    since: since?.toISOString() ?? null,
    totals: {
      modelCalls: sum('modelCalls'),
      inputTokens: sum('inputTokens'),
      outputTokens: sum('outputTokens'),
      textractPages: sum('textractPages'),
      totalCostUsd: Number(sum('totalCostUsd').toFixed(6)),
      failedCalls: sum('failedCalls'),
      fakePages: sum('fakePages'),
    },
    perDay,
    pricingVersion: PRICING_VERSION,
  };
}

export async function usageSummary(since: Date | null) {
  const from = (since ?? new Date(0)).toISOString();
  const kinds = (await db.execute(sql`
    SELECT kind, count(*)::int AS calls, COALESCE(sum(input_tokens),0)::bigint AS input_tokens,
           COALESCE(sum(output_tokens),0)::bigint AS output_tokens, COALESCE(sum(pages),0)::int AS pages,
           COALESCE(sum(cost_usd),0) AS cost_usd
      FROM ai_usage WHERE provider <> 'fake' AND occurred_at >= ${from}::timestamptz
     GROUP BY kind ORDER BY kind`)) as unknown as Record<string, unknown>[];
  const failures = (await db.execute(sql`
    SELECT kind, purpose, status, COALESCE(error_code, 'unknown') AS error_code, count(*)::int AS calls
      FROM ai_usage WHERE provider <> 'fake' AND status <> 'ok' AND occurred_at >= ${from}::timestamptz
     GROUP BY kind, purpose, status, error_code ORDER BY calls DESC`)) as unknown as Record<
    string,
    unknown
  >[];
  // Every provider, fake included, so the fake rows are visible but apart from the cost.
  const providers = (await db.execute(sql`
    SELECT provider, kind, count(*)::int AS calls, COALESCE(sum(pages),0)::int AS pages,
           COALESCE(sum(cost_usd),0) AS cost_usd
      FROM ai_usage WHERE occurred_at >= ${from}::timestamptz
     GROUP BY provider, kind ORDER BY provider, kind`)) as unknown as Record<string, unknown>[];
  const fake = providers.filter((p) => p.provider === 'fake');
  const costByKind = Object.fromEntries(kinds.map((k) => [k.kind as string, n(k.cost_usd)]));
  return {
    since: since?.toISOString() ?? null,
    byKind: kinds.map((k) => ({
      kind: k.kind as string,
      calls: n(k.calls),
      inputTokens: n(k.input_tokens),
      outputTokens: n(k.output_tokens),
      pages: n(k.pages),
      costUsd: n(k.cost_usd),
    })),
    costUsdByKind: costByKind,
    /** Every provider, fake included. Only rows with a provider other than 'fake' make the cost. */
    byProvider: providers.map((p) => ({
      provider: p.provider as string,
      kind: p.kind as string,
      calls: n(p.calls),
      pages: n(p.pages),
      costUsd: n(p.cost_usd),
    })),
    fakeCalls: fake.reduce((a, p) => a + n(p.calls), 0),
    fakePages: fake.reduce((a, p) => a + n(p.pages), 0),
    totalCostUsd: Number(
      Object.values(costByKind)
        .reduce((a, b) => a + b, 0)
        .toFixed(6),
    ),
    failures: failures.map((f) => ({
      kind: f.kind as string,
      purpose: f.purpose as string,
      status: f.status as string,
      errorCode: f.error_code as string,
      calls: n(f.calls),
    })),
    pricingVersion: PRICING_VERSION,
  };
}
