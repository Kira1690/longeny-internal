# Lab values and benchmarks

Written for a frontend engineer who did not build the backend. Everything here is live
on the gateway at `http://localhost:3000/api/v1`. Read
[19 — Reports API](./19-reports-api.md) first. Profiles are explained in
[16 — Family profiles](./16-family-profiles-api.md), and the `X-Active-Profile-Id` rule in
[18 — Intake and RRO AI](./18-intake-and-rro-ai.md).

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

## 4. Showing it

- Proposed values: label them **"Not yet confirmed"**.
- Show the tier with the Optimal band and the gap, not the tier alone.
- A `needs_review` marker: say the range is being reviewed; do not show a colour.
- Never show `proposed` values as results to a patient without that label.
