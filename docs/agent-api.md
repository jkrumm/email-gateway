# Agent API

For mail reads and writes (every account, full-text search, threads, topics, attachments, drafts, flags), use the mail core: the `mail` CLI or its REST API (the argo repo's `apps/mail-core`: `README.md`, `openapi.json`). This page is the VPS app's `/api`: the send views.

The contract agents use to send mail and read send state: a bearer JSON REST API at `/api/*`, served by `src/api/plugin.ts`.

The API is **bearer-only** — `Authorization: Bearer $API_KEY` (min 16 chars, `API_KEY` in the environment). `/api` 404s only when neither `API_KEY` nor an admin session secret (`ADMIN_PASSWORD`) is configured; with `API_KEY` unset but `ADMIN_PASSWORD` set, bearer calls to `/api` get `401` and the `/app` session cookie still works. A wrong or missing token is `401`. The `/app` session cookie never opens `/api` to an agent.

The API sits behind the `MAIL_HOST` gate (a mismatching `Host` 404s it) and is reached at `https://mail.<domain>`. All examples below use that host.

Not part of this surface: `GET /sy-serendipity/requests` is a separate read-only
feed for the SY Serendipity admin panel. It takes its own key,
`Authorization: Bearer $SY_SERENDIPITY_READ_KEY` (min 32 chars; unset 404s the
route), rejects `API_KEY` and `SECRET_KEY`, and is not behind `MAIL_HOST`:

```bash
curl -H "Authorization: Bearer $SY_SERENDIPITY_READ_KEY" \
  "https://email-gateway.<domain>/sy-serendipity/requests?since=2026-10-01T00:00:00Z&limit=50"
# -> { "requests": [{ id, receivedAt, verdict, delivered, firstName, lastName, email,
#      phone, numberOfPeople, destination, duration, arrivalDate, departureDate,
#      message }], "total": 12 }   (newest first, all verdicts; total = window before limit)
```

## REST `/api/*`

Responses are JSON. List endpoints are keyset-paginated (`limit`, `cursor`,
`nextCursor`); a malformed `cursor` is a `400 { "error": "invalid_cursor" }`.

### Stats and jobs

```bash
# Jev-vs-LLM comparison and job counts (default window: last 30 days).
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/stats?since=2026-09-01T00:00:00.000Z"

# One job's status, attempts and error, by the id an enqueuing call returned.
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/jobs/<jobId>"
```

### Sending

```bash
# Enqueue a registered template send. templateProps is required (there is no
# preview-props fallback). Returns { enqueued, sendLogId, jobId }; poll
# GET /api/jobs/:id for it. 404 if templateId is unknown.
curl -X POST -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"templateId":"fpp-sender","to":"jane@example.com","templateProps":{"name":"Jane"}}' \
  "https://mail.<domain>/api/sends"

# Send a template to the owner's own address (RECEIVER_EMAIL).
curl -X POST -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/templates/<id>/test-send"

# Per-day send stats and bounce rates; one send with its SES event timeline
# and stored (redacted) body.
curl -H "Authorization: Bearer $API_KEY" "https://mail.<domain>/api/sends/stats?days=30"
curl -H "Authorization: Bearer $API_KEY" "https://mail.<domain>/api/sends/<sendLogId>"
```

### Templates, the send log and submissions

```bash
# Every registered template (id, name, preview props, last test-send).
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/templates"

# A template rendered with its registry preview props, as raw text/html.
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/templates/<id>/preview?width=375"

# Send history, newest first (optional templateId filter).
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/send-log?templateId=<id>&limit=25"

# Contact-form submissions (verdict/source/delivered filters).
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/submissions?verdict=spam&limit=25"
```

### SES

```bash
# The stored SES account snapshot, and the suppression list (DELETE removes an address).
curl -H "Authorization: Bearer $API_KEY" "https://mail.<domain>/api/ses/account"
curl -H "Authorization: Bearer $API_KEY" "https://mail.<domain>/api/ses/suppressions?reason=BOUNCE"
curl -X DELETE -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/ses/suppressions/<email>"
```

### OpenAPI

```bash
# The OpenAPI document of /api.
curl -H "Authorization: Bearer $API_KEY" "https://mail.<domain>/api/openapi/json"
```
