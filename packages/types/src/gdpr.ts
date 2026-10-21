/**
 * GDPR export / erasure registry and engine (V-W14-1).
 *
 * ONE description of "which tables can hold personal data, and what happens to them" per
 * service, and ONE small engine that turns that description into SQL. The export, the erasure
 * and the "a table nobody classified" test all read the same registry, so a table cannot be
 * added to a database and forgotten by the erasure: the registry-completeness test compares the
 * registry with information_schema and fails on any table that is not listed.
 *
 * The engine is pure: it takes a minimal SQL executor (`GdprDb`, which postgres.js satisfies
 * with `sql.unsafe`), never imports a driver and builds statements only from the registry
 * (identifiers are validated against `^[a-z_][a-z0-9_]*$`; subject ids travel as parameters).
 *
 * Classes
 * -------
 *   erase              delete the subject's rows
 *   anonymise          keep the row, overwrite the columns in `scrub` (identifiers, free text)
 *   retain_by_law      keep the row because a rule requires it (financial records); the link to the
 *                      person is cut by `scrub`; amounts and dates stay
 *   audit_append_only  evidence that must outlive the data (access logs, consent audit). Kept;
 *                      only the columns in `scrub` (IP address, user agent, free text) are blanked.
 *                      Tables guarded by an append-only trigger are written ONLY through the
 *                      privileged SQL function `gdpr_privileged_apply` (migration 0020), never by
 *                      a plain UPDATE/DELETE.
 *   reference          no personal data of the subject (dictionaries, settings, counters)
 */

export const GDPR_CLASSES = [
  'erase',
  'anonymise',
  'retain_by_law',
  'audit_append_only',
  'reference',
] as const;
export type GdprClass = (typeof GDPR_CLASSES)[number];

/**
 * Which set of the subject's ids a column is compared with.
 *   profile   profiles.id of every profile under the account (any status)
 *   account   users.id AND the credential id (JWT sub); the services store either, sometimes both
 *   provider  providers.id of the account's provider record(s)
 *   email     lower-cased addresses of the account and its profiles
 *   any       every uuid above (generic entity_id columns)
 */
export type GdprIdKind = 'profile' | 'account' | 'provider' | 'email' | 'any';

export interface GdprKey {
  column: string;
  kind: GdprIdKind;
  /** `text` for varchar id columns (phi_access_log.actor_id). Default uuid; email is always text. */
  type?: 'uuid' | 'text';
}

/** What a scrubbed column becomes. */
export type GdprScrub =
  | 'null'
  | 'nil_uuid'
  | 'empty_object'
  | 'empty_array'
  | 'erased_text'
  | 'erased_email'
  | 'random_uuid'
  /**
   * An identifier replaced by a fresh random uuid that is stored nowhere (no key, no mapping), so
   * it cannot be reversed by anyone, us included. Privileged tables: ONE token per replaced id
   * (a patient's notes stay grouped under one pseudonym); other tables: one per row.
   */
  | 'pseudonym'
  | 'now'
  | { literal: string | number | boolean };

export interface GdprRule {
  class: GdprClass;
  /** Rows belong to the subject when ANY key matches. */
  keys: GdprKey[];
  /** Rows reached through a parent table: `column IN (SELECT parentColumn FROM parent WHERE <parent matches>)`. */
  via?: { column: string; parent: string; parentColumn?: string };
  /** anonymise / retain_by_law / audit_append_only: column to new value. */
  scrub?: Record<string, GdprScrub>;
  /** Why this class. Required: the registry is also the documentation. */
  reason: string;
}

export interface GdprTable extends GdprRule {
  table: string;
  /**
   * Columns that name the subject as the ACTING user on rows that belong to someone else (a
   * clinician's note, an admin's decision). The rows stay; the opaque id now points to an
   * anonymised account row. Listed so the sweep can tell "retained by design" from "missed".
   */
  actorRefs?: GdprKey[];
  /** A second behaviour for the same table (a provider's seat on somebody else's care team). */
  also?: GdprRule[];
  /**
   * retain_by_law only: which retention clock applies. The period is a config value of the
   * service (`CLINICAL_RECORD_RETENTION_YEARS`, `PAYMENT_RETENTION_YEARS`); the certificate records it.
   */
  retention?: 'clinical' | 'financial';
  /** True for a table protected by an append-only trigger: written only through the privileged function. */
  privileged?: boolean;
  /**
   * Personal data may sit here but nothing in the row identifies the account, so no rule can select
   * it. The value says why and names the G row; it is the explicit alternative to forgetting.
   */
  unkeyed?: string;
  /** The orchestrator handles this table itself (the erasure bookkeeping); the engine skips it. */
  orchestrated?: boolean;
  /** How the table appears in the export. */
  export: 'rows' | 'count' | 'none';
  /** Why the export is partial or absent. */
  exportReason?: string;
  /** Columns left out of the export (token hashes, secrets). */
  exportOmit?: string[];
}

export interface GdprSubject {
  profileIds: string[];
  /** users.id and the credential id. */
  accountIds: string[];
  providerIds: string[];
  /** lower-cased */
  emails: string[];
}

export interface GdprDb {
  unsafe(
    query: string,
    params?: unknown[],
    // biome-ignore lint/suspicious/noExplicitAny: driver rows
  ): PromiseLike<any[] & { count?: number }>;
}

export interface GdprTableReport {
  table: string;
  class: GdprClass;
  /** deleted | scrubbed | retained | none */
  action: 'deleted' | 'scrubbed' | 'retained' | 'none';
  /** Rows affected (deleted / scrubbed) or still held (retained). */
  rows: number;
  /** Rows still matching the subject after the step (retained by design, or a miss). */
  remaining?: number;
}

const IDENT = /^[a-z_][a-z0-9_]*$/;
function ident(name: string): string {
  if (!IDENT.test(name)) throw new Error(`gdpr registry: bad identifier "${name}"`);
  return `"${name}"`;
}

export const NIL_UUID = '00000000-0000-0000-0000-000000000000';

export const GDPR_REGISTRY_FORMAT = 1;

/** Params are always, in order: profile uuid[], account uuid[], provider uuid[], email text[], any uuid[]. */
export function subjectParams(subject: GdprSubject): unknown[] {
  const any = [...new Set([...subject.profileIds, ...subject.accountIds, ...subject.providerIds])];
  return [
    pgArray(subject.profileIds),
    pgArray(subject.accountIds),
    pgArray(subject.providerIds),
    pgArray(subject.emails.map((e) => e.toLowerCase())),
    pgArray(any),
  ];
}

/** postgres.js serialises a JS array for the `::type[]` cast in the SQL (a literal string would not be). */
function pgArray(values: string[]): string[] {
  return values;
}

const SLOT: Record<GdprIdKind, number> = { profile: 1, account: 2, provider: 3, email: 4, any: 5 };

function keySql(key: GdprKey): string {
  const col = ident(key.column);
  const slot = SLOT[key.kind];
  if (key.kind === 'email') return `lower(${col}::text) = ANY($${slot}::text[])`;
  if (key.type === 'text') return `${col}::text = ANY($${slot}::text[])`;
  return `${col} = ANY($${slot}::uuid[])`;
}

export function indexRegistry(registry: readonly GdprTable[]): Map<string, GdprTable> {
  const map = new Map<string, GdprTable>();
  for (const t of registry) {
    if (map.has(t.table)) throw new Error(`gdpr registry: table "${t.table}" listed twice`);
    map.set(t.table, t);
  }
  return map;
}

/**
 * The WHERE condition that selects the subject's rows for one rule. `FALSE` when the rule has no
 * way to identify rows (a reference table).
 */
export function ruleWhere(rule: GdprRule, byTable: Map<string, GdprTable>, depth = 0): string {
  if (depth > 3) throw new Error('gdpr registry: "via" chain too deep');
  const parts: string[] = rule.keys.map(keySql);
  if (rule.via) {
    const parent = byTable.get(rule.via.parent);
    if (!parent) throw new Error(`gdpr registry: via parent "${rule.via.parent}" is not listed`);
    const parentWhere = ruleWhere(parent, byTable, depth + 1);
    parts.push(
      `${ident(rule.via.column)} IN (SELECT ${ident(rule.via.parentColumn ?? 'id')} FROM ${ident(
        parent.table,
      )} WHERE ${parentWhere})`,
    );
  }
  if (parts.length === 0) return 'FALSE';
  const body = `(${parts.join(' OR ')})`;
  // Postgres refuses a statement that sends a parameter it never mentions ("could not determine
  // data type of parameter $n"). The five subject slots are always sent, so every top-level
  // condition mentions all five; the extra terms are always true.
  return depth === 0 ? `(${body} AND ${ALL_SLOTS})` : body;
}

const ALL_SLOTS =
  'cardinality($1::uuid[]) >= 0 AND cardinality($2::uuid[]) >= 0 AND cardinality($3::uuid[]) >= 0 AND cardinality($4::text[]) >= 0 AND cardinality($5::uuid[]) >= 0';

function scrubExpr(value: GdprScrub): string {
  if (typeof value === 'object') {
    const lit = value.literal;
    if (typeof lit === 'number' || typeof lit === 'boolean') return String(lit);
    if (!/^[A-Za-z0-9 _:.\-[\]]*$/.test(lit)) throw new Error('gdpr registry: unsafe literal');
    return `'${lit}'`;
  }
  switch (value) {
    case 'null':
      return 'NULL';
    case 'nil_uuid':
      return `'${NIL_UUID}'`;
    case 'empty_object':
      return `'{}'`;
    case 'empty_array':
      return `'[]'`;
    case 'erased_text':
      return `'[erased]'`;
    case 'erased_email':
      return `('erased-' || "id"::text || '@erased.invalid')`;
    case 'random_uuid':
    case 'pseudonym':
      return 'gen_random_uuid()';
    case 'now':
      return 'now()';
  }
}

/** "col IS DISTINCT FROM <value>" for each scrubbed column: a second pass finds nothing to do. */
function scrubNeeded(scrub: Record<string, GdprScrub>): string {
  return Object.entries(scrub)
    .map(([col, v]) => {
      if (v === 'random_uuid' || v === 'pseudonym') return 'TRUE';
      if (v === 'now') return `${ident(col)} IS NULL`;
      return `${ident(col)}::text IS DISTINCT FROM (${scrubExpr(v)})::text`;
    })
    .join(' OR ');
}

function setList(scrub: Record<string, GdprScrub>): string {
  return Object.entries(scrub)
    .map(([col, v]) => `${ident(col)} = ${scrubExpr(v)}`)
    .join(', ');
}

/** The scrub as the privileged function receives it: column to SQL-expression name. */
function privilegedSet(scrub: Record<string, GdprScrub>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [col, v] of Object.entries(scrub)) {
    out[col] = typeof v === 'object' ? `literal:${String(v.literal)}` : v;
  }
  return out;
}

function privilegedKeyIds(key: GdprKey, subject: GdprSubject): string[] {
  switch (key.kind) {
    case 'profile':
      return subject.profileIds;
    case 'account':
      return subject.accountIds;
    case 'provider':
      return subject.providerIds;
    case 'email':
      return subject.emails.map((e) => e.toLowerCase());
    case 'any':
      return [...new Set([...subject.profileIds, ...subject.accountIds, ...subject.providerIds])];
  }
}

async function count(db: GdprDb, table: string, where: string, params: unknown[]): Promise<number> {
  const rows = await db.unsafe(
    `SELECT count(*)::int AS n FROM ${ident(table)} WHERE ${where}`,
    params,
  );
  return Number(rows[0]?.n ?? 0);
}

async function applyRule(
  db: GdprDb,
  entry: GdprTable,
  rule: GdprRule,
  byTable: Map<string, GdprTable>,
  subject: GdprSubject,
  params: unknown[],
): Promise<GdprTableReport> {
  const where = ruleWhere(rule, byTable);
  const base = { table: entry.table, class: rule.class };
  if (where === 'FALSE' || rule.class === 'reference') {
    return { ...base, action: 'none', rows: 0, remaining: 0 };
  }

  const privileged = entry.privileged === true;
  if (privileged && rule.via) {
    throw new Error(`gdpr registry: privileged table "${entry.table}" cannot use "via"`);
  }

  if (rule.class === 'erase') {
    if (privileged) {
      let rows = 0;
      for (const key of rule.keys) {
        const ids = privilegedKeyIds(key, subject);
        if (ids.length === 0) continue;
        rows += await privilegedApply(db, 'delete', entry.table, key, ids, null);
      }
      return {
        ...base,
        action: 'deleted',
        rows,
        remaining: await count(db, entry.table, where, params),
      };
    }
    const res = await db.unsafe(`DELETE FROM ${ident(entry.table)} WHERE ${where}`, params);
    return {
      ...base,
      action: 'deleted',
      rows: res.count ?? 0,
      remaining: await count(db, entry.table, where, params),
    };
  }

  // anonymise / retain_by_law / audit_append_only
  const scrub = rule.scrub;
  if (!scrub || Object.keys(scrub).length === 0) {
    const held = await count(db, entry.table, where, params);
    return { ...base, action: 'retained', rows: held, remaining: held };
  }
  let rows = 0;
  if (privileged) {
    for (const key of rule.keys) {
      const ids = privilegedKeyIds(key, subject);
      if (ids.length === 0) continue;
      rows += await privilegedApply(db, 'update', entry.table, key, ids, privilegedSet(scrub));
    }
  } else {
    const res = await db.unsafe(
      `UPDATE ${ident(entry.table)} SET ${setList(scrub)} WHERE ${where} AND (${scrubNeeded(scrub)})`,
      params,
    );
    rows = res.count ?? 0;
  }
  const remaining = await count(db, entry.table, where, params);
  return {
    ...base,
    action: rule.class === 'anonymise' ? 'scrubbed' : 'retained',
    rows,
    remaining,
  };
}

/**
 * Call the privileged SQL function (migration 0020). It is the ONLY way to change an
 * append-only table: it runs as a dedicated role that the table triggers recognise, and it
 * checks table, column and operation against `gdpr_privileged_target`.
 */
async function privilegedApply(
  db: GdprDb,
  op: 'delete' | 'update',
  table: string,
  key: GdprKey,
  ids: string[],
  set: Record<string, string> | null,
): Promise<number> {
  const rows = await db.unsafe(
    'SELECT gdpr_privileged_apply($1::text, $2::text, $3::text, $4::text[], $5::text::jsonb) AS n',
    [op, table, key.column, pgArray(ids), set === null ? null : JSON.stringify(set)],
  );
  return Number(rows[0]?.n ?? 0);
}

/**
 * Erase the subject across the registry, in registry order (children first). Returns one report
 * per rule applied. The caller owns the transaction (`db` is the transaction handle).
 */
export async function eraseWithRegistry(
  db: GdprDb,
  registry: readonly GdprTable[],
  subject: GdprSubject,
): Promise<GdprTableReport[]> {
  const byTable = indexRegistry(registry);
  const params = subjectParams(subject);
  const reports: GdprTableReport[] = [];
  for (const entry of registry) {
    if (entry.orchestrated) continue;
    reports.push(await applyRule(db, entry, entry, byTable, subject, params));
    for (const extra of entry.also ?? []) {
      reports.push(await applyRule(db, entry, extra, byTable, subject, params));
    }
  }
  return reports;
}

export interface GdprExportTable {
  class: GdprClass;
  count: number;
  rows?: Record<string, unknown>[];
  omitted_columns?: string[];
  note?: string;
}

/** Every row of every registry table that belongs to the subject. Reference tables are not listed. */
export async function exportWithRegistry(
  db: GdprDb,
  registry: readonly GdprTable[],
  subject: GdprSubject,
): Promise<Record<string, GdprExportTable>> {
  const byTable = indexRegistry(registry);
  const params = subjectParams(subject);
  const out: Record<string, GdprExportTable> = {};
  for (const entry of registry) {
    if (entry.class === 'reference' && !entry.also?.length) continue;
    const rules: GdprRule[] = [entry, ...(entry.also ?? [])].filter((r) => r.class !== 'reference');
    const wheres = rules.map((r) => ruleWhere(r, byTable)).filter((w) => w !== 'FALSE');
    if (wheres.length === 0) continue;
    const where = wheres.map((w) => `(${w})`).join(' OR ');
    if (entry.export === 'none') {
      out[entry.table] = {
        class: entry.class,
        count: await count(db, entry.table, where, params),
        note: entry.exportReason ?? 'not part of the export',
      };
      continue;
    }
    if (entry.export === 'count') {
      out[entry.table] = {
        class: entry.class,
        count: await count(db, entry.table, where, params),
        note: entry.exportReason,
      };
      continue;
    }
    const omit = entry.exportOmit ?? [];
    for (const col of omit) ident(col);
    const rows = await db.unsafe(
      omit.length > 0
        ? `SELECT to_jsonb(t) - $6::text[] AS row FROM ${ident(entry.table)} t WHERE ${where}`
        : `SELECT to_jsonb(t) AS row FROM ${ident(entry.table)} t WHERE ${where}`,
      omit.length > 0 ? [...params, pgArray(omit)] : params,
    );
    out[entry.table] = {
      class: entry.class,
      count: rows.length,
      rows: rows.map((r) => r.row as Record<string, unknown>),
      ...(omit.length > 0 ? { omitted_columns: omit } : {}),
      ...(entry.exportReason ? { note: entry.exportReason } : {}),
    };
  }
  return out;
}

/** Rows still matching the subject in every non-reference table, for the post-erase assertion. */
export async function remainingRows(
  db: GdprDb,
  registry: readonly GdprTable[],
  subject: GdprSubject,
): Promise<Record<string, number>> {
  const byTable = indexRegistry(registry);
  const params = subjectParams(subject);
  const out: Record<string, number> = {};
  for (const entry of registry) {
    if (entry.orchestrated) continue;
    // The primary rule only: an `also` rule (a clinician's ended seat) keeps its rows by design.
    const w = ruleWhere(entry, byTable);
    if (w === 'FALSE') continue;
    out[entry.table] = await count(db, entry.table, w, params);
  }
  return out;
}

/** Tables in the database that the registry does not list, and registry names the database lacks. */
export async function registryDrift(
  db: GdprDb,
  registry: readonly GdprTable[],
): Promise<{ unlisted: string[]; stale: string[] }> {
  const rows = await db.unsafe(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        AND table_name NOT LIKE '\\_\\_drizzle%' AND table_name <> 'drizzle_migrations'`,
  );
  const inDb = new Set(rows.map((r) => String(r.table_name)));
  const listed = new Set(registry.map((t) => t.table));
  return {
    unlisted: [...inDb].filter((t) => !listed.has(t)).sort(),
    stale: [...listed].filter((t) => !inDb.has(t)).sort(),
  };
}

/** Registry classes counted, for the report and the docs table. */
export function registryCounts(registry: readonly GdprTable[]): Record<GdprClass, number> {
  const out: Record<GdprClass, number> = {
    erase: 0,
    anonymise: 0,
    retain_by_law: 0,
    audit_append_only: 0,
    reference: 0,
  };
  for (const t of registry) out[t.class]++;
  return out;
}

// ── Orchestration shapes (user-provider orchestrates; every service answers in these) ─────────

/** What one service reports after an erase. No personal data: names of tables and counts. */
export interface GdprServiceErasure {
  service: string;
  tables: GdprTableReport[];
  /** Objects removed from storage (S3 keys are NOT listed: they embed profile ids). */
  objects_deleted?: number;
  notes?: string[];
  /** Tables kept under a legal retention period. Counts only. */
  retention?: Record<string, GdprRetention>;
}

export interface GdprRetention {
  clock: 'clinical' | 'financial';
  years: number;
  /** Rows kept (after the person was cut loose) by this erasure. */
  rows: number;
}

/** What the erasure kept under a retention period, for the certificate (table names and counts only). */
export function retentionSummary(
  registry: readonly GdprTable[],
  reports: readonly GdprTableReport[],
  years: Record<'clinical' | 'financial', number>,
): Record<string, GdprRetention> {
  const out: Record<string, GdprRetention> = {};
  for (const entry of registry) {
    if (!entry.retention || entry.class !== 'retain_by_law') continue;
    const rows = reports
      .filter((r) => r.table === entry.table && r.class === 'retain_by_law')
      .reduce((n, r) => n + r.rows, 0);
    out[entry.table] = { clock: entry.retention, years: years[entry.retention], rows };
  }
  return out;
}

/** The erasure certificate (table `gdpr_erasure_certificate`): ids hashed, counts only. */
export interface GdprErasureCertificate {
  id: string;
  request_id: string | null;
  /** sha256 of users.id: whoever holds the id can check it, nobody can read the id back from the hash. */
  subject_hash: string;
  executed_by: 'subject' | 'admin' | 'system';
  profile_count: number;
  services: Record<
    string,
    {
      tables: Record<string, { action: string; rows: number; remaining: number }>;
      objects_deleted: number;
    }
  >;
  /** Totals by action across services. */
  totals: { deleted: number; scrubbed: number; retained_rows: number };
  registry_digest: string;
  started_at: string;
  completed_at: string;
}

/** What orchestration passes to a downstream service. */
export interface GdprSubjectPayload {
  subject: GdprSubject;
  /** users.id and credential id are both in subject.accountIds; the orchestrator names them for services that need one. */
  userId: string;
  credentialId: string;
}

/** A driver handle that can run a transaction (postgres.js `sql`). */
export interface GdprClient extends GdprDb {
  begin<T>(fn: (tx: GdprDb) => Promise<T>): Promise<T>;
}

/**
 * Run the erasure inside ONE transaction. `before` runs first in the same transaction (a service's
 * own steps, such as collecting object keys); if anything throws, nothing is erased.
 */
export async function eraseTransactional(
  client: GdprClient,
  registry: readonly GdprTable[],
  subject: GdprSubject,
  lockKey?: string,
): Promise<GdprTableReport[]> {
  return client.begin(async (tx) => {
    if (lockKey) {
      // Two erasures of the same account (a retry racing a scan) must not interleave.
      await tx.unsafe('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [lockKey]);
    }
    return eraseWithRegistry(tx, registry, subject);
  });
}

/** Sum a report list the way the certificate and the docs table show it. */
export function summariseReports(reports: readonly GdprTableReport[]) {
  const tables: Record<string, { action: string; rows: number; remaining: number }> = {};
  for (const r of reports) {
    const prev = tables[r.table];
    tables[r.table] = {
      action: prev && prev.action !== r.action ? `${prev.action}+${r.action}` : r.action,
      rows: (prev?.rows ?? 0) + r.rows,
      remaining: Math.max(prev?.remaining ?? 0, r.remaining ?? 0),
    };
  }
  return tables;
}

/** Stable digest of a registry (table and class only), written on the certificate. */
export async function registryDigest(registry: readonly GdprTable[]): Promise<string> {
  const text = registry
    .map((t) => `${t.table}:${t.class}:${(t.also ?? []).map((a) => a.class).join(',')}`)
    .sort()
    .join('|');
  const bytes = new TextEncoder().encode(`v${GDPR_REGISTRY_FORMAT}|${text}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** SHA-256 hex of a string (the certificate's subject hash). */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
