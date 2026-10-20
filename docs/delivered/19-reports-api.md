# Reports: upload, track, read

Written for a frontend engineer who did not build the backend. Everything here is
served through the gateway at `http://localhost:4001/api/v1`. The live contract,
with every field, is in Swagger on the gateway under the **reports** tag
(`/docs`, JSON at `/docs/json`).

A report is a file about one person: a lab report, prescription, scan, photo or
screenshot of a report. This API lets the app:

1. **Upload** a report for yourself or for a family member you manage.
2. **Track** it: every report records the person's care stage when it was
   uploaded, and how far reading it has got.
3. **Read** its text: the backend extracts the text page by page, using OCR only
   for pages that need it (scans, screenshots, phone photos).
4. **Look at, download, correct, remove** it, and see **who opened it**.

---

## 1. Rules that apply to every call

**A report belongs to a person (a profile), not to an account.** One account can
look after several people (see [16 — Family Profiles API](./16-family-profiles-api.md)).
Uploading names the profile in the path; every other call names the report, and
the backend works out whose it is.

**Who can do what**

| Caller | Read (details, text, download, timeline) | Upload, confirm, correct, retry, remove, access log |
|---|---|---|
| The account that owns the profile (its own, or a family member it manages) | Yes | Yes |
| A provider with an active booking for that profile | Yes | No — 404 |
| Anyone else | No — 404 | No — 404 |

**Not yours → 404, never 403.** A report that belongs to someone else answers
exactly like one that does not exist, so ids cannot be probed. Treat a 404 as
"not available to this user", not as a bug.

**403** only means the token lacks the permission: `documents:read` for reads,
`documents:write` for writes.

**Every read is recorded** — views, downloads, text reads, and refused attempts.

---

## 2. Uploading a report — three steps

```
1. POST /profiles/{profileId}/reports    → report id + upload link
2. PUT  <upload link>                    → the file goes straight to storage
3. POST /reports/{reportId}/complete     → backend checks the file, starts reading it
```

### Step 1 — declare the upload

```http
POST /api/v1/profiles/{profileId}/reports
Authorization: Bearer <token>
Content-Type: application/json

{
  "title": "HbA1c and lipid panel",
  "fileName": "panel-2026-09-01.pdf",
  "fileSize": 184320,
  "mimeType": "application/pdf",
  "documentType": "lab_report",
  "reportedAt": "2026-09-01"
}
```

| Field | Rules |
|---|---|
| `title` | Required, 1–300 characters |
| `fileName` | Required, 1–300 characters, no `/` or `\` |
| `fileSize` | Required, exact size in bytes, 1 byte to 50 MB |
| `mimeType` | `application/pdf`, `image/jpeg`, `image/png`, `image/tiff`, `application/dicom` |
| `documentType` | Required: `lab_report`, `prescription`, `imaging`, `insurance`, `certificate`, `other` |
| `reportedAt` | Optional. When the lab produced the report — a date (`2026-09-01`) or date-time. Not in the future. |

Unknown fields are refused with 400.

**Photos from phones:** iPhone photos are HEIC, which is not accepted. Convert to
JPEG in the app before declaring (most image pickers can do this). WebP is also
not accepted.

**201 Created**

```json
{
  "success": true,
  "data": {
    "report": {
      "id": "0e7c8f5d-3a2b-4c1d-9e8f-7a6b5c4d3e2f",
      "profile_id": "df864dbd-4eb5-4785-8299-28bb09a69246",
      "processing_status": "awaiting_upload",
      "rro_state_at_upload": "reverse",
      "…": "see the report object below"
    },
    "upload": {
      "url": "https://…amazonaws.com/reports/…?X-Amz-Signature=…",
      "method": "PUT",
      "headers": { "Content-Type": "application/pdf", "Content-Length": "184320" },
      "expires_in": 600
    }
  }
}
```

### Step 2 — send the file

```js
const res = await fetch(upload.url, {
  method: 'PUT',
  headers: { 'Content-Type': upload.headers['Content-Type'] },
  body: file, // exactly fileSize bytes
});
// res.status === 200 on success
```

The size and type are locked into the link. Sending a different type or a
different number of bytes is refused by storage with **403**. The link expires
after 10 minutes; declare again to get a new one.

### Step 3 — confirm

```http
POST /api/v1/reports/{reportId}/complete
```

No body. The backend checks the file is in storage with exactly the declared
size and type, then queues it to be read.

**200 OK** — the report, now `uploaded` (or `not_applicable` for DICOM):

```json
{
  "success": true,
  "data": {
    "id": "0e7c8f5d-3a2b-4c1d-9e8f-7a6b5c4d3e2f",
    "profile_id": "df864dbd-4eb5-4785-8299-28bb09a69246",
    "title": "HbA1c and lipid panel",
    "document_type": "lab_report",
    "file_name": "panel-2026-09-01.pdf",
    "file_size": 184320,
    "mime_type": "application/pdf",
    "reported_at": "2026-09-01T00:00:00.000Z",
    "rro_state_at_upload": "reverse",
    "processing_status": "uploaded",
    "read_method": null,
    "processing_error": null,
    "processing_note": null,
    "page_count": null,
    "processed_at": null,
    "created_at": "2026-09-18T10:01:40.000Z",
    "updated_at": "2026-09-18T10:01:52.000Z"
  },
  "meta": { "timestamp": "2026-09-18T10:01:52.000Z" }
}
```

**409** — the report stays `awaiting_upload`:

```json
{
  "success": false,
  "error": { "code": "UPLOAD_MISSING", "message": "No file has been uploaded for this report" },
  "meta": { "timestamp": "2026-09-18T10:01:45.000Z", "requestId": "…" }
}
```

- **409 `UPLOAD_MISSING`** — the file is not in storage. Upload it, then confirm again.
- **409 `UPLOAD_MISMATCH`** — the file differs from what was declared.
- **409 `REPORT_STATE`** — already confirmed.

A report never confirmed stays `awaiting_upload` and is hidden from the timeline
after 24 hours.

---

## 3. The report object

```json
{
  "id": "0e7c8f5d-…",
  "profile_id": "df864dbd-…",
  "title": "HbA1c and lipid panel",
  "document_type": "lab_report",
  "file_name": "panel-2026-09-01.pdf",
  "file_size": 184320,
  "mime_type": "application/pdf",
  "reported_at": "2026-09-01T00:00:00.000Z",
  "rro_state_at_upload": "reverse",
  "processing_status": "read",
  "read_method": "mixed",
  "processing_error": null,
  "processing_note": null,
  "page_count": 3,
  "processed_at": "2026-09-18T10:02:11.000Z",
  "created_at": "2026-09-18T10:01:40.000Z",
  "updated_at": "2026-09-18T10:02:11.000Z"
}
```

| Field | Meaning |
|---|---|
| `rro_state_at_upload` | The person's care stage (`intake`, `reverse`, `restore`, `optimise`) when the report was uploaded. It never changes afterwards, so a timeline shows which stage each report belongs to. `null` if no stage was recorded. |
| `processing_status` | How far reading has got — see below |
| `read_method` | `text_layer`: the PDF had its own text. `ocr`: read from an image. `mixed`: both. `null` until read. |
| `processing_error` | Why reading failed, in words you can show the user |
| `processing_note` | Something to know about a successful read, e.g. "1 of 3 pages had no readable text" |

### `processing_status`

```
awaiting_upload → uploaded → reading → read
                                     ↘ failed
DICOM: awaiting_upload → not_applicable (stored, never read)
```

| Status | Show the user |
|---|---|
| `awaiting_upload` | "Uploading…" (or "Upload not finished") |
| `uploaded`, `reading` | "Reading your report…" |
| `read` | The report, with its text available |
| `failed` | The `processing_error`, and a "Try again" or "Upload a clearer copy" action |
| `not_applicable` | The file only — scans like X-rays are stored, not read |

After confirming, poll `GET /reports/{id}` every 2–3 seconds until the status is
`read` or `failed`. A text PDF is usually read within seconds; photos take a
little longer.

---

## 4. Reading the text

```http
GET /api/v1/reports/{reportId}/text
GET /api/v1/reports/{reportId}/text?page=2
```

```json
{
  "success": true,
  "data": {
    "report_id": "0e7c8f5d-…",
    "processing_status": "read",
    "read_method": "mixed",
    "processing_error": null,
    "processing_note": null,
    "page_count": 3,
    "pages": [
      { "page_number": 1, "method": "text_layer", "text": "City Labs …", "tables": [], "ocr_confidence": null },
      {
        "page_number": 2,
        "method": "ocr",
        "text": "HbA1c 6.2 %\n…",
        "tables": [ { "rows": [["Test", "Result", "Unit"], ["HbA1c", "6.2", "%"]] } ],
        "ocr_confidence": 97.4
      }
    ]
  },
  "meta": { "machine_read": true, "note": "Text read by machine. Not verified values." }
}
```

- Until the report is `read`, this answers **200 with `pages: []`** and the
  current status, so it is safe to poll.
- `ocr_confidence` (0–100) is set only for pages read from an image.
- A page with no readable text is left out. `processing_note` says how many.

> **This is machine-read text, not verified values.** OCR can misread a digit.
> Never present numbers from here as a confirmed lab result.

---

## 5. Other calls

### Details

```http
GET /api/v1/reports/{reportId}
Authorization: Bearer <token>
```

**200 OK**

```json
{
  "success": true,
  "data": {
    "id": "0e7c8f5d-3a2b-4c1d-9e8f-7a6b5c4d3e2f",
    "profile_id": "df864dbd-4eb5-4785-8299-28bb09a69246",
    "title": "HbA1c and lipid panel",
    "document_type": "lab_report",
    "file_name": "panel-2026-09-01.pdf",
    "file_size": 184320,
    "mime_type": "application/pdf",
    "reported_at": "2026-09-01T00:00:00.000Z",
    "rro_state_at_upload": "reverse",
    "processing_status": "read",
    "read_method": "mixed",
    "processing_error": null,
    "processing_note": null,
    "page_count": 3,
    "processed_at": "2026-09-18T10:02:11.000Z",
    "created_at": "2026-09-18T10:01:40.000Z",
    "updated_at": "2026-09-18T10:02:11.000Z"
  },
  "meta": { "timestamp": "2026-09-18T10:01:52.000Z" }
}
```

**404** — not found, removed, or not this user's (all three look the same):

```json
{
  "success": false,
  "error": { "code": "NOT_FOUND", "message": "Report not found", "details": { "resource": "Report" } },
  "meta": { "timestamp": "2026-09-18T10:05:00.000Z", "requestId": "…" }
}
```

### Correct the title, date or type — owner only

```http
PATCH /api/v1/reports/{reportId}
Content-Type: application/json

{ "title": "Lipid panel", "reportedAt": "2026-08-28", "documentType": "lab_report" }
```

At least one field. `reportedAt: null` clears the date. The person a report
belongs to and the care stage recorded at upload **cannot** be changed; sending
them is a 400.

**200 OK** — the updated report (same shape as Details), e.g.
`"title": "Lipid panel"`, `"reported_at": "2026-08-28T00:00:00.000Z"`.

**400** — unknown field:

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": { "fields": [{ "field": "(root)", "message": "Unrecognized key(s) in object: 'profileId'" }] }
  },
  "meta": { "timestamp": "2026-09-18T10:06:00.000Z", "requestId": "…" }
}
```

### Download — a 5-minute link

```http
GET /api/v1/reports/{reportId}/download
```

```json
{ "success": true, "data": { "url": "https://…", "expires_in": 300, "file_name": "panel.pdf", "mime_type": "application/pdf" } }
```

Open `url` straight away; it downloads the file under its original name. 409
while nothing has been uploaded.

### Retry a failed read — owner only

```http
POST /api/v1/reports/{reportId}/ocr/retry
```

**202 Accepted** — the report, back to `uploaded`:

```json
{
  "success": true,
  "data": { "id": "0e7c8f5d-…", "processing_status": "uploaded", "read_method": null, "processing_error": null, "page_count": null, "…": "rest of the report object" },
  "meta": { "timestamp": "2026-09-18T10:07:00.000Z" }
}
```

Only from `failed` (409 otherwise). At most **3 retries
per report per hour** (429). For a blurred photo, retrying the same file gives
the same answer: ask the user for a clearer photo instead.

### Remove — owner only

```http
DELETE /api/v1/reports/{reportId}
```

**204 No Content** — empty body. The report disappears from every screen at once. The file is kept for
the audit record.

### Who opened it — owner only

```http
GET /api/v1/reports/{reportId}/access-log?page=1&limit=20
```

```json
{
  "success": true,
  "data": [
    { "occurred_at": "2026-09-18T11:00:00.000Z", "action": "reports.download", "actor_type": "provider", "is_you": false },
    { "occurred_at": "2026-09-18T10:05:00.000Z", "action": "reports.view", "actor_type": "owner", "is_you": true }
  ],
  "meta": { "page": 1, "limit": 20, "total": 2 }
}
```

`action` is `reports.view`, `reports.download` or `reports.text`. Works on a
removed report too.

---

## 6. A person's timeline

```http
GET /api/v1/profiles/{profileId}/reports
GET /api/v1/profiles/{profileId}/reports?documentType=lab_report&status=read&from=2026-01-01&to=2026-09-30&page=1&limit=20
```

Newest test first — ordered by `reported_at` (or upload date when unknown), not by
upload time. Each item is a report object.

| Filter | Values |
|---|---|
| `documentType` | One document type |
| `status` | One `processing_status` |
| `from`, `to` | Dates, inclusive, on the test date |
| `page`, `limit` | `limit` up to 100, default 20 |

**200 OK**

```json
{
  "success": true,
  "data": [
    {
      "id": "7a1c…",
      "profile_id": "df864dbd-…",
      "title": "Lipid panel",
      "document_type": "lab_report",
      "file_name": "lipids.jpg",
      "file_size": 57338,
      "mime_type": "image/jpeg",
      "reported_at": "2026-08-22T00:00:00.000Z",
      "rro_state_at_upload": "restore",
      "processing_status": "read",
      "read_method": "ocr",
      "processing_error": null,
      "processing_note": null,
      "page_count": 1,
      "processed_at": "2026-09-18T10:12:40.000Z",
      "created_at": "2026-09-18T10:12:31.000Z",
      "updated_at": "2026-09-18T10:12:40.000Z"
    },
    {
      "id": "0e7c…",
      "title": "HbA1c and lipid panel",
      "reported_at": "2026-06-01T00:00:00.000Z",
      "rro_state_at_upload": "reverse",
      "processing_status": "failed",
      "processing_error": "could not read — please retake or upload a clearer copy",
      "…": "rest of the report object"
    }
  ],
  "meta": { "page": 1, "limit": 20, "total": 2, "totalPages": 1, "timestamp": "2026-09-18T10:13:00.000Z" }
}
```

`meta` carries `page`, `limit`, `total`, `totalPages`. A bad filter (for example
`status=bogus`, or `from` after `to`) is a 400 `VALIDATION_ERROR`.

---

## 7. Errors

Standard format, see [09 — Error Handling](./09-error-handling.md). Every error
looks like this — read `error.code`, not the message:

```json
{
  "success": false,
  "error": { "code": "RATE_LIMITED", "message": "Too many requests", "details": { "retryAfterSeconds": 24 } },
  "meta": { "timestamp": "2026-09-18T10:08:00.000Z", "requestId": "…" }
}
```

| Status | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Bad body, filter, id or file type; unknown field |
| 401 | `UNAUTHORIZED` | Missing or invalid token |
| 403 | `FORBIDDEN` | Token lacks `documents:read` / `documents:write` |
| 404 | `NOT_FOUND` | No such report or profile, removed, or not this user's |
| 409 | `UPLOAD_MISSING` | Confirming before the file was uploaded |
| 409 | `UPLOAD_MISMATCH` | The uploaded file differs from the declaration |
| 409 | `REPORT_STATE` | Wrong step: confirming twice, retrying a report that did not fail, downloading before upload |
| 429 | `RATE_LIMITED` | Too many requests (declare 10/min, confirm 20/min, download 30/min, retry 3 per report per hour) |
| 503 | `SERVICE_UNAVAILABLE` | Ownership, storage or the audit record could not be reached; retry |

---

## 8. Full example — upload a report and wait for it to be read

```js
const API = 'http://localhost:4001/api/v1';

async function api(path, token, options = {}) {
  const res = await fetch(`${API}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...options.headers },
  });
  const body = res.status === 204 ? null : await res.json();
  if (!res.ok) throw Object.assign(new Error(body.error.message), { code: body.error.code, status: res.status });
  return body;
}

/** Upload `file` (a File from an <input> or picker) for one person, then wait until it is read. */
export async function uploadReport(token, profileId, file, { title, documentType = 'lab_report', reportedAt } = {}) {
  // 1. Declare — the backend checks size and type before any upload.
  const { data } = await api(`/profiles/${profileId}/reports`, token, {
    method: 'POST',
    body: JSON.stringify({
      title: title ?? file.name,
      fileName: file.name,
      fileSize: file.size,
      mimeType: file.type, // convert HEIC to JPEG before this point
      documentType,
      ...(reportedAt && { reportedAt }),
    }),
  });

  // 2. Send the file straight to storage, with exactly the declared type.
  const put = await fetch(data.upload.url, {
    method: 'PUT',
    headers: { 'Content-Type': data.upload.headers['Content-Type'] },
    body: file,
  });
  if (!put.ok) throw new Error(`Upload failed (${put.status})`);

  // 3. Confirm — the backend checks the file and starts reading it.
  await api(`/reports/${data.report.id}/complete`, token, { method: 'POST' });

  // 4. Poll until read or failed.
  for (;;) {
    await new Promise((r) => setTimeout(r, 2500));
    const { data: report } = await api(`/reports/${data.report.id}`, token);
    if (['read', 'failed', 'not_applicable'].includes(report.processing_status)) return report;
  }
}

// Then:
// const report = await uploadReport(token, fatherProfileId, file, { reportedAt: '2026-09-01' });
// if (report.processing_status === 'failed') showRetake(report.processing_error);
// else { const { data } = await api(`/reports/${report.id}/text`, token); render(data.pages); }
```

---

## 9. Environment variables (backend)

Nothing new is needed in the frontend.

| Variable | Meaning |
|---|---|
| `S3_DOCUMENTS_BUCKET` | Bucket reports are stored in. Required when deployed. |
| `AWS_REGION` | Region of that bucket |
| `REPORT_OCR_PROVIDER` | `textract` (AWS OCR), `disabled`, or `fake` for local tests only. Deployed services refuse to start with `fake`. |
| `TEXTRACT_REGION` | Region OCR runs in; defaults to `ap-south-1` so report data stays in India |
| `REPORT_OCR_MAX_PAGES` | Most scanned pages read per report (default 30) |
| `REPORT_READER_ENABLED`, `REPORT_READER_POLL_MS` | The background reader; on by default, checks every 5 s |
