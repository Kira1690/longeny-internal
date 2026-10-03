/**
 * `bun run usage:report -- <reportId>` prints what one report cost.
 * Reads the database directly; needs AI_CONTENT_DATABASE_URL.
 */
import { reportUsage } from '../services/usage/queries.js';

const reportId = process.argv[2];
if (!reportId || !/^[0-9a-f-]{36}$/i.test(reportId)) {
  console.error('usage: bun run usage:report -- <reportId>');
  process.exit(2);
}

try {
  const u = await reportUsage(reportId);
  console.log(`report ${u.reportId}`);
  console.log(
    `  model:    ${u.modelCalls} calls, ${u.inputTokens} in / ${u.outputTokens} out, $${u.modelCostUsd.toFixed(6)}`,
  );
  console.log(`  textract: ${u.textractPages} pages, $${u.textractCostUsd.toFixed(6)}`);
  console.log(
    `  failed calls: ${u.failedCalls}${u.unpricedCalls ? `, unpriced calls: ${u.unpricedCalls} (total is a floor)` : ''}`,
  );
  console.log(`  TOTAL: $${u.totalCostUsd.toFixed(6)}  (pricing ${u.pricingVersion})`);
  process.exit(0);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
