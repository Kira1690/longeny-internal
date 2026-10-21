/**
 * Shared registry-completeness checks (V-W14-1). Each service's `test/gdpr-registry.test.ts`
 * calls `describeRegistry(...)` with its own registry and database; the checks are the same.
 *
 * What fails the test:
 *   - a table exists in the database and is not in the registry (a new table cannot ship without
 *     a decision about its personal data);
 *   - a registry entry names a table that no longer exists;
 *   - a key, scrub, via or actor column does not exist, or a scrubbed column is NOT NULL for a
 *     scrub to `null`;
 *   - a privileged entry has no row in `gdpr_privileged_target` for the operation it needs;
 *   - class and shape contradict each other (an `erase` entry with a scrub, a `reference` entry
 *     with keys, an entry that selects no rows at all).
 *
 * Database-first: it reads information_schema on the real database.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { type GdprTable, registryDrift } from '@longeny/types';
import postgres from 'postgres';

interface ColumnInfo {
  nullable: boolean;
  type: string;
}

export function describeRegistry(
  service: string,
  registry: readonly GdprTable[],
  databaseUrlEnv: string,
) {
  const url = process.env[databaseUrlEnv];
  if (!url) throw new Error(`${databaseUrlEnv} is required (set -a; source .env; set +a)`);
  const sql = postgres(url, { max: 2 });
  const byName = new Map(registry.map((t) => [t.table, t]));

  describe(`${service} GDPR registry`, () => {
    test('every table in the database is in the registry, and nothing is stale', async () => {
      const drift = await registryDrift(sql as never, registry);
      expect(drift.unlisted).toEqual([]);
      expect(drift.stale).toEqual([]);
    });

    test('no table is listed twice', () => {
      expect(registry.length).toBe(byName.size);
    });

    test('every entry has a reason and a coherent class', () => {
      const problems: string[] = [];
      for (const t of registry) {
        const bad = (m: string) => problems.push(`${t.table}: ${m}`);
        if (t.reason.length <= 15) bad('reason is missing or too short');
        if (t.class === 'reference') {
          if (t.keys.length > 0 || t.via || t.scrub) bad('reference table with keys, via or scrub');
        } else if (!t.orchestrated && !t.unkeyed && t.keys.length === 0 && !t.via) {
          bad('selects no rows (no keys, no via)');
        }
        if (t.class === 'erase' && t.scrub) bad('erase entry with a scrub');
        if (t.class === 'anonymise' && Object.keys(t.scrub ?? {}).length === 0)
          bad('anonymise without a scrub');
        if (t.class !== 'reference' && t.export !== 'rows' && (t.exportReason ?? '').length <= 5)
          bad('partial export without a reason');
        if (t.exportOmit && (t.exportReason ?? '').length <= 5)
          bad('omitted columns without a reason');
      }
      expect(problems).toEqual([]);
    });

    test('via chains end at a listed table that selects by the subject', () => {
      for (const t of registry) {
        let cur: GdprTable | undefined = t;
        let hops = 0;
        while (cur?.via) {
          cur = byName.get(cur.via.parent);
          expect(cur).toBeDefined();
          if (++hops > 4) throw new Error(`${t.table}: via chain too long`);
        }
        if (t.via) expect(cur?.keys.length ?? 0).toBeGreaterThan(0);
      }
    });

    test('every named column exists; scrubbed columns accept the value', async () => {
      const cols = await sql<
        { table_name: string; column_name: string; is_nullable: string; data_type: string }[]
      >`
        SELECT table_name, column_name, is_nullable, data_type
          FROM information_schema.columns WHERE table_schema = 'public'`;
      const info = new Map<string, ColumnInfo>();
      for (const c of cols) {
        info.set(`${c.table_name}.${c.column_name}`, {
          nullable: c.is_nullable === 'YES',
          type: c.data_type,
        });
      }
      const problems: string[] = [];
      const need = (table: string, column: string, what: string) => {
        if (!info.has(`${table}.${column}`))
          problems.push(`${table}.${column} (${what}) does not exist`);
      };
      for (const t of registry) {
        for (const k of t.keys) need(t.table, k.column, 'key');
        for (const k of t.actorRefs ?? []) need(t.table, k.column, 'actor ref');
        if (t.via) {
          need(t.table, t.via.column, 'via');
          need(t.via.parent, t.via.parentColumn ?? 'id', 'via parent');
        }
        for (const rule of [t, ...(t.also ?? [])]) {
          for (const k of rule.keys) need(t.table, k.column, 'key');
          if (rule.via) need(t.table, rule.via.column, 'via');
          for (const [col, v] of Object.entries(rule.scrub ?? {})) {
            need(t.table, col, 'scrub');
            const meta = info.get(`${t.table}.${col}`);
            if (meta && v === 'null' && !meta.nullable) {
              problems.push(`${t.table}.${col} is scrubbed to null but is NOT NULL`);
            }
          }
        }
        for (const col of t.exportOmit ?? []) need(t.table, col, 'exportOmit');
      }
      expect(problems).toEqual([]);
    });

    test('a privileged entry is backed by the allow-list of the privileged function', async () => {
      const [exists] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'gdpr_privileged_target'`;
      if (!exists?.n) {
        // A service with no append-only tables has no allow-list, and must mark nothing privileged.
        expect(registry.filter((t) => t.privileged).map((t) => t.table)).toEqual([]);
        return;
      }
      const allowed = await sql<{ table_name: string; operation: string }[]>`
        SELECT table_name, operation FROM gdpr_privileged_target`;
      const have = new Set(allowed.map((a) => `${a.table_name}:${a.operation}`));
      const problems: string[] = [];
      for (const t of registry) {
        if (!t.privileged) continue;
        const op = t.class === 'erase' ? 'delete' : 'update';
        if (!have.has(`${t.table}:${op}`))
          problems.push(`${t.table} needs ${op} in gdpr_privileged_target`);
      }
      // And the other way: an allow-list row for a table the registry does not mark privileged.
      for (const a of allowed) {
        if (!byName.get(a.table_name)?.privileged) {
          problems.push(`${a.table_name} is in the allow-list but not marked privileged`);
        }
      }
      expect(problems).toEqual([]);
    });

    test('every table with an append-only trigger is marked privileged (or is retained as evidence)', async () => {
      const trig = await sql<{ table_name: string }[]>`
        SELECT DISTINCT c.relname AS table_name
          FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
         WHERE NOT t.tgisinternal
           AND (t.tgname ILIKE '%append%' OR t.tgname ILIKE '%immutable%' OR t.tgname ILIKE '%guard%')`;
      const problems: string[] = [];
      for (const r of trig) {
        const e = byName.get(r.table_name);
        if (!e) continue; // reported by the drift test
        if (e.class === 'reference' || e.class === 'retain_by_law') continue;
        if (!e.privileged && e.class !== 'audit_append_only') {
          problems.push(
            `${r.table_name} has a mutation-blocking trigger but is not marked privileged`,
          );
        }
      }
      expect(problems).toEqual([]);
    });
  });

  afterAll(async () => {
    await sql.end();
  });
}
