/**
 * Run the deterministic domain engine over the document-derived fixtures.
 *
 *   bun run eval:domains        (from apps/ai-content-service)
 *
 * Runs the 92 document fixtures plus the rules-2 cases (Optimise gate, hyphen). Prints a per-section table and exits 1 on any mismatch. Known gaps are listed, not failed;
 * a known gap that starts matching the document also fails (remove the mark).
 */
import { RULES2_FIXTURES } from '../test/fixtures/domain-eval/index.js';
import { bySection, evaluate } from './domain-eval.js';

const results = [...evaluate(), ...evaluate(RULES2_FIXTURES)];
const rows = bySection(results);

console.log('\nRRO per-domain eval: engine vs framework document worked examples\n');
console.log('  section            cases  pass  gap  fail');
for (const r of rows) {
  console.log(
    `  ${r.section.padEnd(18)} ${String(r.total).padStart(5)} ${String(r.pass).padStart(5)} ${String(r.knownGap).padStart(4)} ${String(r.fail).padStart(5)}`,
  );
}
const sum = (k: 'total' | 'pass' | 'knownGap' | 'fail') => rows.reduce((a, r) => a + r[k], 0);
console.log(
  `  ${'TOTAL'.padEnd(18)} ${String(sum('total')).padStart(5)} ${String(sum('pass')).padStart(5)} ${String(sum('knownGap')).padStart(4)} ${String(sum('fail')).padStart(5)}\n`,
);

const gaps = results.filter((r) => r.status === 'known_gap');
if (gaps.length > 0) {
  console.log('  known gaps (engine does not match the document):');
  for (const g of gaps) console.log(`    ${g.fixture.id}: ${g.fixture.knownGap}`);
  console.log('');
}
const bad = results.filter((r) => r.status === 'fail' || r.status === 'stale_gap');
for (const b of bad) for (const m of b.mismatches) console.log(`  FAIL ${m}`);
if (bad.length > 0) console.log('');
process.exit(bad.length > 0 ? 1 : 0);
