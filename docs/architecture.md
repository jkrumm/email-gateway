# Architecture

The settled shape of email-gateway. `docs/vision.md` says where we want to go
in the owner's words; this file says how, and records the decisions taken with
the owner on 2026-09-27 and later (§Decisions). Later waves follow this file;
contradicting it means going back to the owner. `README.md` documents what runs today.

## Principles

1. **The send door keeps what SES cannot give back.** Amazon SES owns what the
   gateway sends and has no read-back, so the gateway persists the send log and
   its events, the rendered mail kept for review, submissions, templates and job
   state. The send history cannot be rebuilt from SES, so the store is not
   disposable. Mail itself lives in the mail core on the mini (§Decisions D6, D9).
2. **One send port, N adapters.** Sending sits behind `SendProvider`
   (`src/providers/send-port.ts`); SES is the one adapter. A new sender is a new
   adapter, not a new code path.
3. **One job table.** Everything asynchronous — sends, Jev submissions, the SES
   account snapshot, send-body pruning — is a persisted job with claim, backoff
   and a terminal state.
4. **One deployable.** Server, workers and the client ship as one container.
   The mail core is a second process on the mini with its own Postgres store;
   the VPS app does not read it.
5. **`master` is production.** A code push deploys via RollHook once its check is green; every commit
   keeps `/fpp`, `/fpp-daily-analytics` and `/sy-serendipity` working.

## Today, in one paragraph

Bun + Elysia on the VPS, public through Cloudflare Tunnel + Traefik, 256 MB.
The VPS is the send door and nothing else. Send routes render React Email
templates through Amazon SES: `POST /fpp`, `/fpp-daily-analytics`, `/sy-serendipity`,
`/shutterflow` and `/jkrumm-contact`, plus `GET /sy-serendipity/requests` for the SY
Serendipity panel. The SES event webhook `POST /webhooks/ses` writes delivery status
back to the send log. An LLM spam gate screens contact forms, and Jev judges them in
shadow mode through a durable queue. A React + basalt-ui console at `/app` (Templates,
Submissions) and a bearer JSON API at `/api/*` cover the send side. Mail is not on this
host any more: IMAP sync, the mail tables, classification, topics, the mail API and
Cleanup moved to the mail core on the mini (the argo repo's `apps/mail-core`; §Decisions D6–D9).
Details: `README.md`; the full code map that informed this design is summarised in
§Constraints.

## Target shape

```
  public hostname (tunnel)                     tailnet hostname (DNS-only A record)
          │                                              │
  /fpp /fpp-daily-analytics /sy-serendipity      /app  /api   (send side)
  /shutterflow /jkrumm-contact /webhooks/ses /health
          └───────────────────────┬──────────────────────┘
                         VPS app (Elysia, send door)
        ┌──────────────┬─────────┴────────┬────────────────┐
   send routes    spam gate + Jev    console + API     job runner
        └──────── SendProvider port ────── jobs ──────────┘
                       │                          │
                 Amazon SES (send)     SQLite (send log, submissions, jobs)

  mini (tailnet): mail core (the argo repo's `apps/mail-core`), its own Postgres mirror of Proton and Gmail;
  Argo reads mail from it.
```

## Send port

One interface, in `src/providers/send-port.ts`: `SendProvider`. It has one
implementation, SES (`src/providers/ses/send.ts`). The mailbox port and its Proton
and Gmail adapters left this process with the mail sync (§Decisions D9); the mail
core reads Proton and Gmail itself (the argo repo's `apps/mail-core`).

- **Send provider.** SES is the only one (Wave 15 removed the Resend adapter
  and its history sync). It has no read-back: `send_log` status comes only from
  SES events posted to `POST /webhooks/ses`, and there is no `status()` or
  `reconcile_send_log` job. `send-registry.ts` is a lazy SES singleton.

## Store

Mail is not in this store: it lives in the mail core (the argo repo's `apps/mail-core`).
Migration 12 of `mail.sqlite` (`src/db/mail-migrations.ts`) dropped the mail tables.
The old `email-gateway.sqlite` store is only pruned (`src/db/legacy-prune.ts`).

SQLite, WAL, `${DATA_DIR}/mail.sqlite`, migrations append-only. What each table holds:

| Table              | Holds                                                                                                          | Rebuildable from provider? |
| ------------------ | -------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `send_log`         | one row per outbound send: template id, recipients, provider, provider message id, status/last event; 180 days | no                         |
| `send_events`      | one row per SES event posted to `POST /webhooks/ses`                                                           | no                         |
| `send_bodies`      | rendered html and text of a send, kept 30 days and pruned by `prune_send_bodies`                               | no                         |
| `submissions`      | raw form JSON, LLM and Jev verdicts (none for `fpp`); 180 days                                                 | no                         |
| `templates`        | registered template id, name, preview props, last test-send                                                    | partly (code is the truth) |
| `ses_account`      | the latest SES account snapshot, one row, refreshed hourly                                                     | yes                        |
| `idempotency_keys` | route and request key → the send ids the first request created                                                 | no                         |
| `jobs`             | see §Jobs                                                                                                      | n/a                        |

## Jobs

`src/db/jobs.ts` is the one table: atomic single-row claim with a token,
`complete`/`fail` guarded by that token, backoff 1m→5m→15m→1h→3h→6h→12h→24h, terminal
`failed` after nine attempts, stale claims taken over after 35 min (longer than the
30-min LLM hang guard, so RollHook's two-container overlap never double-runs). The
ladder is `JOB_BACKOFF_MS` in `src/db/jobs.ts`.

```
jobs(id, kind, subject_key, status, attempts, rate_limits, next_attempt_at,
     claimed_at, claimed_by, payload_json, last_error, created_at, finished_at)
kind ∈ send | jev_submission | prune_send_bodies | ses_account
status ∈ pending | done | failed        claimed_by = "<hostname>:<pid>"
```

- Sends are jobs: every send route validates, records `send_log` + a `send` job and
  answers without calling SES (`src/services/route-send.ts`). A stored job that is
  retried beats a synchronous provider call the visitor cannot retry. Sends drain on
  their own lane (`src/jobs/register.ts`): a drain runs one job at a time, oldest
  first, so a send never waits behind a backlog of LLM jobs.
- Housekeeping runs as jobs too: the SES account snapshot hourly, the send-body
  pruning daily (`src/jobs/register.ts`).
- No wall-clock ceiling on job handlers. The two LLM calls each carry a 30-minute
  hang guard (`AbortSignal.timeout`, `src/spam/classify.ts` and `src/llm/jev.ts`,
  `rules/agent-limits.md`), shorter than the 35-minute stale claim. A plain HTTP
  request is bounded: the SES client has request limits (`src/providers/send-registry.ts`).
- A kind registers `onTerminalFailure` to write a spent job into its own state;
  `send` marks its `send_log` row `failed` (`src/jobs/send.ts`). The alert is the runner's
  `job.failed` event with `outcome=error` (vps observability, email-gateway).
- Boot reaps jobs claimed by this host's previous pid (audio-gateway's
  `hostname:pid` pattern); another host's claims expire by staleness.

## Known gaps

Accepted for now, flagged here so a later wave doesn't rediscover them by
surprise. Real design work, not a bug fix, closes them.

- **`reconcile_send_log` is gone (Wave 15).** The Wave 7 gotcha about its
  uncancellable Resend `emails.get` call went with the job, the Resend SDK and
  `listReconcilable`. SES has no read-back, so a `send_log` row now moves past
  `sent` only when an SES event reaches `POST /webhooks/ses`; a lost event
  leaves the row at `sent`.

- **`POST /api/templates/:id/test-send`'s last write is outside its
  transaction (Wave 7/8).** `insertSendLog` and `jobs.enqueue` now share one
  transaction (`src/services/template-send.ts`, the helper the agent
  `POST /api/sends` path uses too), but `templates.recordTestSend` runs after
  it — if that write throws, the send job is real and will deliver while
  `last_test_send_at` stays unset. Real fix: fold `recordTestSend` into the
  same transaction rather than leaving one side effect behind.

- **`POST /api/sends` can send as the owner to any recipient, with no throttle (Wave 8).** Any bearer-key holder can send through the owner's SES identity to an arbitrary address with no rate limit and no recipient allowlist, so a leaked `API_KEY` grants send-as-owner with no throttle. Real fix: a rate limit, a domain/recipient allowlist, or scoped bearer tiers before this door is exposed more widely.

- **`templateProps` has no per-template schema (Wave 8).** `src/emails/
  registry.ts`'s `renderTemplateElement` casts unchecked, and `POST /api/sends`
  is the first caller passing agent-supplied props straight through to a
  component. Real fix: a zod schema per `emailRegistry` entry, validated before
  the send job is enqueued.

## Client

Vite + React + basalt-ui 3 SPA in `client/`, built into `client/dist`, served by
the same Elysia process at `/app`. The `app` profile: `basalt()` from
`basalt-ui/vite` beside Tailwind 4, TanStack Router (file routes, the pathless
`_app` layout holds `AppShell` and the sign-in gate) + TanStack Query (named
definitions in `src/queries/`), Eden Treaty typed against the Elysia app, wired
by `createRouter` over `routerDefaults()` + `BasaltProvider`. The design record
is `client/DESIGN.md`; the shipped `basalt-*` rules and `basalt-ui lint` hold the rest.

- **Serving.** `@elysia/static` (the `rc` tag; `@elysiajs/static`
  is the older alias) with `assets: 'client/dist'`, `prefix: '/app'`,
  `alwaysStatic: true`, plus an explicit `/app/*` catch-all returning
  `index.html` — the plugin's `indexHTML` only resolves directory indexes, not
  SPA routes. Hashed assets get long cache headers; `index.html` gets none.

- **Dev.** Vite dev server on its own `.test` port with `server.proxy['/api']`
  to the Elysia port; production is same-origin.

- **Auth.** The browser gets a session: `POST /app/login` with the owner
  password sets a signed, HttpOnly, `SameSite=Strict` cookie (Elysia core
  cookie, no plugin); mutations keep the same-origin check the SSR admin has.
  Agents keep the bearer. No token in `localStorage`: a JS-readable token is the wrong shape for a browser session.

- **Pages.** Templates (the default page: list, preview, test-send, send log per
  template) and Submissions. The mail pages (inbox, message view, topics, accounts,
  Cleanup) left with the mail surface (§Decisions D9). `/admin` redirects to `/app`.

## Agent API

- **REST `/api/*`** is the bearer contract of the send door (`src/api/plugin.ts`). Its
  OpenAPI document is `GET /api/openapi`. Routes: `POST /api/sends` (template send,
  returns the job), `GET /api/jobs/:id`, `GET /api/templates`, `GET /api/templates/:id/preview`,
  `POST /api/templates/:id/test-send`, `GET /api/submissions`, `GET /api/send-log`,
  `GET /api/sends/stats`, `GET /api/sends/:id`, `GET /api/ses/account`,
  `GET /api/ses/suppressions`, `DELETE /api/ses/suppressions/:email`, and `GET /api/stats`
  (`jevComparison`, `jobs`).
- Sends from the public routes and from `POST /api/sends` share one enqueue helper,
  `src/services/template-send.ts`.
- Agents' mail reads and writes do not come here: they go to the mail core's REST API
  (OpenAPI file) and the `mail` CLI (the argo repo's `apps/mail-core`).
- **MCP `/mcp`** was removed with D6 (2026-12-02).

## Deployment topology

Facts that bounded the choice on 2026-09-27: the send routes must stay public (Vercel, Netlify
and the VPS analytics job call them); Bridge was on the homelab and exposed IMAP on the tailnet
only (no SMTP published — sending as the owner through Bridge would need `1025` opened on the
homelab); the VPS was "the mature always-running stack" and audio-gateway already ran **tailnet-only
on the VPS** through a DNS-only A record to the VPS Tailscale IP; `/var/lib/email-gateway` had
**no backup** then; RollHook overlaps two containers per deploy.

| Option                                                                         | Pro                                                                                                                           | Con                                                                                                                                                          |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **A. One VPS container, two hostnames** (public send door + tailnet mail door) | One deployable, one SQLite, no homelab dependency added, mail surface never on a public hostname; the audio-gateway precedent | Mail data still lives on the VPS (encrypted disk, needs a backup either way); the app must refuse mail routes on the public Host                             |
| B. Reading side on the homelab, VPS as thin send relay                         | Mail data next to Bridge, off the VPS                                                                                         | Two services, two stores (send log on the VPS, classifications on the homelab), a second deploy path (homelab has no RollHook), Hermes/agents need two doors |

**Recommendation: A**, chosen as D1. Mail left the VPS on 2026-12-02 (D6): the mail core runs on
the mini and the send door stays on the VPS (D9).

Under the split the public tunnel hostname (`email-gateway.<domain>`) serves the send routes,
`POST /webhooks/ses` and `/health`. The tailnet hostname (DNS-only A record → Tailscale IP, named by
`MAIL_HOST`) serves the send console at `/app` and the bearer API at `/api`; the app answers those
only on that host (`src/host-gate.ts`). Secrets stay in `vps/apps/email-gateway/.env.tpl`; local dev
moves from Doppler to `secrets-run` + `.env.tpl` like the siblings. A nightly `VACUUM INTO` +
rsync of the SQLite file to the homelab closes the backup gap for the send store.

**Amended 2026-12-26:** the vps repo's daily backup to object storage (`scripts/backup-email-gateway.sh`) replaced the homelab copy.

## Open decisions → Decisions

Put to the owner in Wave 1; answers recorded verbatim below.

### 1. Where it runs

Options A/B above. Recommendation A.

### 2. How far write access goes

| Stage                                     | Needs                                                                                                           | Recommendation                                                                          |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Read-only mirror (today)                  | nothing                                                                                                         | baseline                                                                                |
| Flags + moves (read, archive, spam, star) | `SELECT` instead of `EXAMINE`, `messageFlagsAdd`, `messageMove`; Bridge has both                                | **do this** — it is what makes the inbox usable and Hermes's "needs me" list actionable |
| Sending as the owner                      | Bridge SMTP `1025` published on the homelab (homelab change) or Gmail send; From-address enforcement unverified | later, after Gmail; until then a "draft reply" is text the owner pastes                 |

### 3. Gmail access

| Option                  | Pro                                                                                                                                                                      | Con                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **IMAP + app password** | Same adapter family as Proton; Gmail IMAP is richer than Bridge (CONDSTORE, MOVE, `X-GM-THRID` threads, `X-GM-LABELS`); no Google Cloud project; one secret in 1Password | App password needs 2SV and dies on password change; no push (IDLE per folder instead); Google calls it "not recommended"                                                                                                                                                                                                                                                                            |
| Gmail REST API + OAuth  | `history.list` deltas, Pub/Sub push, native labels                                                                                                                       | `gmail.readonly/modify` are **restricted** scopes: an External consent screen in _Testing_ expires refresh tokens every **7 days**; _In production_ without verification means the unverified-app screen and, with restricted scopes, a CASA assessment to be verified. Plus a Cloud project, Pub/Sub topic, and `@googleapis/gmail` (maintenance mode, Node-targeted, Bun unverified) or raw fetch |

**Recommendation: IMAP + app password first.** It reuses the IMAP adapter with
capability detection, which is exactly "a new mailbox means a new adapter". The
API earns its place only if push latency or labels-as-labels matter later.

### 4. Today's stored bodies

| Option                                                                   | Pro                                                                    | Con                                                                                             |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| **Stop writing bodies now, purge in a later owner-gated step**           | Reversible until the purge; the reading view moves to live reads first | Two schema steps                                                                                |
| Drop `html`/`text` in the same migration that introduces the lean schema | One step                                                               | Irreversible on the VPS the moment it deploys; FTS over bodies vanishes with no live search yet |

**Recommendation: stop writing now, purge later.** Resend outbound bodies are
re-fetchable through `emails.get` while Resend retains them (retention not
verified); the send-log metadata is what we own.

## Decisions

Recorded verbatim from the owner, 2026-09-27. The four questions were put as
option lists with a recommendation each; the owner's answer is quoted, then
what it settles.

### D1 — Where it runs

> One VPS container, two hostnames (Recommended)

Option A. One container on the VPS deployed by RollHook; the public tunnel
hostname serves only the send routes and `/health`; a tailnet-only DNS-only A
record (audio-gateway pattern) serves `/app`, `/api`, `/mcp`. The app refuses
mail-surface requests on the public `Host`. A nightly SQLite backup to the
homelab is part of the topology wave. Option B (homelab reading side) is
closed unless the mail store must leave the VPS.

**Amended 2026-12-26:** the vps repo's daily backup to object storage (`scripts/backup-email-gateway.sh`) replaced the homelab copy.

### D2 — Write access

> Flags + moves, no sending as me yet (Recommended)

The Proton adapter opens mailboxes with `SELECT`, exposes
`messageFlagsAdd/Remove/Set` and `messageMove`; the client and API get mark
read/unread, star, archive, spam, trash. Sending as the owner is out of scope
for this chain: it would need Bridge SMTP `1025` published on the homelab and a
new decision. Hermes's "draft reply" returns text.

### D3 — Gmail access

> Hmm not sure what is better here but also Argo has some stuff build whihc we
> meaybe actually drop there and move to this service, right?

Checked: argo (`apps/api/src/clients/google.ts`, `routes/gmail.ts`,
`routes/oauth.ts`) has a read-only Gmail REST client — raw fetch, no library,
no DB, no tests — sharing one OAuth grant (`gmail.readonly` +
`calendar.readonly`) with Calendar; that client item is since deleted, and Calendar
now runs in the mail core (argo `apps/mail-core`, §D6); the
refresh token sits in `/var/lib/argo/data/oauth-tokens.json`, the consent
screen is in "Testing", so it expires every 7 days (argo's own AGENTS.md blames
this for recurring 503s). Hermes reads Gmail through `argo-api`
(`skills/argo-api/SKILL.md`, `references/schedule.md`). Put back to the owner
with the two auth paths; the answer:

> IMAP + app password (Recommended)

**Gmail joins through the IMAP adapter with an app password** (2SV on the
Google account; `imap.gmail.com:993`, TLS; secret in 1Password). Argo's Gmail
routes are deleted once email-gateway serves the same reads; argo keeps
Calendar and its OAuth client. Hermes's `argo-api` skill is repointed to
email-gateway's `/api`. The Gmail REST API is closed for this chain.

Wave 5 prepared the argo half as a draft PR:
[jkrumm/argo#20](https://github.com/jkrumm/argo/pull/20) — deletes
`routes/gmail.ts` and the Gmail half of `clients/google.ts`, keeps Calendar +
OAuth, gate green (1038 tests). **Not merged** — merging is an owner gate tied
to email-gateway actually reading Gmail live, which needs the app password
(still pending as of this wave).

### D4 — Today's stored bodies

> Yeah we dont need to build any of this without downtime its only me so we can
> just pause and drop and recreate everything cleanly etc.

Downtime is acceptable and the store is disposable. The lean schema is built
fresh, not migrated: the migration wave stops the service, moves the old SQLite
file aside, creates the new schema and re-syncs from the providers. Nothing is
carried over by default. The Resend send log rebuilds from Resend history; the
one table that cannot be rebuilt is `submissions` (the record of suppressed
contact-form mail) — the migration wave imports it with a one-shot script
because it is cheap, and drops it if it is not. This relaxes "`master` is
deployable at every commit" for the **mail** surface only: the three public
send routes still have third-party callers and must work again the moment the
service is back.

### D5 — Send provider (2026-10-12, Wave 10)

Put to the owner with the options table in
[docs/decisions/send-provider.md](decisions/send-provider.md); Resend Pro was
the recommendation. The answers:

> Amazon SES eu-central-1

> 11 to 110 [sending domains within a year]

> Route it through the gateway but we mayb eneed to fill aissue or so on the
> shutterflow repo I will triage that than manualyl on my MAcBook

**App mail moves to Amazon SES in `eu-central-1`** behind a provider-neutral
send port; Resend stays configured as the fallback until each send route is
verified delivering through SES in prod, one route at a time. This amends D1:
the public door gains one route besides the send routes and `/health` — the
signed SNS event webhook SES posts delivery, bounce and complaint events to.
**Shutterflow stops calling Resend directly** and sends through the gateway;
its side is a Shutterflow issue the owner triages. The AWS account, SES
production access and every per-domain DNS change (DKIM CNAMEs, MAIL FROM)
stay owner gates.

**Amended 2026-10-12, same day**, after SES was proven end to end in prod:

> MOVE IT ALL AND REMOVE RESEND

Every template sends through SES now, and Resend is removed from the gateway
instead of staying as the fallback. Until SES grants production access, the
sandbox rejects mail to unverified recipients, so the FPP contact form's
confirmation to the visitor is not delivered (the route still returns 2xx;
the receiver copy to the owner arrives). Shutterflow keeps its own Resend key
until shutterflow#1 lands, so the Resend account itself stays until then.

The owner's direction for after the migration, verbatim:

> Awesome we will also end up with a perfect integration towards and back and
> forth with email gateway and great analytics and features as well as very
> useful ui for integration with SES and dropped all old stuff and over a
> super useful API to clients going through clef-eu

### D6 — The mail core: a full mirror on the mini (2026-12-02)

Put to the owner as the concept Report "Mail: one home, every account, an API agents can work with" (revision 2).
His answers, verbatim:

> generally in a good direction

> we dont need an mcp

> clean up both GMAIL and PRoton where soo much spam and junk accumulated already probably before we do our readmodel
> OR with that readmodel etc. and ongoingly better shield us against such

What they settle, replacing §Lean store and D1's reading side:

- **Full mirror in Postgres on the mini, no DuckDB.** Headers, bodies (text and HTML), folder and label membership
  and attachment metadata of every account, in database `mail` on the mini's declared Postgres. It reverses the
  2026-09-27 "lean" direction: read-through cannot answer a query over every message ("all mail about the credit,
  across 20 subjects and three years"), and Bridge has no full-text search worth the name. The provider stays the
  source of truth; the mirror is rebuilt by a sync. Raw source and attachment content are fetched on demand.
- **A second process, the mail core, on the mini (first in this repo's `apps/mail-core`, since moved to the argo repo); the send door stays on the VPS.** Fifteen years of mail do not
  sit in the container that answers unauthenticated requests from the internet. The core is a new server on
  basalt-server and the Elysia 2 candidate; the VPS app moved to the same candidate on 2026-12-09.
- **Identity per provider, labels as a set.** Gmail by X-GM-MSGID, Proton by Message-ID per account; a move or a
  label is a change in `locations` and `message_labels`, never a new row (closes the re-key-on-move gap of
  §Known gaps for the core).
- **No MCP.** REST with an OpenAPI file and the `mail` CLI; `/mcp` is gone from the VPS app.
- **Headers first, then bodies; the model reads only the last 30 days** until the triage row reads what the cleanup
  left (the filer's default after the owner's cleanup comment): the cleanup decides on cheap data, and the model
  never reads the junk.
- **Read-only in the first row.** Every route was GET, one bearer per consumer; writes came later with their own
  keys and an audit row: D7 adds trash and archive, D8 drafts, labels, flags and calendar events.

### D7 — Cleanup: the owner approves, the core carries it out (2026-12-02)

Row mail-cleanup, from the owner's comment on the concept ("clean up both GMAIL and Proton … and ongoingly better
shield us against such and the accumulation of that"). What it settles:

- **A report from the header mirror**, per sender and per List-Id, then `trash`, `unsubscribe` or `keep` per row.
  Trash, never delete; both providers keep Trash for 30 days.
- **The owner approves every batch.** A proposal freezes its preview (the message ids); only the caller named
  `session` can execute it, and only the VPS app holds that token, after the signed /app cookie. An API key, an agent
  included, can read, propose and nothing more. Until the mail surface moves to the mini (row mail-retire-vps), the
  VPS app forwards the owner's requests; the page lives in `client/`.
- **One-click unsubscribe only** (RFC 8058): an https POST, no mail. A mailto-only sender is listed, never mailed. The URL
  comes from a hostile message, so a host that resolves to a non-public address is not asked.
- **A rule per decided sender**: new mail is tiered noise without a model call; archiving on arrival is a per-rule
  switch and off by default (decision 4 of the concept).
- **Every provider write is audited** (`audit`: who, what, which message, the answer), one row per message.

**Amended 2026-12-05:** the Cleanup page and its approval moved to Argo, which reads the mail core. The VPS app no longer holds the session token or forwards Cleanup requests.

### D8 — Writes: drafts, labels, flags and events, behind write keys (2026-12-02)

Row mail-writes, from the owner's decision that agents may create and update drafts and labels but never send or delete.
Spike: `apps/mail-core/docs/spikes/mail-writes.md` in the argo repo.

- **A write key is a separate token.** `MAIL_CORE_WRITE_KEYS` names which entries of `MAIL_CORE_TOKENS` may write (and the
  owner's `session` always may); the default agent key stays read-only and gets 403 on every write route.
- **A draft is replaced, not edited in place, on Proton.** APPEND the new version, expunge the old in Drafts: Bridge
  leaves no copy in Trash. Gmail keeps the draft id through `drafts.update`. A key changes only the drafts it created
  (`drafts` table); the content is never stored here.
- **Labels in one namespace.** Gmail `gw/<name>`, Proton `Labels/gw-<name>`: Bridge refuses nested labels. The caller sends
  a name, never a path, so a write cannot reach the owner's own labels.
- **Events: create and change anywhere, delete only what the core made, never invite.** Agents' writes pass
  `sendUpdates=none`; only the owner's own call may ask Google to mail an attendee.
- **No send path.** No SMTP client and no Gmail send call; the draft is built by the core: its plain-text body plus a generated `text/html` alternative. The no-send test
  covers the new Gmail paths and bans an SMTP import.
- **One audit row per write**, failures included, ids and names only; the table is append-only (trigger).

### D9 — The VPS is the send door only (2026-12-09)

VPS is the send door only; mail sync, mail tables, mail API and Cleanup left it (concept decision 2).

## Constraints the design honours

- **Live callers.** `POST /fpp` (fpp-api and FPP v1, 7 s abort), `POST /fpp-daily-analytics`
  (fpp-analytics, 30 s), `POST /sy-serendipity` (Netlify, 10 s): paths, body
  schemas, `SECRET_KEY` bearer and the 2xx-on-suppress behaviour are frozen.
- **Env names** are wired in `vps/apps/email-gateway/compose.yml` and
  `.env.tpl`. The VPS reads `SECRET_KEY`, the receiver and sender addresses, `SES_*`,
  `ADMIN_PASSWORD`, `COOKIE_SECRET`, `MAIL_HOST`, `API_KEY`, `SY_SERENDIPITY_READ_KEY`,
  `SHUTTERFLOW_*`, `LLM_*`, `DECISION_*`, `OTEL_*`, `DATA_DIR`
  and `GIT_SHA`. `IMAP_*`, `GMAIL_*`, `ARGO_READ_KEY`, `MAIL_CORE_URL` and
  `MAIL_CORE_SESSION_TOKEN` are no longer read; unknown env values are ignored, so a
  container that still carries them boots. The deploy env drops them through a
  separate signal. `DATA_DIR=/data`, the store file is `mail.sqlite` (the old
  `email-gateway.sqlite` is untouched), `/health`.
- **Data that exists nowhere else**: `submissions`, the pre-SES send log rows
  (`provider='resend'`, `source`, `last_event`; kept as history) and Jev decisions.
  Migrations stay append-only (`src/db/mail-migrations.ts`, version 12 today).
- **Two containers, one SQLite** during every deploy — every queue needs a
  claim token and stale takeover.
- **Fail-open gate**: never 500 after delivery; DB errors on the submission
  path are logged, not thrown.

## Research facts this design relies on (2026-09-27)

| Fact                                                                                                                  | Source                         |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Elysia 1.4.30; `@elysia/static` 1.4.11 — `indexHTML` is not an SPA fallback (still so in 2.0.0-rc.0, read 2026-12-09) | elysia-static tests, issue #22 |
| Vite 8.3.1 (Rolldown); `@elysia/eden` 1.4.10; cookies in Elysia core, `@elysiajs/cookie` dead                         | npm, elysiajs.com              |
