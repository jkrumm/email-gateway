# email-gateway

The send door for the apps' mail: a public HTTP door that takes contact-form, analytics and template submissions, runs the spam gate and queues each mail, with Amazon SES sending it. Direction: [docs/vision.md](docs/vision.md).

One process lives here, the VPS send door, and the mail is not on it. This file documents the VPS app (`src/`): the send routes, SES, the spam gate, the job queue, and the send console at `/app` and `/api`. The **mail core** (on the mini; the argo repo's `apps/mail-core`) is the mail's home: every account mirrored into Postgres, with classification, full-text search, a read API, the cleanup API and the `mail` CLI.

## Local Development

To install dependencies (uses the committed `bun.lock`; the `client/` SPA is a
Bun workspace of this package, so one install covers both):

```bash
bun install --frozen-lockfile
```

Secrets are resolved from 1Password via `secrets-run` (the `.env.tpl` at the
repo root — a plain KEY=op://ref list, same vault the VPS deploy reads since
this is a solo project with no separate dev secret set).

To run:

```bash
bun run start
# or
make dev
```

Other scripts:

```bash
bun run dev              # watch mode
bun run email             # preview email templates (src/emails)
bun run typecheck         # bun check for the server and the client workspace
bun test                  # run tests
bun run build             # build the client SPA into client/dist
bun run client:dev        # Vite dev server for the client (proxies /api to bun run dev)
bun run format             # bun fmt
bun run format:check       # bun fmt --check
```

`make check` runs format:check + typecheck + test in one shot; `make help`
lists every target.

This project was created using `bun init` in bun v1.0.7. [Bun](https://bun.sh) is a fast all-in-one JavaScript runtime.

## Endpoints

- `POST /fpp` — bearer `SECRET_KEY` (missing or wrong → `401`, a problem document with `WWW-Authenticate: Bearer`, the same on `/fpp-daily-analytics`, `/sy-serendipity`, `/shutterflow` and `/sy-serendipity/requests`; `SECRET_KEY` is ≥32 chars). Body: `{ name, email, subject, message }` → `202 { "message" }`. Queues one `send` job: the mail to `RECEIVER_EMAIL`. Nothing goes to the sender and no model reads the form (§Spam filter).
- `POST /fpp-daily-analytics` — bearer `SECRET_KEY`. Body: `{ votes, estimations, rooms, unique_users, page_views }`. Queues a daily analytics summary to `RECEIVER_EMAIL` → `202 { "message" }`.
- `POST /sy-serendipity` — bearer `SECRET_KEY`. Body: `{ firstName, lastName, email, numberOfPeople, destination, duration, arrivalDate, departureDate, phone, message }` (all fields except `email` are nullable). → `202 { "message": "Message received" }`. Queues a charter-request email to `SY_SERENDIPITY_RECEIVER_EMAIL` and a confirmation to `body.email` (template `sy-serendipity-confirmation`); both use `SY_SERENDIPITY_FROM_EMAIL` when set, otherwise the default sender. Each is its own job, so a rejected confirmation never blocks the receiver mail; neither is queued for a held spam submission. The confirmation is skipped (same `202`, the receiver mail unaffected) when the address, compared ignoring case, already got one in the last 24 hours, when 30 went out in that time, or when the count fails. It greets by `firstName` only if that reads as a name (at most 40 characters: letters, space, hyphen, apostrophe, and a dot before a space or at the end).
- `POST /jkrumm-contact` — **public, no bearer** (the personal site is static and cannot hold `SECRET_KEY`). Body: `{ name: string|null (≤200), email, message (1–5000), website? }` → `202 { "message": "Message received" }`, `422` on validation, `403` when `Origin` is not in `JKRUMM_CONTACT_ORIGINS` (unset → 404). The `OPTIONS` preflight answers allowed origins only (`POST`, `Content-Type`). A non-empty `website` is the honeypot: `202`, nothing sent or recorded. Otherwise the submission runs the spam gate (source `jkrumm-contact`) and queues one mail to `JKRUMM_CONTACT_RECEIVER_EMAIL` (falls back to `RECEIVER_EMAIL`) with `replyTo` the visitor (sender `JKRUMM_CONTACT_FROM_EMAIL` when set); no visitor confirmation. `Origin` is browser-enforced, not a secret — it blocks other sites, not curl; the gate and Traefik's rate limit cover the rest. Not behind `MAIL_HOST`.
- `POST /shutterflow` — Shutterflow's auth-code mails. Own bearer `SHUTTERFLOW_SECRET_KEY` (unset → 404; `SECRET_KEY` does not open it). Body: `{ kind: "sign-in"|"email-verification"|"forget-password", to: email, code: 4–16 alphanumerics, expiresInMinutes: 1–1440 }` → `202 { "message" }`, `401` bad bearer, `422` validation, `500` when the queue write fails. A provider failure is not reported to the caller; the job retries it. No spam gate (a user is waiting for the code); template `shutterflow-code`, sender `SHUTTERFLOW_FROM_EMAIL`. A job still unsent `expiresInMinutes` after the request is dropped (`send_log` status `failed`, `last_event` `expired`), and its payload is overwritten when it ends, done or failed. The code is never logged, never lands in `send_log`, and is replaced by `[redacted]` in the stored copy of the mail (§Amazon SES, stored mail). Not behind `MAIL_HOST`.
- `GET /sy-serendipity/requests` — bearer `SY_SERENDIPITY_READ_KEY` (read-only; `SECRET_KEY` and `API_KEY` are rejected). Query: `since` (ISO timestamp, inclusive), `limit` (1–200, default 100). Returns `{ requests, total }`: every `sy-serendipity` submission in the window, all verdicts (`legit`/`spam`/`marketing`) with `delivered`, newest first, form fields only — no classifier reason/confidence/model or `jev_*`. `total` counts the window before `limit`. Unset key → 404; wrong/missing token → `401` (problem document). Not behind `MAIL_HOST`. Feeds the SY Serendipity admin panel (Netlify Function).
- `POST /webhooks/ses` — public, authenticated only by the Amazon SNS message signature (see §Amazon SES). The delivery-event door for the `ses` send provider. Unset `SES_SNS_TOPIC_ARN` → 404. Not behind `MAIL_HOST`.
- `GET /health` — basalt-server's lifecycle body, `{ "status": "ok", "version": "<GIT_SHA>", "reasons": [] }` (503 with `"status": "draining"` once a stop began). A memory-only liveness check, unauthenticated on the public tunnel and watched by Uptime Kuma; it lists no accounts or addresses.

## Send routes

No send route calls SES in the request. Each mail becomes a `send_log` row and a `send` job (§Jobs); all of one request’s rows commit in one SQLite transaction, then the route answers. A provider failure is retried by the job ladder and is not reported to the caller; a mail that spends all nine attempts reads `failed` (`attempts_exhausted`) in `send_log` and raises the terminal `job.failed` event.

The four bearer routes read an `Idempotency-Key` header (1 to 255 printable ASCII characters, anything else is `422`). Keys are per route and kept 30 days: a repeat answers like the first request and queues nothing, without running the spam gate again (a suppressed submission keeps its key too). `/jkrumm-contact` ignores the header, so an anonymous caller cannot pick a key that suppresses someone else’s mail.

## Spam filter

`/sy-serendipity` and `/jkrumm-contact` run each submission through an LLM classifier (`src/spam/classify.ts`) before queueing any mail. It sorts submissions into `legit`, `spam`, or `marketing` (unsolicited SEO/link-building/web-design/lead-gen/dev-outsourcing pitches), biased towards `legit` when unsure. Submissions classified as `spam`/`marketing` with confidence ≥ `0.7` are silently dropped — no emails are sent, but the caller still gets the normal success response so bots aren't tipped off. Below that threshold, the receiver mail subject is prefixed with `[Possible spam]` instead. Every decision is recorded in `mail.sqlite`'s `submissions` table (`src/db/mail-submissions.ts`) for the Submissions page and `/api/submissions` to review. `delivered` there means the mail was queued; whether it was sent is its `send_log` row.

`/fpp` goes to no model, neither the classifier nor Jev (`UNCLASSIFIED_SOURCES` in `src/spam/classify.ts`): no processing terms are recorded for the LLM endpoint, and Free Planning Poker’s `/privacy` page has to say who reads its form. Each submission is recorded (`legit`, confidence `0`, no model) and delivered, so `/fpp` mails the receiver only: a copy to the typed address would send any text to any stranger.

The classifier fails open: if `LLM_BASE_URL`, `LLM_API_KEY`, or `LLM_MODEL` is unset, or the LLM call fails, the submission is treated as `legit` and delivered normally.

None of these endpoints waits for a slow classifier: `src/spam/gate.ts` races it against a 5s decision deadline. Delivery (the queue write) runs after the deadline inside the same request, so the deadline stays at least 2s below the shortest caller timeout (7s on `/fpp`); a caller that aborts reports a failure for a queued mail, and a retry without an `Idempotency-Key` sends it twice. If the deadline wins, the mail is queued immediately and its `submissions` row is written right after the delivery attempt, so a restart (every deploy) cannot lose it: `legit`, confidence `0`, no model, reason `Decided after deadline: no classifier verdict recorded`. When the still-running classification lands it updates that row in place, with its reason prefixed `Decided after deadline:`; if the process exits first, the row stays as written.

New env vars:

- `LLM_BASE_URL` — OpenAI-compatible base URL for the classifier model.
- `LLM_API_KEY` — API key for that endpoint.
- `LLM_MODEL` — model id to use. Pick a fast/cheap model — form submitters wait on this call synchronously (bounded only by a 30-minute hang guard, not a tight timeout).

### Jev shadow mode

The shadow decision lane — "Jev" is its historical name (job kinds, `jev_*` columns and function names keep it); the default model is `pplx-decider-v1-27b` on IU's native decision API (`systemone`; OpenRouter's Decisions API via `DECISION_PROVIDER=openrouter`) — is a decision model (typed answers with calibrated probabilities, no text generation) run **in shadow mode** next to the LLM: the LLM classifier stays the only authority on drop/deliver. Jev decisions are **durable**, backed by the general `jobs` table (`src/db/jobs.ts`, `docs/architecture.md` §Jobs) rather than a dedicated queue: `src/spam/gate.ts` enqueues a `jev_submission` job after recording a submission when Jev is configured. Enqueueing never delays or changes the delivery decision.

`src/jobs/runner.ts` claims and runs `jev_submission` (`src/jobs/jev.ts`) alongside every other job kind — there's no separate Jev worker or poll interval anymore. A job runs, writes its result (`src/db/mail-submissions.ts#saveJevResult`), and completes; a thrown error fails the job onto the shared backoff ladder (1m → 5m → 15m → 1h → 3h → 6h → 12h → 24h, terminal after 9 attempts) — a rate-limited failure (429 / `rate_limit_exceeded` / "high demand") parks on its own, separate ladder instead (`jobs.rate_limits`, 1m → 5m → 15m → capped at 1h, never terminal), without ever spending an attempt. `src/llm/jev.ts` sets `maxRetries: 0` on the `evaluate()` call since the job queue owns retries. A submission with no Jev result yet (job still pending, or Jev was disabled when it was recorded) simply has no `jev_*` values set — there is no separate queue-state column to inspect.

`rate_limits` resets to 0 on success or on any non-rate-limit failure — fixed 2026-09-28 (root-caused 40 minutes after the Wave 4 deploy): the original version always rescheduled a rate-limited job on the ladder's first, 1-minute rung regardless of how many times it had already been rate-limited, so a sustained upstream 429 kept every parked job retrying every ~1 minute — replaying roughly its own request volume straight back at the gateway that was returning 429 in the first place (17 `jev_submission` + 2 `jev_message` jobs stuck re-firing at ~14 req/min). The runner also logs a rate-limited outcome as one line (`[jobs] <kind> <id> rate-limited, retry in <n>s (rate_limits=<k>)`) instead of the full error object — a genuine, non-rate-limit failure still gets the full object.

Stored on each `submissions` row: `llm_latency_ms` (classifier latency, for comparison) and `jev_verdict`, `jev_confidence`, `jev_probabilities` (JSON), `jev_latency_ms` (the successful call), `jev_model`, `jev_error`. `/api/submissions` returns them as `jev: { verdict, confidence, probabilities, latencyMs, model, error }` (`null` when nothing has been recorded yet; the verdict fields are `null` until Jev succeeds). The `/app` Submissions page shows Jev's verdict next to the LLM's with an agrees/differs marker, or "not yet judged". `getJevComparison` (agreement rate, median latencies) counts only rows with both a Jev verdict and an LLM model (a row without one holds the fail-open placeholder).

Env vars (all optional):

- `DECISION_PROVIDER` — `ue` (default) or `openrouter`. `ue` reaches IU's decision API with the same `LLM_API_KEY` as the classifier, on the origin of `LLM_BASE_URL`; `openrouter` uses `OPENROUTER_API_KEY`. Missing credentials for the selected provider disable the lane everywhere, silently.
- `OPENROUTER_API_KEY` — OpenRouter key, only read when `DECISION_PROVIDER=openrouter`.
- `DECISION_BASE_URL` — decisions base URL for `ue`, e.g. `<ue-origin>/decisions/v1`. Default: the origin of `LLM_BASE_URL` plus `/decisions/v1` (an unparseable `LLM_BASE_URL` disables the lane).
- `DECISION_MODEL` — decision model id, default `pplx-decider-v1-27b` (UE; `decision-1-eu`, `clef-eu` and the other ids from `GET <ue-origin>/decisions/v1/models` also work). With `openrouter` set an OpenRouter id such as `cloudflare/clef`. Stored in the `jev_model` columns.

The lane is called through the AI SDK's experimental `decide` (`src/llm/jev.ts`) with a decision model per `DECISION_PROVIDER`: the official `@ai-sdk/typesafe-ai` provider for `ue` (`createTypeSafeAi({ baseURL, apiKey }).decisionModel(model)`: a `POST <ue-origin>/decisions/v1/systemone` with a Bearer key and `{ model, state, questions }`; boolean maps to UE's `noul`; the SDK validates the answers, including that a choice is one of the question's options; a non-2xx throws an `APICallError` so a 429 parks on the rate-limit ladder), or `@openrouter/ai-sdk-provider`'s `evaluationModel` for `openrouter` (wrapped to unwrap `decide`'s normalized state back to the raw value that provider still posts). Choice confidence comes from `providerMetadata.typesafe.confidence[question]` for `ue` and `providerMetadata.openrouter.answers[question].confidence` for `openrouter` (falling back to the chosen option's probability); OpenRouter also reports the request cost (USD) in `providerMetadata.openrouter.usage.cost`. The TypeSafe provider drops UE's `usage.cost`, so for `ue` `decide` computes it from `DECISION_RATES` (`computeDecisionCost`, `src/llm/jev.ts`): 0.04 USD per 1M input and output tokens for `pplx-decider-v1-27b`, 0.042 per 1M input tokens (output free) for decision-1 / decision-1-eu; other UE models have no cost (`costUsd` null).

Usage tracking: email-gateway reports nothing itself. usage-tracker's `email-gateway` collector reads the `llm.<lane>` client spans from ClickStack into `usage.records` and prices them there, so a new `DECISION_MODEL` needs a price in usage-tracker (`usage.price_overrides`) or its rows stay unpriced. Every model call opens that span and emits an `llm.call` event (`src/telemetry/llm-call.ts`: model, outcome, latency and token counts, never a prompt or output).

## Client

`GET /app` — the React SPA (Vite + React 19 + basalt-ui) served by the same Elysia process from `client/dist` (built by the Dockerfile's client stage, never a dev server). It replaces the retired SSR admin; `/admin` now 302s to `/app`. Pages:

- **Submissions** — the spam-filter decisions (`getJevComparison` verdicts beside the LLM's), ported from the old SSR page.
- **Templates** (the default page) — every registered template (`GET /api/templates`), each with a detail page: a 375/600 width preview (`GET /api/templates/:id/preview`, a same-origin `<iframe>`), a "Send test" button (`POST /api/templates/:id/test-send`), the raw preview props, and that template's own send log (`GET /api/send-log?templateId=`).

Auth: `POST /app/login` with `{ password }` checks `ADMIN_PASSWORD` and sets a signed, HttpOnly, `SameSite=Strict` session cookie (Elysia core cookie, signed with `COOKIE_SECRET` or, when unset or shorter than 12 chars, `ADMIN_PASSWORD`); the signed payload carries its own 30-day expiry, validated server-side by both `/app` and `/api`; `POST /app/logout` clears it. The browser's same-origin `/api` calls are accepted through that cookie; agent bearer auth is unchanged. Session mutations require a same-origin request (`Sec-Fetch-Site` / `Origin`), the same check the SSR admin used. `/api` stays bearer-first.

`MAIL_HOST` — when set, `/app` and `/api` answer only on that hostname; the send routes and `/health` stay reachable on any Host. Unset → any Host reaches them. A mismatching Host 404s the console and API.

Client build:

```bash
bun run build           # cd client && vite build  -> client/dist
bun run client:dev      # Vite dev server on 5173, proxying /api and the /app session routes
```

- `COOKIE_SECRET` — optional signing secret for the session cookie. Defaults to `ADMIN_PASSWORD` when unset or shorter than 12 chars.
- `MAIL_HOST` — optional; the only hostname allowed to serve `/app` and `/api`.
- `SES_REGION`, `SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY`, `SES_CONFIGURATION_SET` — **required**; Amazon SES is the only send provider (§Amazon SES). Credentials are passed to the client explicitly, never from the ambient AWS chain. Missing any of the four fails startup.
- `SES_SNS_TOPIC_ARN` — optional; the one SNS topic `POST /webhooks/ses` accepts (must be in `SES_REGION`). Unset → the webhook path 404s.

`bun run seed:demo` (refuses to run with `NODE_ENV=production`) seeds `$DATA_DIR`'s `mail.sqlite` with fake spam-filter submissions for exploring the Submissions page locally.

## Amazon SES

`ses` is the only `SendProvider` (`src/providers/ses/send.ts`); `src/providers/send-registry.ts` holds a lazy singleton (`sendProvider()`; `sendProviderByName()` returns null for any name but `ses`), built from the four required `SES_*` vars. SES has no idempotency key, so `send_log` is the only duplicate-send protection: the `send` job skips a row that already has a provider message id and otherwise claims the row atomically (`status` `sending`; a fresh claim held by another worker makes the job retry later, a claim older than `SEND_CLAIM_STALE_MS` is taken over, a failed send releases it). The claim stops two live workers from both sending; it does not cover an ambiguous outcome (SES accepted the message but the response or the DB write was lost), which can re-send — an accepted gap: when the call throws (a timeout included) the claim is released and the job ladder retries, and when the process dies mid-send the claim goes stale after `SEND_CLAIM_STALE_MS`. Every SES request is bounded (`SES_REQUEST_LIMITS`: 5 s to connect, 10 s for a response, 10 s of body silence, 3 SDK attempts), so a hung socket fails the attempt instead of stalling the send lane.

SES reports delivery by SNS: the configuration set (`SES_CONFIGURATION_SET`) has an event destination that publishes to an SNS topic, and that topic has an HTTPS subscription to `POST /webhooks/ses`. The route reads the `text/plain` body (256 KB cap, else 413), checks `TopicArn` equals `SES_SNS_TOPIC_ARN` (else 403) **before any network call**, then verifies the SNS signature (`src/providers/ses/sns-verify.ts`, signature versions 1 and 2): the signing certificate is fetched only from exactly `https://sns.<SES_REGION>.amazonaws.com/…pem` (5 s timeout, cached) and anything else is 403. A certificate that cannot be fetched is answered 503, so SNS retries the event. A `SubscriptionConfirmation` is confirmed by a GET of its `SubscribeURL`, held to the same host check. A `Notification` is mapped to the `send_log` row with provider `ses` and that `provider_message_id` (status, plus bounce type/subtype and the diagnostic code on a bounce) and appended to that send's `send_events` timeline, both in one transaction; an unmatched, stale or ignored event is logged (event type and ids only, never the payload) and answered 200 so SNS stops retrying. Rate limiting is Traefik's.

Topic requirements: **raw message delivery must stay off** (the signed SNS envelope is what gets verified) and the topic's `SignatureVersion` should be `2` (SHA-256; version 1 is still accepted).

| SES event                              | `send_log.status`    | `last_event`           |
| -------------------------------------- | -------------------- | ---------------------- |
| `Delivery`                             | `delivered`          | `delivered`            |
| `Bounce`                               | `bounced`            | `bounced:<bounceType>` |
| `Complaint`                            | `complained`         | `complained`           |
| `Reject`                               | `rejected`           | `rejected`             |
| `DeliveryDelay`                        | `delivery_delayed`   | `delivery_delayed`     |
| `Rendering Failure`                    | `failed`             | `failed`               |
| `Send`                                 | none (timeline only) |                        |
| `Open`, `Click`, `Subscription`, other | ignored              |                        |

The status never regresses: `sent` < `delivery_delayed` < `delivered` < `bounced`/`complained`/`rejected`/`failed`. An event applies only if its rank is at least the row's current rank, so a late delay cannot undo `delivered`, while a bounce after `delivered` does apply. SES rows have no `status()` read-back: their status comes only from events.

`send_events` is the per-send timeline (`send_id`, `event_type`, `status`, bounce type/subtype, diagnostic code, `occurred_at` from the event's own timestamp, `received_at`): every mapped event lands there, `Send` included, even when it is stale for `send_log`. A UNIQUE index on `(send_id, event_type, occurred_at)` makes an SNS redelivery a no-op. Neither `send_events` nor the new `send_log` bounce columns hold an email address: the diagnostic code has any address-shaped text scrubbed to `[address]` (and is capped at 500 characters), and the SNS recipient lists are never stored. There is no open/click tracking and no Virtual Deliverability Manager — transactional mail only.

### Tags, throttling, suppression

Every send carries two SES message tags (`EmailTags`): `template` (the template id) and `source` (what requested it: `route` for the send routes, `test-send`, `agent`), so SES events and metrics drill down by template. Values are sanitized to SES's alphabet (`[A-Za-z0-9_\-.@]`, 256 characters; anything else becomes `_`) in one place, `sanitizeSesTag` in `src/providers/ses/send.ts`. SES throttling (`TooManyRequestsException`, `SendingPausedException`, `LimitExceededException`, or any AWS error with HTTP 429) is recognised by `isRateLimitError` (`src/jobs/rate-limit.ts`, by error shape — the SDK is never imported there), so a throttled `send` job parks on the job queue's rate-limit ladder instead of burning attempts; `AccountSuspendedException` is not a rate limit.

The account-level suppression list (SES adds hard bounces and complaints to it) is readable and deletable through `GET /api/ses/suppressions` and `DELETE /api/ses/suppressions/:email` (`src/providers/ses/suppressions.ts`; pages of at most 100, `reason` BOUNCE|COMPLAINT, `cursor` is SES's `NextToken`). Addresses are returned but never stored or logged.

### Stored mail and the account snapshot

A dispatched send keeps its rendered html and text in `send_bodies` (keyed by the `send_log` id) for review: the `send` job stores it through `storeSendBody` (`src/utils/send-body.ts`). The stored copy is redacted first: a template registry entry may name secrets via `redact(props)` (`shutterflow-code` returns its auth code) and every occurrence in html and text becomes `[redacted]`; a template that names secrets is not stored at all when its props are missing or yield no non-empty secret. Storing is fail-open (a failure is logged without the body and never fails the send), a failed send stores nothing, and bodies are never logged. Retention is 30 days: the `prune_send_bodies` job deletes older rows daily, and prunes `send_events` with them (same cutoff, by `received_at`), the idempotency keys, and the payloads of finished `send` jobs. A `redact` that yields no usable secret (empty, not a string, or none) also means nothing is stored.

The hourly `ses_account` job stores SES's `GetAccount` (sending enabled, enforcement status, production access, 24-hour quota, max send rate, sent in the last 24 hours) as the single `ses_account` row, served by `GET /api/ses/account`. It fails quietly (one log line, retried next hour); a throttle parks on the rate-limit ladder. The SDK client is the same lazy one the send provider uses (`sesClient()` in `src/providers/send-registry.ts`).

### Provisioning

`bun scripts/ses-provision.ts [--create-key] <domain>…` converges the AWS side through the `aws` CLI (profile `jk-ses`, `eu-central-1`; override with `AWS_PROFILE`/`AWS_REGION`): per domain an SES identity with Easy DKIM 2048 and a custom MAIL FROM on `ses.<domain>`, the configuration set `email-gateway` with an SNS event destination (send, delivery, bounce, complaint, reject, delivery delay), the SNS topic `email-gateway-ses` (publish allowed only for that configuration set), and the IAM user `email-gateway-ses` scoped to `ses:SendEmail`/`SendRawEmail` on exactly those identities and the set. Re-running is safe. It prints the DNS records to add (three DKIM CNAMEs, the MAIL FROM MX and SPF TXT) and never applies them. `--create-key` mints the access key only if the user has none and prints it once. The HTTPS subscription to `/webhooks/ses` is created after the gateway is deployed with `SES_SNS_TOPIC_ARN` set (the confirmation would 404 before that), with raw message delivery off.

## Observability

OpenTelemetry traces and trace-linked logs for `service.name` `email-gateway`, exported to the ClickStack collector by basalt-server's telemetry bootstrap (OTLP over HTTP, protobuf, `<endpoint>/v1/traces` and `/v1/logs`; flushed last in the drain on SIGTERM/SIGINT). `src/telemetry/` adds the job root span, the log record and the redaction. The only metric is the package's `process.uptime` gauge; counters are structured log events that ClickStack tiles and alerts query. Off — no network at all — unless the endpoint is set.

| Env var                       | Meaning                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Collector base URL (e.g. `http://<collector>:4319`). Unset → exporter off (dev, tests).                      |
| `OTEL_EXPORTER_OTLP_HEADERS`  | Optional `key=value,key=value` headers (a bearer for a public ingest).                                       |
| `OTEL_SERVICE_NAME`           | Default `email-gateway`.                                                                                     |
| `APP_ENV`                     | `prod` or `dev`; unset → `prod` when `NODE_ENV=production`, else `dev`.                                      |
| `GIT_SHA`                     | The commit sha baked into the image by CI; prod refuses to boot without a commit sha; reported by `/health`. |

The resource carries `service.name`, `service.namespace` (`email-gateway`), `deployment.environment.name` (`APP_ENV`), `service.version` (the short `GIT_SHA`; omitted in dev) and `host.name`. There is no way to add resource attributes by environment.

Spans (all attributes are names, outcomes and counts — never an address, subject, body, auth code, message id, header, query string or prompt; a failed span's `error.type` carries the error name only, never the message or stack, and it records no exception event):

| Span                       | Kind   | Attributes                                                                                                                                                                                                                                                                         |
| -------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<METHOD> <route pattern>` | server | `http.request.method`, `http.route` (pattern, omitted when unmatched; `/*` for a guard's 401 or 403 answered before routing, named `<METHOD> /*`), `http.response.status_code`; 5xx → error status, 4xx unset; `/health` and the hashed SPA files under `/app/assets/` are skipped |
| `job.<kind>`               | root   | `job.kind`, `job.attempt`, `outcome` = `ok` / `retry` / `error` (out of attempts) / `rate_limited`; error status on any handler failure; trace id = the job id when UUID-shaped                                                                                                    |
| `ses.send`                 | client | `email.template`, `email.source`, `outcome`; on failure the error name only                                                                                                                                                                                                        |
| `llm.classify` / `llm.jev` | client | `llm.model`, `outcome`, `llm.latency_ms`, `llm.input_tokens`, `llm.output_tokens`, `llm.cache_read_tokens`; on failure the error name only                                                                                                                                         |

The server span is basalt-server's `requestSpan`: an inbound W3C `traceparent` becomes its parent, and the public door records its span even when the caller marked the trace unsampled (`-00`; `ignoreRemoteUnsampled`). A thrown 5xx sets `error.type` to the error's class name. A body that fails to parse (400) is named by the method alone.

Log events (OTLP log records, body = name, no stdout line; stamped with the active trace and span id):

| Event              | Attributes                                                         |
| ------------------ | ------------------------------------------------------------------ |
| `send.result`      | `template`, `source`, `status` (`sent` / `failed`)                 |
| `ses.event`        | `event_type`, `bounce_type` (warn for bounce / complaint / reject) |
| `job.failed`       | `kind`, `outcome` (`retry` / `error`), `attempt`                   |
| `job.rate_limited` | `kind`, `rate_limits`                                              |
| `llm.call`         | `lane`, `outcome`, `latency_ms`                                    |
| `ses.account`      | `sending_enabled`, `sent_24h`, `max_24h_send`, `headroom_pct`      |

Every `log.info/warn/error` call in `src/` is one console line (basalt-server's logger format: the message, then the fields as JSON) and one log record (message as body, fields as attributes; an `Error` becomes `exception.type` and `exception.message`, its stack is dropped); `log.event` is a record only. The records and spans are sanitised before export (the span and log record processors of `src/telemetry/start.ts`): sensitive attribute names (`to`, `from`, `subject`, `body`, `code`, `*messageId`, ...) are dropped and address-shaped text is replaced with `[redacted-email]` in every attribute, status message and body, and a span's recorded exception keeps its type only (a log record keeps `exception.type` and the scrubbed `exception.message`, never the stack). The AI SDK's `experimental_telemetry` is deliberately not used (it records prompts and outputs).

## Storage

Both stores overwrite what they delete (`PRAGMA secure_delete`). `mail.sqlite` is rewritten on open and after the daily prune when it has more than 1 MB of free pages, the old store after its prune; both then empty the WAL (`src/db/reclaim.ts`).

Two SQLite databases, both opened with `bun:sqlite`, live side by side in `$DATA_DIR` (D4, `docs/architecture.md` §Decisions — the lean-store cutover never migrated the old file, it built a fresh one and left the old one for the owner to delete):

- `${DATA_DIR}/mail.sqlite` — the live store (`src/db/mail-client.ts`, migrations in `src/db/mail-migrations.ts`, tracked via its own `PRAGMA user_version`, independent of the counter below). Tables (full shapes: `docs/architecture.md` §Lean store):
  - `send_log` — one row per outbound send (template id, recipients, provider id, `provider_message_id`, status/last event, requested by), 180-day retention. The `send` job writes `provider_message_id` and status `sent` when it completes; a job that expires or spends every attempt writes `failed` (`last_event` `expired` / `attempts_exhausted`). Migration 7 added `bounce_type`, `bounce_subtype` and `diagnostic_code` (set by a bounce event, never an address).
  - `send_events` — the per-send SES event timeline (migration 7); no address column. See §Amazon SES.
  - `send_bodies` — the redacted rendered html + text of a dispatched send, 30-day retention (migration 8).
  - `ses_account` — the latest `GetAccount` snapshot, one row (migration 9).
  - `idempotency_keys` — the send routes’ `Idempotency-Key` store: `(route, key)` unique, the `send_log` ids created, 30-day retention (migration 10).
  - `submissions` — one row per contact-form submission, with the spam filter’s verdict and the Jev shadow columns; 180-day retention.
  - `templates` — registered template id, name, preview props, last test-send.
  - `jobs` — see below; owned by `src/db/jobs.ts`, not by the migrations file.

Migration 12 dropped the mail tables (`accounts`, `messages`, `classifications`, `topics` and their dependents); the mail itself lives in the mail core.

- `${DATA_DIR}/email-gateway.sqlite` — the old store (`src/db/migrations.ts`), kept until the owner deletes it (D4, `docs/architecture.md`). Nothing writes to it but the retention job, which still prunes its submissions and mails older than 180 days (`src/db/legacy-prune.ts`); the file itself is never deleted by code.

New env var:

- `DATA_DIR` — directory for both SQLite files. Defaults to `./data`. In the Docker image this is `/data`.

## Jobs

Everything asynchronous — sends, Jev submissions and the two housekeeping jobs — is a row in `mail.sqlite`'s `jobs` table (`src/db/jobs.ts`, `docs/architecture.md` §Jobs): atomic single-row claim with a token, `complete`/`fail` guarded by that token, backoff 1m → 5m → 15m → 1h → 3h → 6h → 12h → 24h, terminal `failed` after nine attempts, stale claims (35 min) taken over so RollHook's two-container deploy overlap never double-runs a row. `src/jobs/register.ts` drains two lanes, one job at a time each: `send` every second, everything else every 10s, so a mail never waits behind an LLM job. On a stop neither lane claims another job and the drain waits up to 7 s for the send in flight; a job on the other lane is cut and taken over once its claim is stale. A payload carrying `wipePayloadOnFinish` (a one-time code) is overwritten when its job ends. `src/jobs/runner.ts` dispatches by `kind`:

<!-- prettier-ignore -->
| Kind | Handler | Enqueued by |
|-|-|-|
| `jev_submission` | `src/jobs/jev.ts` | `src/spam/gate.ts`, after recording a submission, once Jev is configured |
| `send` | `src/jobs/send.ts` | Every send route; `POST /api/sends`; `POST /api/templates/:id/test-send` |
| `prune_send_bodies` | `src/jobs/prune-send-bodies.ts` | A daily schedule (first run shortly after boot); deletes `send_bodies`, `send_events` and `idempotency_keys` rows older than 30 days and wipes the payloads of `send` jobs finished before that; deletes `submissions` and `send_log` rows (and the old store’s submissions and mails) older than 180 days |
| `ses_account` | `src/jobs/ses-account.ts` | An hourly schedule (first run shortly after boot); snapshots SES `GetAccount` into `ses_account` |

At boot, `src/jobs/discard-retired.ts` deletes every job of a retired kind (the mail sync, enrichment and topic kinds, and `reconcile_send_log`), and the pending `send` jobs of the retired Resend provider.

## Templates

`src/emails/registry.ts`'s `emailRegistry` (id, name, component, preview props) is the single source of truth for every template — `TEMPLATE_IDS` is what the send routes and the API reference, never a hand-typed string, so a rename can't silently drift out of sync (`src/emails/registry.test.ts` fails the suite if it ever does). `syncTemplateRegistry()` pushes the registry into the `templates` table on every boot (`src/index.ts`) and drops rows the registry no longer names, so the DB list always matches what actually renders.

```bash
curl -H "Authorization: Bearer $API_KEY" https://<host>/api/templates
curl -H "Authorization: Bearer $API_KEY" -X POST https://<host>/api/templates/fpp-sender/test-send
```

A test-send always goes to the owner's own `RECEIVER_EMAIL` — there is no recipient override — as a `send` job, so it goes through the same idempotent, retried path as every other send; `templates.last_test_send_at` records it. `send_log` (one row per outbound send: template id, recipients, provider, status, requested by `route`/`test-send`/future `agent`) is filled in at send time; its status afterwards comes only from SES events delivered to `POST /webhooks/ses` (§Amazon SES) — there is no polling or reconcile job, so a row stays `sent` until an event arrives. Sending is provider-neutral (`src/providers/send-port.ts`): a template is rendered once to html + text and handed to the SES `SendProvider`; a template send fixes its provider at enqueue time (stored in `send_log.provider`) and the `send` job uses that row's provider.

The client's Templates page (§Client above) is a thin view over this: list, a 375/600 preview, test-send, and the per-template send log.

## API

`GET`/`POST`/`DELETE` `/api/*` — the bearer-authenticated JSON API of the send console, served by `src/api/plugin.ts`. The `/app` session cookie opens it for the browser client, same origin only. Unset `API_KEY` → `/api/*` 404s unless `ADMIN_PASSWORD` is set (then bearer calls get `401`); a wrong/missing bearer token → `401`, a problem document (`type: unauthorized`).

| Method & path                         | Query / body                                                 | Notes                                                                                                                                                                                                                                                                       |
| ------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/stats`                      | `since` (date or timestamp; default: 30 days ago)            | `{ jevComparison, jobs }`: the Jev-vs-LLM comparison, and `jobs` (`{ pending, failed }` across **every** kind, not Jev-specific).                                                                                                                                           |
| `GET /api/jobs/:id`                   | —                                                            | One job's status/attempts/error. `404` if unknown.                                                                                                                                                                                                                          |
| `POST /api/sends`                     | body `{ templateId, to, templateProps, subject?, replyTo? }` | An agent template send: inserts a `send_log` row (`requestedBy: "agent"`) and enqueues a `send` job — `templateProps` is required (no preview-props fallback), `subject` defaults to `Message: <name>`. `{ enqueued, sendLogId, jobId }`; `404` if `templateId` is unknown. |
| `GET /api/submissions`                | `verdict`, `source`, `delivered`, `limit`, `cursor`          | Keyset-paginated spam-filter decisions (`submissions` table).                                                                                                                                                                                                               |
| `GET /api/templates`                  | —                                                            | Every registered template (id, name, preview props, last test-send).                                                                                                                                                                                                        |
| `GET /api/templates/:id/preview`      | `width` (advisory only, for the client's own iframe sizing)  | Renders the template with its registry preview props (`@react-email/render`) and returns raw `text/html`. `404` if `id` is unknown.                                                                                                                                         |
| `POST /api/templates/:id/test-send`   | —                                                            | Sends the template to the owner's own address (`RECEIVER_EMAIL`) via a `send` job; returns `{ enqueued: true, sendLogId, jobId }`. `404` if `id` is unknown.                                                                                                                |
| `GET /api/send-log`                   | `templateId`, `limit`, `cursor`                              | Keyset-paginated send history (every route send, test-send and agent send), newest first.                                                                                                                                                                                   |
| `GET /api/sends/stats`                | `days` (1-90, default 30)                                    | Send counts per UTC day, template and status (`daily`), plus `rates.last7Days` / `rates.last30Days`: `{ sends, bounceRate, complaintRate }` over sends that have a provider message id (rates `null` with 0 sends). Dashboard-facing.                                       |
| `GET /api/sends/:id`                  | —                                                            | One `send_log` entry (with `bounceType`, `bounceSubtype`, `diagnosticCode`) plus `events` (the `send_events` timeline, oldest first) and `body` (`{ html, text, storedAt }`, redacted, or `null` once pruned or never stored). `404` if unknown. Dashboard-facing.          |
| `GET /api/ses/account`                | —                                                            | The stored SES account snapshot (`sendingEnabled`, `enforcementStatus`, `productionAccess`, `max24HourSend`, `maxSendRate`, `sentLast24Hours`, `fetchedAt`); `404` until the hourly `ses_account` job has run. Dashboard-facing.                                            |
| `GET /api/ses/suppressions`           | `reason` (`BOUNCE`\|`COMPLAINT`), `cursor`                   | The SES account suppression list, `{ data: [{ email, reason, lastUpdate }], nextCursor }`, pages of at most 100; `502` when SES fails. Dashboard-facing.                                                                                                                    |
| `DELETE /api/ses/suppressions/:email` | —                                                            | Removes an address from the suppression list — the only mutation here; same bearer / same-origin-session door as every route. `{ ok: true }`; `404` if it is not on the list, `502` when SES fails. Dashboard-facing.                                                       |
| `GET /api/openapi/json`               | —                                                            | The OpenAPI document of `/api`.                                                                                                                                                                                                                                             |

There is no MCP door: the owner decided against one (2026-12-02); agents use the REST API or, for the full mirror, the mail core's `mail` CLI.

```bash
curl -H "Authorization: Bearer $API_KEY" "https://<host>/api/send-log?limit=10"
```

New env var:

- `API_KEY` — bearer key for `/api/*`, min 32 chars. Unset → `/api/*` 404s unless `ADMIN_PASSWORD` is set; then bearer calls get `401`.
- `JKRUMM_CONTACT_ORIGINS` — comma-separated browser Origins allowed to call `POST /jkrumm-contact`. Unset → that route 404s.
- `JKRUMM_CONTACT_FROM_EMAIL` — optional sender for the `/jkrumm-contact` receiver mail; falls back to the default sender.
- `JKRUMM_CONTACT_RECEIVER_EMAIL` — optional recipient of the `/jkrumm-contact` receiver mail (e.g. `hello@<your-domain>`); falls back to `RECEIVER_EMAIL`.
- `SHUTTERFLOW_SECRET_KEY` — bearer for `POST /shutterflow` (≥32 chars). Unset → that route 404s.
- `SHUTTERFLOW_FROM_EMAIL` — optional sender for the Shutterflow code mails (a verified SES identity); falls back to the default sender.
- `SY_SERENDIPITY_READ_KEY` — bearer key for `GET /sy-serendipity/requests` only, min 32 chars. Unset → that route 404s.
