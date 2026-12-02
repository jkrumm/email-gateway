# Agent API

For reading mail, agents use the mail core on the mini: every account, full-text search, threads, topics and
attachments, through the `mail` CLI or its REST API (`apps/mail-core/README.md`, `apps/mail-core/openapi.json`).
This page is the VPS app's `/api`, which stays until row mail-retire-vps.

The contract Hermes (and any other agent) uses to read and act on the owner's
mail: a bearer JSON REST API at `/api/*`, served from the service layer in
`src/services/agent-api.ts`.

The API is **bearer-only** — `Authorization: Bearer $API_KEY` (min 16 chars,
`API_KEY` in the environment; the topic reads also take `ARGO_READ_KEY`, see
Topics). `/api` 404s only when neither `API_KEY`, `ARGO_READ_KEY` nor an admin
session secret is configured; with `API_KEY` unset but `ADMIN_PASSWORD` set,
bearer calls to `/api` get `401` and the `/app` session cookie still works. A
wrong or missing token is `401`. The `/app` session cookie never opens `/api`
to an agent.

The API sits behind the `MAIL_HOST` gate (a mismatching `Host` 404s it) and is
reached at `https://mail.<domain>`. All examples below use that host.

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

### Accounts and health

```bash
# Every configured account (id, provider, address) — no connection made.
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/accounts"

# Message/queue/account stats (default window: last 30 days).
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/stats?since=2026-09-01T00:00:00.000Z"
```

### Reading mail

```bash
# Message list — newest first, keyset-paginated.
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/messages?needs_me=1&limit=25"

# Same list, filtered by account / direction / category / date window.
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/messages?account=gmail:me@gmail.com&direction=inbound&since=2026-09-01T00:00:00.000Z"

# One message: envelope + locations + classification. Add include=body for the
# cached html/text (never triggers a live provider read). 404 if unknown.
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/messages/<key>?include=body"

# Every message sharing the key's threadKey, newest first.
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/threads/<key>"

# Cached LLM thread summary (2-4 sentences). 404 if unknown,
# 503 if the LLM is unconfigured.
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/threads/<key>/summary"

# Full-text search over envelopes (subject, addresses, classification
# summaries — never bodies).
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/search?q=invoice&limit=25"

# Messages the classifier flagged as needing action, newest first.
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/needs-action?limit=25"
```

### Topics

A topic is one matter across subjects and senders, ranked 0–4 (0 is noise and
hidden by default). These two reads also accept Argo's read-only key
(`ARGO_READ_KEY`), which opens nothing else. Contract: README §Topics.

```bash
# Open topics first, then by importance and recency.
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/topics?needs_me=1&state=open&limit=25"

# One topic with its messages, oldest first, each with its summary.
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/topics/<id>"

# Corrections (API_KEY or the /app session only).
curl -X POST -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"topicIds":["<other-id>"]}' "https://mail.<domain>/api/topics/<id>/merge"
curl -X POST -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"messageKeys":["<key>"],"title":"Card"}' "https://mail.<domain>/api/topics/<id>/split"

# The OpenAPI document of /api.
curl -H "Authorization: Bearer $API_KEY" "https://mail.<domain>/api/openapi/json"
```

### Acting on mail

```bash
# Draft a reply as the owner would write it (plain text; this never sends).
# 404 if unknown, 503 if the LLM is unconfigured, 502 with
# {"error":"message_unavailable"} when the body isn't cached and no provider
# resolves for the message, or 502 with {"error":"read_failed"} when the live
# provider read fails.
curl -X POST -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"key":"<key>","instructions":"be brief"}' \
  "https://mail.<domain>/api/drafts"

# Enqueue a registered template send. templateProps is required (there is no
# preview-props fallback). Returns { enqueued, sendLogId, jobId }; poll
# GET /api/jobs/:id for it. 404 if templateId is unknown.
curl -X POST -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"templateId":"fpp-sender","to":"jane@example.com","templateProps":{"name":"Jane"}}' \
  "https://mail.<domain>/api/sends"

# Add/remove/set IMAP flags for a message in a given mailbox.
# 501 if the provider's capabilities report flag: false.
curl -X POST -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"mailbox":"INBOX","add":["\\Seen"]}' \
  "https://mail.<domain>/api/messages/<key>/flags"

# Move a message between mailboxes. 501 if the provider reports move: false.
curl -X POST -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"mailbox":"INBOX","toMailbox":"Archive"}' \
  "https://mail.<domain>/api/messages/<key>/move"

# Trigger a sync tick (async — returns immediately).
curl -X POST -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/sync"

# One job's status/attempts/error, by the id an enqueuing call returned.
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/jobs/<jobId>"
```

### Submissions, templates and the send log

```bash
# Contact-form submissions (verdict/source/delivered filters).
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/submissions?verdict=spam&limit=25"

# Every registered template (id, name, preview props, last test-send).
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/templates"

# A template rendered with its registry preview props, as raw text/html.
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/templates/<id>/preview?width=375"

# Send a template to the owner's own address (RECEIVER_EMAIL).
curl -X POST -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/templates/<id>/test-send"

# Send history, newest first (optional templateId filter).
curl -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/send-log?templateId=<id>&limit=25"

# Dashboard-facing (Wave 18), same bearer: per-day send stats and bounce rates,
# one send with its SES event timeline and stored (redacted) body, the SES
# account snapshot, and the SES suppression list (DELETE removes an address).
curl -H "Authorization: Bearer $API_KEY" "https://mail.<domain>/api/sends/stats?days=30"
curl -H "Authorization: Bearer $API_KEY" "https://mail.<domain>/api/sends/<sendLogId>"
curl -H "Authorization: Bearer $API_KEY" "https://mail.<domain>/api/ses/account"
curl -H "Authorization: Bearer $API_KEY" "https://mail.<domain>/api/ses/suppressions?reason=BOUNCE"
curl -X DELETE -H "Authorization: Bearer $API_KEY" \
  "https://mail.<domain>/api/ses/suppressions/<email>"
```

## Hermes repoint

Hermes reads Gmail today through argo's `/gmail/*` proxy
(`hermes-agent/skills/argo-api/SKILL.md` + `references/schedule.md`). Per
Decision D3, that repoints here once this API is live in production. Prepared
as a draft PR, not merged — an owner gate tied to the Wave 9 topology cutover
landing (this API isn't reachable outside dev yet):
[jkrumm/hermes-agent#3](https://github.com/jkrumm/hermes-agent/pull/3).
