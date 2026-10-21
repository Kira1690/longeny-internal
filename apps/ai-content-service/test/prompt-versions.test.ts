/**
 * Prompt versions (P-W12-1): one registry, and no prompt text changes without a version bump.
 *
 *   set -a; source .env; set +a
 *   bun test apps/ai-content-service/test/prompt-versions.test.ts
 *
 * test/fixtures/prompt-hashes.json holds, per registered model prompt, the version and a
 * sha256 of the rendered texts (system prompts, plus each user-prompt builder over a fixed
 * input, plus the retry follow-up). Pure: no database, no AWS, no model.
 *
 * If this test fails: you changed a prompt. Bump its version constant, then refresh the
 * snapshot with   UPDATE_PROMPT_HASHES=1 bun test apps/ai-content-service/test/prompt-versions.test.ts
 * (procedure in plan/rro/real-pipeline.md, "Prompt versions").
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLASSIFIER_FIXTURES } from '../eval/classifier-fixtures.js';
import { RRO_DOMAIN_CONFIG_V1 } from '../src/db/reference-data/rro-domain-config.v1.js';
import {
  EXTRACTION_SYSTEM_PROMPT,
  buildUserPrompt as buildExtractionUserPrompt,
} from '../src/services/biomarkers/extraction-prompt.js';
import { BedrockDraftGenerator } from '../src/services/care-plan-draft/bedrock-generator.js';
import {
  DRAFT_SYSTEM_PROMPT,
  buildDraftUserPrompt,
} from '../src/services/care-plan-draft/prompt.js';
import { RulesDraftGenerator } from '../src/services/care-plan-draft/rules-generator.js';
import {
  ARIA_EMERGENCY_INSTRUCTION,
  EMERGENCY_CUES,
  EMERGENCY_REPLY_EN,
  EMERGENCY_REPLY_HI,
  EMERGENCY_REPLY_SELF_HARM_EN,
} from '../src/services/onboarding-emergency.js';
import { BedrockNarrativeGenerator } from '../src/services/outcome-narrative/bedrock-generator.js';
import {
  NARRATIVE_SYSTEM_PROMPT,
  buildNarrativeUserPrompt,
} from '../src/services/outcome-narrative/prompt.js';
import { RulesNarrativeGenerator } from '../src/services/outcome-narrative/rules-generator.js';
import { PROMPT_REGISTRY, promptVersionOf } from '../src/services/prompt-versions.js';
import { BedrockSectionsWriter } from '../src/services/report-sections/bedrock-writer.js';
import {
  REPORT_SECTIONS_SYSTEM_PROMPT,
  buildSectionsUserPrompt,
} from '../src/services/report-sections/prompt.js';
import { RulesSectionsWriter } from '../src/services/report-sections/rules-writer.js';
import { BedrockDomainProvider } from '../src/services/rro/domain-engine/providers/bedrock-provider.js';
import {
  buildSystemPrompt as buildDomainSystemPrompt,
  buildUserPrompt as buildDomainUserPrompt,
} from '../src/services/rro/domain-engine/providers/domain-assessment-prompt.js';
import { buildRetryMessage } from '../src/services/rro/domain-engine/providers/domain-assessment-retry.js';
import { RULES_VERSION_V2 as RULES_VERSION } from '../src/services/rro/domain-engine/rules/rro-evidence-rules.v2.js';
import {
  CLASSIFIER_SYSTEM_PROMPT,
  SUMMARY_SYSTEM_PROMPT,
  buildClassifierPrompt,
  buildSummaryPrompt,
} from '../src/services/rro/prompts.js';
import { DOMAIN_FIXTURES } from './fixtures/domain-eval/index.js';

const SNAPSHOT = join(import.meta.dir, 'fixtures', 'prompt-hashes.json');
const PROFILE = '00000000-0000-4000-8000-000000000001';

const intake = CLASSIFIER_FIXTURES[0]?.intake;
const evidence = DOMAIN_FIXTURES[0]?.input;
if (!intake || !evidence) throw new Error('fixtures missing');

/** The texts each model prompt family sends, rendered over fixed inputs. */
function renderTexts(): Record<string, string[]> {
  return {
    'domain-assess': [
      buildDomainSystemPrompt(RRO_DOMAIN_CONFIG_V1),
      buildDomainUserPrompt(evidence as NonNullable<typeof evidence>, RRO_DOMAIN_CONFIG_V1),
      buildRetryMessage('fixed violation sentence'),
    ],
    'aria-emergency': [
      ARIA_EMERGENCY_INSTRUCTION,
      JSON.stringify(EMERGENCY_CUES),
      EMERGENCY_REPLY_EN,
      EMERGENCY_REPLY_SELF_HARM_EN,
      EMERGENCY_REPLY_HI,
    ],
    extract: [
      EXTRACTION_SYSTEM_PROMPT,
      buildExtractionUserPrompt([
        {
          pageNumber: 1,
          method: 'text_layer',
          text: 'HbA1c 5.4 %',
          tables: [{ rows: [['HbA1c', '5.4', '%']] }],
          ocrConfidence: null,
        },
      ]),
    ],
    sections: [REPORT_SECTIONS_SYSTEM_PROMPT, buildSectionsUserPrompt({ markers: [] })],
    'care-plan-draft': [
      DRAFT_SYSTEM_PROMPT,
      buildDraftUserPrompt({ rroStage: null, domains: [], sections: [], intake: null }),
    ],
    'outcome-narrative': [
      NARRATIVE_SYSTEM_PROMPT,
      buildNarrativeUserPrompt({
        stage: null,
        reviewRequired: false,
        adherence: { overallPct: null, days: 28, checkInCount: 0, expectedTotal: 0 },
        checkInStreakDays: 0,
        outcomePeriods: [],
        domains: [],
        transitionReview: { available: false },
        openFlagKeys: [],
        pendingReassessmentReasons: [],
        recentDecisions: [],
      }),
    ],
    'rro-classifier-summary': [
      CLASSIFIER_SYSTEM_PROMPT,
      SUMMARY_SYSTEM_PROMPT,
      buildClassifierPrompt({ profileId: PROFILE, intake, history: [], ageBand: '40-49' }),
      buildSummaryPrompt({ profileId: PROFILE, intake, currentState: 'intake', reports: [] }),
    ],
  };
}

const sha = (texts: string[]) => createHash('sha256').update(JSON.stringify(texts)).digest('hex');

interface Snapshot {
  [key: string]: { version: string; sha256: string };
}

function current(): Snapshot {
  const texts = renderTexts();
  const out: Snapshot = {};
  for (const p of PROMPT_REGISTRY.filter((r) => r.kind === 'model' || r.kind === 'agent')) {
    const t = texts[p.key];
    if (!t) throw new Error(`no rendered text for ${p.key}`);
    out[p.key] = { version: p.version, sha256: sha(t) };
  }
  return out;
}

if (process.env.UPDATE_PROMPT_HASHES === '1') {
  writeFileSync(SNAPSHOT, `${JSON.stringify(current(), null, 2)}\n`);
}

describe('prompt registry', () => {
  test('keys are unique and every version is a non-empty string', () => {
    const keys = PROMPT_REGISTRY.map((p) => p.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const p of PROMPT_REGISTRY) expect(p.version.length).toBeGreaterThan(0);
  });

  test('every model prompt has rendered texts, and nothing else is hashed', () => {
    const modelKeys = PROMPT_REGISTRY.filter((r) => r.kind === 'model' || r.kind === 'agent')
      .map((r) => r.key)
      .sort();
    expect(Object.keys(renderTexts()).sort()).toEqual(modelKeys);
  });

  test('providers and writers report exactly the registered versions', () => {
    expect(new BedrockDomainProvider().promptVersion).toBe(promptVersionOf('domain-assess'));
    expect(new BedrockSectionsWriter().promptVersion).toBe(promptVersionOf('sections'));
    expect(new RulesSectionsWriter().promptVersion).toBe(promptVersionOf('sections-rules'));
    expect(new BedrockDraftGenerator().promptVersion).toBe(promptVersionOf('care-plan-draft'));
    expect(new RulesDraftGenerator().promptVersion).toBe(promptVersionOf('care-plan-rules'));
    expect(new BedrockNarrativeGenerator().promptVersion).toBe(
      promptVersionOf('outcome-narrative'),
    );
    expect(new RulesNarrativeGenerator().promptVersion).toBe(
      promptVersionOf('outcome-narrative-rules'),
    );
    expect(RULES_VERSION).toBe(promptVersionOf('domain-rules'));
  });

  test('the version labels in use have the documented ids', () => {
    expect(promptVersionOf('domain-assess')).toMatch(/^domain-assess-\d+$/);
    expect(promptVersionOf('extract')).toMatch(/^extract-/);
    expect(promptVersionOf('sections')).toMatch(/^sections-/);
    expect(promptVersionOf('care-plan-draft')).toMatch(/^care-plan-draft-\d+$/);
    expect(promptVersionOf('outcome-narrative')).toBe('outcome-narrative-1');
    expect(promptVersionOf('aria-emergency')).toBe('aria-emergency-1');
  });

  test('an unknown key throws', () => {
    expect(() => promptVersionOf('nope')).toThrow();
  });
});

describe('prompt text cannot change without a version bump', () => {
  test('the committed snapshot exists and lists every registered model prompt', () => {
    expect(existsSync(SNAPSHOT)).toBe(true);
    const snap = JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as Snapshot;
    expect(Object.keys(snap).sort()).toEqual(Object.keys(current()).sort());
  });

  for (const [key, now] of Object.entries(current())) {
    test(`${key}: text matches the snapshot for version ${now.version}`, () => {
      const snap = JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as Snapshot;
      const was = snap[key];
      expect(was).toBeDefined();
      if (was?.sha256 !== now.sha256 && was?.version === now.version) {
        throw new Error(
          `${key}: the prompt text changed but the version is still "${now.version}". Bump the version constant, then refresh the snapshot (UPDATE_PROMPT_HASHES=1).`,
        );
      }
      if (was?.version !== now.version && was?.sha256 === now.sha256) {
        throw new Error(
          `${key}: version bumped to "${now.version}" with no text change. Refresh the snapshot only if the bump is intended.`,
        );
      }
      expect(now).toEqual(was as { version: string; sha256: string });
    });
  }

  test('the check itself detects an edited prompt (hash differs for changed text)', () => {
    const texts = renderTexts()['care-plan-draft'] as string[];
    expect(sha(texts)).toBe(sha([...texts]));
    expect(sha([`${texts[0]} `, ...texts.slice(1)])).not.toBe(sha(texts));
  });
});
