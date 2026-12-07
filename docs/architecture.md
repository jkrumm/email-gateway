# Architecture

The settled shape of email-gateway. `docs/vision.md` says where we want to go
in the owner's words; this file says how, and records the decisions taken with
the owner on 2026-09-27. Later waves follow this file; contradicting it means
going back to the owner. `README.md` documents what runs today.

## Principles

1. **Providers stay the source of truth.** Proton (through Bridge) and Gmail
   own the mail; Amazon SES owns what the gateway sends. The gateway reads through them live and persists only
   what they cannot give back: classifications, the send log, submissions,
   templates, job state. Wiping the store loses nothing a re-read cannot
   rebuild.
2. **One port, N adapters.** Every mailbox sits behind the same `MailProvider`
   interface. A new mailbox is a new adapter, not a new code path.
3. **One job table.** Everything asynchronous — classification, Jev, sends,
   sync ticks — is a persisted job with claim, backoff and a terminal state.
4. **One deployable.** Server, workers and the client ship as one container.
5. **`master` is production.** Every push deploys via RollHook; every commit
   keeps `/fpp`, `/fpp-daily-analytics` and `/sy-serendipity` working.

## Today, in one paragraph

Bun + Elysia on the VPS, public through Cloudflare Tunnel + Traefik, 256 MB.
Three bearer-guarded send routes render React Email templates through Amazon SES
(Resend until Wave 15). A 5-minute scheduler pulls the Proton `hello@` inbox (Bridge
on the homelab, tailnet IMAP, read-only, `BODY.PEEK`) into one `emails` table
with **full html/text bodies** and an FTS5 index over them. An LLM enriches
every row; Jev judges inbound rows and contact-form submissions in shadow mode
through a durable queue (`src/db/jev-queue.ts`). A zero-JS SSR admin at `/admin`
(Basic auth) and a bearer JSON API at `/api/*` read the store. Details:
`README.md`; the full code map that informed this design is summarised in
§Constraints.

## Target shape

```
                public hostname (tunnel)        tailnet hostname (DNS-only A record)
                        │                                   │
                  /fpp /sy-* /health                /app  /api  /health
                        └──────────────┬────────────────────┘
                                  Elysia (one process)
        ┌──────────────┬──────────────┼──────────────┬───────────────┐
   send routes     client (SPA)   agent API (REST)   job runner   sync/IDLE
        │                              │                     │              │
        └────────── MailProvider port ─┴──────── jobs ───────┴──────────────┘
                 │              │              │
           Proton/Bridge     Gmail          SES (send only)   SQLite (derived data only)
```

## Provider port

One interface, in `src/providers/port.ts`. Capabilities are declared, not
assumed: the Proton adapter reports what Bridge advertises at connect time.
Sending is a separate port (`SendProvider`, `src/providers/send-port.ts`) with
one implementation, SES (`src/providers/ses/send.ts`); there is no send-only
`MailProvider` any more.

```ts
interface MailProvider {
  readonly id: ProviderId // "proton" | "gmail"
  readonly account: string // hello@…, me@gmail.com
  capabilities(): Promise<Capabilities> // { list, read, search, flag, move, idle }
  listMailboxes(): Promise<Mailbox[]>
  list(mailbox: string, cursor: Cursor): Promise<Page<Envelope>> // newest first, bounded
  read(ref: MessageRef): Promise<Message> // headers + parsed body + attachment meta
  search(query: SearchQuery): Promise<MessageRef[]> // provider-side, may lag
  setFlags(ref: MessageRef, flags: FlagChange): Promise<void>
  move(ref: MessageRef, toMailbox: string): Promise<MessageRef>
  watch?(mailbox: string, onChange: () => void): Promise<Unsubscribe> // IDLE / push
}
```

- `MessageRef` is provider-specific and opaque to callers: `{mailbox, uidValidity, uid}` for
  IMAP, `{id}` for Gmail.
- **Identity across mailboxes.** IMAP UIDs are per mailbox; a Proton archive
  is a move to a new UID. The stable key stays what `src/sync/imap-sync.ts`
  derives today: sha256 of the RFC Message-ID (fallback: size + internal date +
  content hash), now scoped per **account**, not per mailbox, so one message
  has one row and N locations.
- **Proton adapter** = today's `src/sync/imap-port.ts` grown to the full port
  with imapflow: `messageFlagsAdd/Remove/Set`, `messageMove`, `search`, `idle`.
  Bridge (gluon) advertises `IMAP4rev1 UNSELECT UIDPLUS MOVE ID IDLE STARTTLS`
  and **no CONDSTORE/QRESYNC**, so incremental sync stays UID-window based;
  IDLE replaces most polling. Archive/Spam/Trash are real folders with
  special-use attributes; labels appear as `Labels/<name>` folders.
- **Gmail adapter** (Decision 3) is the same IMAP adapter with an app
  password: `imap.gmail.com:993` over TLS, `X-GM-MSGID`/`X-GM-THRID`/
  `X-GM-LABELS`, CONDSTORE and MOVE advertised post-auth — so the adapter
  detects capabilities per account rather than assuming Bridge's set. Labels
  are folders (`[Gmail]/…`), so a move is a label change.
- **Send provider.** SES is the only one (Wave 15 removed the Resend adapter
  and its history sync). It has no read-back: `send_log` status comes only from
  SES events posted to `POST /webhooks/ses`, and there is no `status()` or
  `reconcile_send_log` job. `send-registry.ts` is a lazy SES singleton.
- The read-only guarantee the README promises today becomes a **capability
  gate**: the client and the API expose flag/move actions only when the
  adapter and the decision in §Decisions allow them. Tests keep the fake
  adapters (`src/test/*`); nothing mocks modules.

## Lean store

Superseded for reading mail by D6: the mail core keeps a full mirror (`apps/mail-core/README.md`). The VPS app keeps
this store until row mail-retire-vps switches its mail surface off.

SQLite, WAL, `${DATA_DIR}/email-gateway.sqlite`, migrations append-only. Rows
keyed by the stable message key. What each table is allowed to hold:

| Table               | Holds                                                                                                                    | Rebuildable from provider? |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| `messages`          | key, account, direction, envelope (from, to, cc, subject, date, size, has_attachments), thread key, flags snapshot       | yes                        |
| `message_locations` | key → provider ref (mailbox, uidvalidity, uid / gmail id), last seen at                                                  | yes                        |
| `topics`            | one matter across threads: title, summary, rank, first/last date; messages point at it                                   | no (derived, costs tokens) |
| `message_refs`      | ids named by Message-ID / In-Reply-To / References, for providers without a thread id                                    | yes                        |
| `classifications`   | key → category, priority, action_required, summary, suggested_action, language, facts, model, plus the Jev columns       | no (derived, costs tokens) |
| `body_cache`        | key → html, text, fetched_at; bounded by row count and age, evicted LRU; the reading view's cache, never the truth       | yes                        |
| `send_log`          | one row per outbound send: template id, recipients, provider, provider message id, status/last event, requested by       | no                         |
| `submissions`       | unchanged: raw form JSON, LLM and Jev verdicts                                                                           | no                         |
| `templates`         | registered template id, name, preview props, last test-send                                                              | partly (code is the truth) |
| `jobs`              | see §Jobs                                                                                                                | n/a                        |
| `accounts`          | provider, address, mailbox list, cursor per mailbox, health (last success / error / warning), secrets **reference** only | yes                        |
| `messages_fts`      | FTS5 over subject, addresses, summary — **not** bodies                                                                   | yes                        |

- Body search runs through `provider.search()`; the FTS covers what the
  store owns. Bridge SEARCH works but lags its index by up to a minute for fresh
  mail; the API says so in the response.
- Today's `emails.html/text` columns and the FTS over `text` are the full
  mirror the vision rules out. What happens to them is Decision 4.
- Envelope metadata is a cache, not a mirror: it is what the inbox list needs
  to sort by "needs me" without an IMAP round trip per row.

## Jobs

`src/db/jev-queue.ts` already has the right semantics: atomic single-row claim
with a token, `complete`/`fail` guarded by that token, backoff
1m→5m→15m→1h→3h→6h→12h→24h, terminal `failed` after nine attempts, stale claims
taken over after 35 min (longer than the 30-min hang guard, so RollHook's
two-container overlap never double-runs). It generalises into one table:

```
jobs(id, kind, subject_key, status, attempts, next_attempt_at,
     claimed_at, claimed_by, payload_json, last_error, created_at, finished_at)
kind ∈ classify | jev_message | jev_submission | send | sync_tick | body_prefetch
status ∈ pending | done | failed        claimed_by = "<hostname>:<pid>"
```

- The enrichment queue (`email_enrichments.status/attempts/claimed_at`, no
  backoff, no token) and the in-memory `syncing`/`running` flags in
  `src/sync/index.ts`, `src/enrich/worker.ts`, `src/jev/worker.ts` all move
  onto it. A sync tick is a job with a lease, so two containers cannot sync at
  once.
- Sends are jobs: every send route validates, records `send_log` + a `send`
  job and answers without calling SES (`src/services/route-send.ts`). A stored
  job that is retried beats a synchronous provider call the visitor cannot
  retry. Sends and `sync_tick` each drain on their own lane (the queue claims oldest
  first), so neither waits behind a backlog of LLM jobs.
- No wall-clock ceilings on job handlers or LLM calls; their only liveness rule
  is the idle watchdog (`rules/agent-limits.md`). Research-gateway's
  `idle-watchdog.ts` is the pattern. A plain HTTP request is bounded: the SES
  client has request limits (`src/providers/send-registry.ts`).
- A kind registers `onTerminalFailure` to write a spent job into its own state;
  `send` marks its `send_log` row `failed`. The alert is the runner's
  `job.failed` event with `outcome=error` (vps observability, email-gateway).
- Boot reaps jobs claimed by this host's previous pid (audio-gateway's
  `hostname:pid` pattern); another host's claims expire by staleness.

## Known gaps (Wave 4/5 implementation vs. this design)

Accepted for now — no live caller depends on any of these paths yet (no
client until Wave 6, no MCP until Wave 8, and Gmail itself has no live
caller until the app password lands and Wave 5's own live-verification step
runs) — but real design work, not a bug fix, closes them. Flagged here so a
later wave doesn't rediscover them by surprise.

- **Message identity doesn't survive a mailbox move.** §Provider port's
  "Identity across mailboxes" design keys a message by its RFC Message-ID,
  scoped per account. `src/sync/ingest.ts` doesn't do that yet — envelope
  `list()` reports the Message-ID, which only threads mail
  (`src/db/threading.ts`) — so its message key is scoped per **mailbox**
  (`sha256(account:provider:mailbox:uidValidity:uid)`). A `POST
  /messages/:key/move` (`src/api/plugin.ts`) updates the location row
  correctly, but the _next_ sync tick still ingests the moved message under
  its new mailbox+uid as a brand-new key — a second `messages` row (and a
  second `classifications` row) for one physical email. Real fix: re-key by
  the Message-ID.
- **Backfill never resumes once "done."** `src/sync/ingest.ts` runs a
  one-page head pass every tick (always the newest page) plus a bounded
  backfill pass that walks backward once and then stops permanently. If a
  mailbox accumulates more new mail between two ticks than fits in one head
  page (`LIST_PAGE_LIMIT`, 500 messages — e.g. the container was down that
  long), the excess older backlog is never picked up: nothing ever resumes a
  finished backfill. Real fix: the head pass itself needs to walk backward
  adaptively (keep paging while it keeps finding unknown messages, stop at
  the first already-known one) instead of always being exactly one page.
- **A CONDSTORE modseq bookmark can advance before its page is durably
  ingested (Wave 5).** `src/providers/imap/provider.ts`'s fast path advances
  its process-local `modseqByMailbox` bookmark as soon as the IMAP FETCH
  succeeds, inside `list()` itself — before `src/sync/ingest.ts`'s
  `ingestPage()` has durably written that page to `mail.sqlite`. If
  `ingestPage()` throws (a DB write failure mid-page), the next tick's
  `changedSince` call starts from the already-advanced bookmark and silently
  skips exactly the messages that failed to persist — never retried. Same
  failure shape as the accepted "one item's enqueueClassify failure" gap
  next to it in `ingest.ts`, one layer lower. Real fix: `list()` returns a
  candidate bookmark alongside the page instead of committing it, and the
  caller (`ingestMailbox`) commits it only after `ingestPage()` succeeds —
  mirroring how the backfill cursor itself is only ever persisted post-ingest.
- **A CONDSTORE fast-path fetch has no upper bound on payload size (Wave
  5).** `src/providers/imap/adapter.ts`'s `makeListChangedSince` issues one
  `FETCH 1:* ... CHANGEDSINCE` and only truncates the _result_ client-side
  (`found.slice(0, limit)`) after everything has already been fetched,
  parsed and sorted — a mailbox that accumulated a very large changed set
  (a long-downtime backlog, a bulk label/flag operation) can pull the whole
  thing into memory in one round trip, unlike every other list path in this
  adapter, which is bounded per FETCH (`LIST_WINDOW`, `MAX_LIST_WINDOWS`).
  IMAP's CONDSTORE extension has no server-side LIMIT, so a real fix needs a
  windowed changedSince strategy (e.g. paging by UID range with `changedSince`
  applied per window), not a client-side slice.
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
- **A thread longer than 100 messages is summarized from its newest 100 and
  never re-caps past that (Wave 8).** `src/services/agent-api.ts`'s
  `getThreadSummary` fetches thread rows with `limit: 100` (the store's
  `MAX_LIST_LIMIT`) and always summarizes from that one page, so a thread
  longer than 100 messages is summarized from its newest 100 only — older
  messages never enter the prompt. Cache invalidation itself is no longer the
  bug (fixed in the same wave: the cache is keyed on the thread's newest
  message key, not the row count, so a thread under the cap is never
  permanently stale). Real fix for the cap itself: page the thread fully
  before the summary claims to cover the whole conversation.
- **`POST /api/sends` can send as the owner to any recipient, with no throttle
  (Wave 8).** Any bearer-key holder — and, once episode 2 wires the MCP tools,
  an LLM-driven agent — can send through the owner's SES identity to an
  arbitrary address with no rate limit and no recipient allowlist; a leaked
  bearer key today only grants mailbox read, this upgrades that to
  send-as-owner with no throttle. Real fix: a rate limit, a domain/recipient
  allowlist, or scoped bearer tiers before this door is exposed more widely.
- **`templateProps` has no per-template schema (Wave 8).** `src/emails/
  registry.ts`'s `renderTemplateElement` casts unchecked, and `POST /api/sends`
  is the first caller passing agent-supplied props straight through to a
  component. Real fix: a zod schema per `emailRegistry` entry, validated before
  the send job is enqueued.
- **`getThreadSummary`'s cache is neither atomic nor content-sensitive
  (Wave 8).** Its read-then-write isn't atomic, so two concurrent requests for
  the same uncached thread can both call the LLM (doubled spend, no correctness
  bug), and it invalidates only on the thread's newest message key changing —
  a re-sighted message whose content changed but which is not a new arrival
  (same key, same position) serves a stale cached summary indefinitely. Real
  fix: a per-thread guard (or an upsert keyed on a content hash) plus an
  invalidation signal the re-sight path bumps.
- **`enrich-email.ts`'s LLM prompt has the same unescaped-delimiter exposure
  Wave 8 fixed for its own two prompt builders (pre-existing, out of scope).**
  `src/enrich/enrich-email.ts` embeds `JSON.stringify(payload)` directly
  between its `<email>`/`</email>` delimiters, same as `draft-reply.ts`/
  `thread-summary.ts` before Wave 8's fix (`src/utils/prompt.ts`'s
  `serializeUntrusted`) — a subject or body containing a literal `</email>`
  could close the untrusted block early. Real fix: route `enrich-email.ts`
  through `serializeUntrusted` too; flagged here rather than fixed since the
  file predates this wave and touching it is out of Wave 8's scope.

## Client

Vite + React + basalt-ui 3 SPA in `client/`, built into `client/dist`, served by
the same Elysia process at `/app`. The `app` profile: `basalt()` from
`basalt-ui/vite` beside Tailwind 4, TanStack Router (file routes, the pathless
`_app` layout holds `AppShell` and the sign-in gate) + TanStack Query (named
definitions in `src/queries/`), Eden Treaty typed against the Elysia app, wired
by `createRouter` over `routerDefaults()` + `BasaltProvider`. The design record
is `client/DESIGN.md`; the shipped `basalt-*` rules and `basalt-ui lint` hold the rest.

- **Serving.** `@elysia/static` (1.4.12, the current scope; `@elysiajs/static`
  is the older alias) with `assets: 'client/dist'`, `prefix: '/app'`,
  `alwaysStatic: true`, plus an explicit `/app/*` catch-all returning
  `index.html` — the plugin's `indexHTML` only resolves directory indexes, not
  SPA routes. Hashed assets get long cache headers; `index.html` gets none.
- **Dev.** Vite dev server on its own `.test` port with `server.proxy['/api']`
  to the Elysia port; production is same-origin.
- **Auth.** The browser gets a session: `POST /app/login` with the owner
  password sets a signed, HttpOnly, `SameSite=Strict` cookie (Elysia core
  cookie, no plugin); mutations keep the same-origin check the SSR admin has.
  Agents keep the bearer. No token in `localStorage` — the app renders
  untrusted mail HTML (sandboxed iframe today, kept), so a JS-readable token is
  the wrong shape.
- **Pages, in order of replacement.** Inbox sorted by "needs me" → message
  view (live read through the port, body cache) → submissions → templates
  (preview, test-send, send log per template) → accounts/health. The SSR admin
  is deleted page by page; `/admin` redirects to `/app` once the last page is
  gone.

## Agent API

- **REST `/api/*`** stays the contract Hermes consumes (curl-based skills,
  bearer). It grows: `GET /api/messages?needs_me=1`, `GET /api/messages/:key`
  (live read), `GET /api/threads/:key`, `GET /api/search?q=` (provider search
  - FTS), `POST /api/messages/:key/flags`, `POST /api/messages/:key/move`,
    `POST /api/drafts` (a reply draft: text only until send-as-owner exists),
    `POST /api/sends` (template send, returns the job), `GET /api/jobs/:id`.
    Existing `/api/emails*` endpoints are kept as aliases until Hermes is
    switched, then removed.
- **MCP `/mcp`** (removed 2026-12-02, D6): was `@modelcontextprotocol/server` 2.0.0 via `createMcpHandler`
  exactly as `research-gateway/src/routes/mcp.ts` does (stateless per request,
  `responseMode: 'sse'`, bearer checked before the handler). Tools mirror the
  REST verbs: `search_mail`, `read_message`, `summarize_thread`, `needs_action`,
  `draft_reply`, `send_template`, `job_status`. Long calls are the exception
  here — reads are short — so `job_wait` exists only for sends.
- Both doors share one service layer; neither talks to SQLite or a provider
  directly.

## Deployment topology

Facts that bound the choice: the send routes must stay public (Vercel, Netlify
and the VPS analytics job call them); Bridge is on the homelab and exposes IMAP
on the tailnet only (no SMTP published — sending as the owner through Bridge
would need `1025` opened on the homelab); the VPS is "the mature always-running
stack" and audio-gateway already runs **tailnet-only on the VPS** through a
DNS-only A record to the VPS Tailscale IP; `/var/lib/email-gateway` has **no
backup** today; RollHook overlaps two containers per deploy.

| Option                                                                         | Pro                                                                                                                           | Con                                                                                                                                                          |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **A. One VPS container, two hostnames** (public send door + tailnet mail door) | One deployable, one SQLite, no homelab dependency added, mail surface never on a public hostname; the audio-gateway precedent | Mail data still lives on the VPS (encrypted disk, needs a backup either way); the app must refuse mail routes on the public Host                             |
| B. Reading side on the homelab, VPS as thin send relay                         | Mail data next to Bridge, off the VPS                                                                                         | Two services, two stores (send log on the VPS, classifications on the homelab), a second deploy path (homelab has no RollHook), Hermes/agents need two doors |

**Recommendation: A.** The split in the vision solves data residency at the
price of two of everything; the tailnet-only door on the VPS gets the security
property (no public hostname for personal mail) with one deployable. Revisit B
only if the mail store must leave the VPS.

Under A: Traefik router `email-gateway.<domain>` (tunnel) → only `/fpp*`,
`/sy-serendipity`, `/health`; router `mail.<domain>` (DNS-only A record →
Tailscale IP) → everything. The app additionally checks `Host` for the mail
surface. Secrets stay in `vps/apps/email-gateway/.env.tpl`; local dev moves from
Doppler to `secrets-run` + `.env.tpl` like the siblings. A nightly
`VACUUM INTO` + rsync of the SQLite file to the homelab closes the backup gap.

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
`calendar.readonly`, client in `op://common/google-oauth`) with Calendar; the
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
- **A second process, `apps/mail-core`, on the mini; the send door stays on the VPS.** Fifteen years of mail do not
  sit in the container that answers unauthenticated requests from the internet. The core is a new server on
  basalt-server and the Elysia 2 candidate; the VPS app keeps Elysia 1.4 until its own move.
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

### D8 — Writes: drafts, labels, flags and events, behind write keys (2026-12-02)

Row mail-writes, from the owner's decision that agents may create and update drafts and labels but never send or delete.
Spike: `docs/spikes/mail-writes.md`.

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

## Constraints the design honours

- **Live callers.** `POST /fpp` (fpp-api and FPP v1, 7 s abort), `POST /fpp-daily-analytics`
  (fpp-analytics, 30 s), `POST /sy-serendipity` (Netlify, 10 s): paths, body
  schemas, `SECRET_KEY` bearer and the 2xx-on-suppress behaviour are frozen.
- **Env names** are wired in `vps/apps/email-gateway/compose.yml` and
  `.env.tpl`; `DATA_DIR=/data`, file name `email-gateway.sqlite`, `/health`.
- **Data that exists nowhere else**: `submissions`, the pre-SES send log rows
  (`provider='resend'`, `source`, `last_event`; kept as history), classifications and Jev
  decisions. Migrations stay append-only (`user_version` 5 today).
- **IMAP**: STARTTLS, cert pinning (`IMAP_TLS_CERT`), `BODY.PEEK` for reads;
  the 256 MB container drives the 5 MB / 10 MB / 50-message / 500-per-run
  bounds.
- **Two containers, one SQLite** during every deploy — every queue needs a
  claim token and stale takeover.
- **Fail-open gate**: never 500 after delivery; DB errors on the submission
  path are logged, not thrown.

## Research facts this design relies on (2026-09-27)

| Fact                                                                                                       | Source                               |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Bridge 3.27.0; gluon capabilities `IMAP4rev1 UNSELECT UIDPLUS MOVE ID IDLE STARTTLS`, no CONDSTORE/QRESYNC | ProtonMail/gluon `session.go`        |
| Bridge SMTP is `1025`, STARTTLS, Bridge credentials; the homelab publishes IMAP only                       | `homelab/docs/proton-bridge.md`      |
| imapflow 2.0.8 (repo on 2.0.6): `messageFlagsSet/Add/Remove`, `messageMove`, `search`, `idle`              | imapflow.com                         |
| nodemailer 10.0.11, `tls.rejectUnauthorized:false` + `servername` for an IP host                           | nodemailer.com                       |
| Gmail scopes: `gmail.readonly/modify` restricted, `gmail.send` sensitive; Testing → 7-day refresh tokens   | developers.google.com/identity       |
| Gmail IMAP: app passwords need 2SV, revoked on password change; `X-GM-EXT-1` extensions                    | support.google.com/accounts          |
| Gmail API: `history.list` 404 on stale id → full sync; `users.watch` renew ≤ 7 days                        | developers.google.com/gmail          |
| `@googleapis/gmail` 22.0.1, maintenance mode, `engines.node >=22`, Bun unverified                          | npm                                  |
| Elysia 1.4.30; `@elysia/static` 1.4.11 — `indexHTML` is not an SPA fallback                                | elysia-static tests, issue #22       |
| Vite 8.3.1 (Rolldown); `@elysia/eden` 1.4.10; cookies in Elysia core, `@elysiajs/cookie` dead              | npm, elysiajs.com                    |
| MCP: research-gateway runs `@modelcontextprotocol/server` 2.0.0 `createMcpHandler`, SSE mode               | `research-gateway/src/routes/mcp.ts` |
