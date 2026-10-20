# Lab values and benchmarks

Written for a frontend engineer who did not build the backend. Everything here is live
on the gateway at `http://localhost:3000/api/v1`. Read
[10 — Intake, reports and RRO AI](./10-intake-reports-and-rro-ai.md) first: reports,
profiles and the `X-Active-Profile-Id` rule are explained there.

---

## 1. What this is

A report is a file. This is what is **in** it: each lab value, where it sits against the
client's reference tiers, and who has confirmed it.

```
report (read)  ──►  extract  ──►  proposed readings  ──►  clinician confirms / corrects / rejects
                                         │
                                         └──►  benchmark: tier + distance to Optimal
```

**Rule one: nothing is a fact until a clinician confirms it.** Values read from a report
are `proposed`, carry `provisional: true`, and must be shown that way.

**Rule two: a benchmark never changes a person's care stage.** It informs a clinician; it
does not decide anything.

## 2. The five tiers

`low` · `sub_optimal` · `optimal` · `above_optimal` · `high` — the client's own bands. They
are ordered by **value**, not by goodness: for HbA1c the Optimal band is above Sub-Optimal;
for cholesterol it is below Above Optimal. Always show `optimal_band` and
`distance_to_optimal` rather than inferring from the tier name.

`tier: null` means **no tier could be given**, and `reason` says why. Never display a
guessed tier.

| `reason` | Meaning |
|---|---|
| `unmapped_marker` | The test name is not recognised yet |
| `no_reference` | Recognised, but no reference row applies |
| `needs_demographics` | Only sex- or age-specific ranges exist; pass `sex` and `age` |
| `needs_review` | The client's own ranges for this marker overlap or have a gap; a clinician must settle them |
| `unit_mismatch` | The unit cannot be safely converted |
| `qualitative` | An Absent/Present result, not a number |

`source` says what decided: `lab_printed` (the range the lab printed on the report, used
when the value is below or above it) or `client_sheet` (the client's finer tiers).

## 3. Endpoints

All need a bearer token with `documents:read` (reads) or `documents:write` (actions).
Not yours = **404**, never 403.

| Method & path | Who | Purpose |
|---|---|---|
| `POST /reports/{reportId}/extract` | owning account | Read values out of a `read` report. 202. |
| `GET /reports/{reportId}/readings` | owner, booked provider | Readings of one report |
| `GET /profiles/{profileId}/benchmarks?panel=&sex=&age=` | owner, booked provider | **Table API** — latest value per marker, grouped by panel |
| `GET /profiles/{profileId}/readings?marker=&status=&page=&limit=` | owner, booked provider | History |
| `PATCH /readings/{readingId}` | booked provider | Correct value, unit or marker (writes a new reading) |
| `POST /readings/{readingId}/confirm` | booked provider | Confirm |
| `POST /readings/{readingId}/reject` | booked provider | Reject |
| `POST /reports/{reportId}/sections/generate` | owner, booked provider | Write the report narrative (see *Report narrative*). 200. |
| `GET /reports/{reportId}/sections?type=` | owner, booked provider | The narrative, one row per section |
| `GET /biomarkers/panels` | any signed-in | Panels in the client's sheet |
| `GET /biomarkers/reference?panel=` | any signed-in | The client's tiers |

The owning account cannot confirm, reject or correct its own readings: that is a clinical
decision, so they get **403** (their own record, nothing hidden). A stranger gets 404.

### Extract

`POST /reports/{id}/extract` → `202`

```json
{ "success": true, "data": {
  "documentId": "…", "readingsProposed": 14,
  "byMethod": { "parser": 12, "model": 2 },
  "pagesParsed": 2, "pagesFallback": 1,
  "unmapped": ["Special Test X"], "unreadable": []
}}
```

A rule-based parser reads each page. A page it cannot read goes to the model, only that
page. Every reading says which (`extraction_method`). Safe to call again: nothing is
duplicated. Errors: `409 REPORT_STATE` (not read yet), `429`, `502 AI_INVALID_RESPONSE`
and `503` (model unreachable) — nothing is saved in either of the last two.

### A reading

```json
{
  "id": "…", "profile_id": "…", "report_id": "…",
  "page_number": 1,
  "source_snippet": "HbA1c (Glycosylated Haemoglobin)  5.8 %  4.0 - 5.6",
  "printed_name": "HbA1c (Glycosylated Haemoglobin)",
  "marker_code": "hba1c", "marker_name": "HbA1c", "panel": "Diabetes",
  "raw_value": "5.8", "comparator": "=", "value": 5.8, "unit": "%",
  "normalised_value": 5.8, "normalised_unit": "%",
  "lab_range": { "low": 4.0, "high": 5.6, "text": "4.0 - 5.6" },
  "status": "proposed", "provisional": true,
  "extraction_method": "parser", "confidence": 0.97,
  "uncertain": false, "uncertain_reason": null,
  "benchmark": {
    "tier": "high", "reason": null, "source": "lab_printed",
    "compared_value": 5.8, "compared_unit": "%",
    "distance_to_optimal": { "direction": "above", "amount": 0.4, "unit": "%" },
    "optimal_band": { "min": 5.2, "max": 5.4, "unit": "%" },
    "lab_range": { "low": 4.0, "high": 5.6, "text": "4.0 - 5.6" }
  }
}
```

`value` and `unit` are exactly as printed. `source_snippet` is the report line it came
from: show it next to the value so a clinician can check.

### Benchmarks (the table API)

`GET /profiles/{id}/benchmarks` → `{ profile_id, subject, panels: [{ panel, markers: [reading] }], unmapped: [reading] }`.
A rejected reading never appears. `sex` and `age` are optional: this service does not
hold them, so a sex- or age-specific range is only applied when you pass them.

### Correct, confirm, reject

- `PATCH` body: `{ "value"?: number, "unit"?: string, "markerCode"?: string, "note"?: string }`
  — at least one of value/unit/markerCode. Unknown keys are refused. The original reading is
  kept; a new one replaces it, already `confirmed`.
- `confirm` only from `proposed`, and only if the marker is recognised.
- Errors: `409 READING_STATE` (already decided), `409 UNMAPPED_MARKER`, `409 UNKNOWN_MARKER`.

### Report narrative (sections)

The written part of a report — summary, flags, marker cards, suggestions, next steps — is
stored as one row per section, so you lay it out in any order. Two endpoints, both on a
report:

| Method | Path | Notes |
|---|---|---|
| `POST` | `/reports/{id}/sections/generate` | Writes the narrative; replaces any earlier one. `200`. At most 10 per minute per account. |
| `GET` | `/reports/{id}/sections?type=` | Stored sections, ordered by `sort_order`. `type` is optional. |

**Auth.** Bearer token with `documents:read` (`403` without it). Allowed for the account that
owns the profile, or a provider with an active booking for it. Anyone else gets `404`, the same
answer as for a report that does not exist. Both calls are written to the access log.

**Generate** needs the report to be `read` and to have at least one non-rejected reading. It is
written from confirmed and proposed values and their tiers; text built on a value a clinician
has not confirmed says so. Running it again replaces the report's sections in one step.

**A section**

```json
{
  "id": "6f1c2a40-0000-4000-8000-000000000101",
  "report_id": "6f1c2a40-0000-4000-8000-0000000000bb",
  "profile_id": "6f1c2a40-0000-4000-8000-0000000000aa",
  "section_type": "flag",
  "sort_order": 1,
  "marker_code": "hba1c",
  "title": "HbA1c is high",
  "body": "HbA1c is 6.2 %, which is high. The optimal band is 5.2 to 5.4 %. ...",
  "severity": "attention",
  "model": "deterministic",
  "prompt_version": "sections-rules-1",
  "created_at": "2026-10-07T10:00:00.000Z"
}
```

- `section_type`: `summary`, `red_flag`, `flag`, `marker_card`, `suggestion`, `next_step`.
- `sort_order`: position in the whole report, from 0. Sort by it. Types come in the order listed
  (summary first, next steps last); filtering by `type` keeps that order.
- `marker_code`: set for a section about one marker, `null` for report-wide ones.
- `severity`: `info`, `attention`, `critical`, or `null`. Always set on `flag` and `red_flag`.
- `model`: the model id, or `deterministic` when no model wrote it. `prompt_version` pairs with it.
- `GET` returns `{ success, data: [section], meta }` and nothing about layout. An empty array
  means no narrative has been written yet: call generate.

**Errors**: `400` malformed id or unknown `type`; `401`; `403` no `documents:read`; `404` not
your report; `409 REPORT_STATE` (report not read yet); `409 NO_READINGS` (nothing to write
from — extract first); `429` too many generates; `502 AI_INVALID_RESPONSE` (the writer's reply
was unusable, nothing saved); `503` a dependency is down.

Sections describe where values sit and what to raise with a clinician. They are not a
diagnosis and must not be presented as one.

## 4. Showing it

- Proposed values: label them **"Not yet confirmed"**.
- Show the tier with the Optimal band and the gap, not the tier alone.
- A `needs_review` marker: say the range is being reviewed; do not show a colour.
- Never show `proposed` values as results to a patient without that label.
