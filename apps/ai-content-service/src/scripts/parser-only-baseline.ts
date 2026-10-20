import type { ExtractionModel } from '../services/biomarkers/extraction-model.js';

/**
 * The parser-only BASELINE for `bun run gold:eval` — not a model.
 *
 * With no model attached, a page the parser cannot read must still be routed
 * somewhere by the extraction service. This stand-in answers every such page
 * with an empty result (no readings, nothing unmapped), so the run measures what
 * the parser alone extracts and what it has to hand over. It never produces a
 * reading, so no number it contributes can be mistaken for a model's.
 *
 * `calls` lists the pages that were handed over, in order. Its model id is
 * `parser-only-baseline`; a run that used it is never written to the model
 * record (last-run.model.json).
 */
export const PARSER_ONLY_BASELINE_ID = 'parser-only-baseline';

export function parserOnlyBaseline(): ExtractionModel & { calls: number[][] } {
  const calls: number[][] = [];
  return {
    calls,
    async extract(pages) {
      calls.push(pages.map((p) => p.pageNumber));
      return {
        output: { contract: 'extract-v1', readings: [], unmapped: [], unreadable: [] },
        modelId: PARSER_ONLY_BASELINE_ID,
        promptVersion: PARSER_ONLY_BASELINE_ID,
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    },
  };
}
