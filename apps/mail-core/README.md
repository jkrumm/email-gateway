# mail core

Every mail account in one Postgres mirror on the mini, a read API and a `mail` CLI. The provider stays the source of
truth; the mirror can be rebuilt by a sync. The repo's root README.md covers the VPS app (send routes, SES).

## What it syncs

| Provider                                    | Folders                                                  | Identity               | Labels                         |
| ------------------------------------------- | -------------------------------------------------------- | ---------------------- | ------------------------------ |
| Proton (Bridge, one credential per address) | every folder, `Labels/*` included; not All Mail, Starred | Message-ID per account | the folders a message sits in  |
| Gmail (IMAP)                                | All Mail, Spam, Trash (by special-use)                   | X-GM-MSGID             | X-GM-LABELS plus Spam or Trash |
| Gmail (API)                                 | the whole mailbox, spam and trash included, no folders   | X-GM-MSGID (hex id)    | Gmail's label ids and names    |

A pass per account every `SYNC_INTERVAL_MS` (60 s): UID SEARCH per folder against the stored UIDs, headers of new
UIDs newest first (4,000 a pass), then bodies for the rest of a 45 s budget: only the classification window's while
the header backfill runs, every message after it. Gmail label and flag changes arrive by CONDSTORE. A message larger
than 25 MB keeps its headers and gets no stored body.

Mail of the last `CLASSIFY_WINDOW_DAYS` (30) is queued for triage at ingest; older mail is queued by the backfill (§Triage).
The rules (§Triage) run without a model; the model classifies the rest and files topics when `LLM_BASE_URL`,
`LLM_API_KEY` and `LLM_MODEL` are set. `LLM_WIRE` picks how the model is reached:

| `LLM_WIRE`                    | Call                                                                         | `LLM_BASE_URL`, `LLM_API_KEY`                                |
| ----------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `openai-compatible` (default) | OpenAI chat completions with a JSON schema; `LLM_EFFORT` is not sent         | the endpoint's `/v1` base and its key                        |
| `anthropic`                   | Anthropic Messages, structured output, header `x-agw-purpose: mail-classify` | the inference gateway's `/anthropic` origin and a door token |

The mini is to run the `anthropic` wire with Haiku at `LLM_EFFORT=low`. Its env comes from the host's env template, which
this repo does not hold; until that is switched it runs `openai-compatible`.

## Gmail through the API

When `GOOGLE_*` is set, the one Google account (`GOOGLE_ACCOUNT`, default the first Gmail IMAP user) is read through
the Gmail API instead of IMAP, from the owner's Personal-mode Google project. Consent happens once: open
`/oauth/google/init` on the mail door in a browser; Google returns to `/oauth/google/callback`, which checks that the
token's e-mail is the configured account (Gmail rules: `googlemail.com` equals `gmail.com`, dots and a `+tag` ignored) and stores the refresh token encrypted (AES-256-GCM, `GOOGLE_TOKEN_KEY`).
Scopes: `gmail.modify`, `calendar.events`, `calendar.calendarlist.readonly`, `openid`, `email`. Both paths are
public (no bearer); a one-shot state with PKCE guards the return.

| Step                | What                                                                                                                                                                                                                                                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First pass          | `history` cursor from `users.getProfile`, then `messages.list` (spam and trash included); ids go to `gmail_backlog` newest first                                                                                                                                                                                      |
| Every pass          | `history.list` from the stored id (new, label, deleted); then the backlog drains within 45 s: `messages.get` raw once per new message, `minimal` for relabels                                                                                                                                                         |
| History expired     | HTTP 404 on `history.list` clears the cursor: one full listing, vanished messages are marked gone, known ones are relabelled                                                                                                                                                                                          |
| Identity and labels | the API id is the hex of X-GM-MSGID, so rows are `gm:<decimal>` as over IMAP. Labels are Gmail's: system ids (`INBOX`, `CATEGORY_PROMOTIONS`, `UNREAD`) and user label names                                                                                                                                          |
| Quota               | every call is charged to the account's unit budget (`src/sync/gmail/budget.ts`): at most 4,000 of Google's 6,000 units a minute per user, where a listing page costs 5 and a message 20 (60 for its raw source), three messages in flight at once. A backlog drains over several passes instead of tripping the limit |
| Quota answer        | Google answers a per-user quota with 429 or 403 `rateLimitExceeded`: one request waits 1, 2, 4, 8 and 16 s and goes again; a pass still throttled ends `ok` with `lastError: rate_limited`, keeps what it stored, and rests five minutes (doubling by interval, up to eight) before the next one                      |
| Refused             | a refusal keeps its reason token in the error class (`forbidden:accessNotConfigured`), which the log, `/accounts` and the 502 detail name                                                                                                                                                                             |
| Bulk relabel        | a transport switch rebuilds every row's exact label set from one `messages.list` per label (5 units a page) instead of one `messages.get` per row                                                                                                                                                                     |
| Credential refused  | `invalid_grant` marks it invalid once: `/accounts` shows `reauth_required`, nothing retries, IMAP takes over if its app password is set. A new consent clears it                                                                                                                                                      |

Raw source and attachments of an API account are read with `messages.get` (attachments are cut from the source in MIME
order). The sync is read-only. The Gmail client has an allowlist of endpoints (the GETs, `messages.batchModify`,
`labels.create` and the three draft calls, §Writes), and `test/no-send.test.ts` fails when either of Gmail's send calls is
named anywhere in `src/`.

## Calendar

Live reads from Google Calendar with the same credential; nothing is stored. Titles, descriptions and locations are
written by other people, so the answer carries `untrusted: true`. Writes are in §Writes.

| Route                         | Answer                                                                                                                                                                  |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/calendar/calendars` | id, name, `primary`, `selected`, access role, time zone                                                                                                                 |
| `GET /api/calendar/events`    | `from`, `to` (a day is its start in UTC; default now and seven days on; at most 366 days), `calendars` (comma list, default the selected ones), `limit` (500, max 2000) |

Recurring events arrive as single events. 409 `reauth_required` when no credential works, 502 `provider_error` when Google fails; the detail names the class with Google's reason token (`forbidden (accessNotConfigured)`).

## API

Bearer on every route but `/health`; errors are problem documents. `openapi.json` is the contract.

| Route                                                | Answer                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                                        | `{status, version, reasons}`; `degraded` with `sync` when an account's last pass failed                                                                                                                                                                                                                                                                                                                         |
| `GET /accounts`                                      | per account: status (`reauth_required` when Google refused the credential, `ok` with `lastError: rate_limited` while a pass is throttled), `transport` (`gmail_api` or `imap`), backlog of Gmail ids not stored yet, last error class (a Google refusal names its reason: `forbidden:accessNotConfigured`), backfill timestamps, messages, stored bytes, bodies pending, per mailbox stored and provider counts |
| `GET /search`                                        | `q` (full text over subject, addresses, body; websearch syntax), `from`, `to`, `after`, `before`, `account`, `folder`, `label`, `hasAttachment`, `tier`, `topic`, `thread`, `limit`, `offset`                                                                                                                                                                                                                   |
| `GET /messages/:id`                                  | headers, labels, `body` (`untrusted: true`; `?html=true` adds the HTML), attachments, classification                                                                                                                                                                                                                                                                                                            |
| `GET /messages/:id/raw`                              | the RFC 822 source, fetched from the provider                                                                                                                                                                                                                                                                                                                                                                   |
| `GET /messages/:id/attachments`, `/:ordinal`         | the list (hash, text status, export status), and one attachment: from the cache, else once from the provider; `x-content-sha256` carries its hash                                                                                                                                                                                                                                                               |
| `GET /messages/:id/attachments/:ordinal/text`        | the text read from it (`untrusted: true`), or its `text_status`                                                                                                                                                                                                                                                                                                                                                 |
| `POST /messages/:id/attachments/:ordinal/export`     | hands the attachment to the documents inbox now (any age, any kind); `503` while `DOCUMENTS_DIR` is unset                                                                                                                                                                                                                                                                                                       |
| `GET /threads/:id`, `GET /topics`, `GET /topics/:id` | a thread or topic with its messages; a topic lists the accounts its messages are in                                                                                                                                                                                                                                                                                                                             |
| `GET /triage`                                        | how far the triage has got: queue, tiers, rules, labels, tokens used and still to come (§Triage)                                                                                                                                                                                                                                                                                                                |
| `POST /triage/backfill`                              | `{dryRun?}`: queues every live unclassified message; a write key                                                                                                                                                                                                                                                                                                                                                |
| `GET /digest`                                        | `days` (default 7): topics that need the owner, mail in no topic, new senders, counts per tier                                                                                                                                                                                                                                                                                                                  |

## Writes

On the mini, `make verify` includes `make verify-writes`: the dedicated `verify` key checks drafts and temporary INBOX label membership on Proton and Gmail, and an attendee-free event on Google Calendar. Empty label definitions may remain.

Drafts, labels, flags and calendar events, on the provider, behind a write key and an audit row. **Nothing here sends mail**:
no SMTP client, no Gmail send call; a draft is saved in the mailbox and the owner sends it from their own client. A
write needs a key named in `MAIL_CORE_WRITE_KEYS` (names from `MAIL_CORE_TOKENS`) or the owner's `session`; every other
key, the default agent key included, gets 403 on each route below. A malformed body answers 422 before the key is
checked, since validation runs first.

| Route                                              | Does                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /drafts`                                     | `{account?, replyTo?, to?, cc?, subject?, body}`: a new draft, or a reply to a mirrored message (`replyTo` is its id; the account, recipient, `Re:` subject, `In-Reply-To` and `References` come from it, and a Gmail reply goes into the message's thread). The body is plain text; the saved draft also carries a generated `text/html` alternative |
| `PUT /drafts/:id`                                  | `{to?, cc?, subject?, body}`: replaces the whole content. Gmail keeps the draft id; Proton saves the new version and removes the old (docs/spikes/mail-writes.md). `previousRemains: true` when the old version could not be removed                                                                                                                  |
| `POST /drafts/:id/discard`                         | removes the draft from the provider                                                                                                                                                                                                                                                                                                                   |
| `GET /drafts`, `GET /drafts/:id`                   | the drafts the core made (id, account, key, state, version); open to every token, content is never kept here                                                                                                                                                                                                                                          |
| `POST /messages/:id/labels`                        | `{add?, remove?}`: names `[a-z0-9-]{1,40}`; Proton `Labels/gw-<name>` (COPY in, expunge the copy out), Gmail `gw/<name>`, created on first use. `absent` lists removals the message did not carry                                                                                                                                                     |
| `POST /messages/:id/flags`                         | `{seen?, starred?}`                                                                                                                                                                                                                                                                                                                                   |
| `POST /api/calendar/events`                        | `{calendarId?, title, start, end, timeZone?, description?, location?, attendees?, sendUpdates?}` on any of the owner's calendars (default `primary`); a time is an RFC 3339 date-time, or a date for an all-day event                                                                                                                                 |
| `PATCH /api/calendar/events/:calendarId/:eventId`  | the same fields, all optional; any event                                                                                                                                                                                                                                                                                                              |
| `DELETE /api/calendar/events/:calendarId/:eventId` | only an event this core created (`calendar_events`); any other is 409 `not_ours` and no request leaves                                                                                                                                                                                                                                                |

**Whose.** A key updates and discards only the drafts it created (403 otherwise); `session` any. A write key labels
only inside `gw/` (the name is never a path) and cannot touch the owner's labels. A draft the owner sent or
deleted in their own client is marked discarded on the next update (409 `draft_gone`).

**Invitations.** Agents' calendar writes always send `sendUpdates=none`: asking for `all` or `externalOnly` is 403 unless the
call is `session`'s, so only the owner's own call can make Google mail an attendee.

**Audit.** One `audit` row per write, failures included: the key (`actor`), the action (`draft.create`, `draft.update`,
`draft.discard`, `label.add`, `label.remove`, `flag.set`, `event.create`, `event.update`, `event.delete`), the account and
message, and `detail.result` (`ok`, or the provider's error class, with Google's reason token after a colon when it named one). Ids and label names only; never a subject, address or
body. A trigger refuses `UPDATE` and `DELETE` on the table.

**Mirror.** A write does not touch the mirror: the next sync shows the label or the flag. A provider refusal is 502
`provider_error` with the error class; 409 `reauth_required` when Google's consent is gone; 409 `no_location` for a message
only in Trash or not synced.

## Cleanup

Senders and mailing lists ranked from the header mirror, trash and one-click unsubscribe on the owner's approval, and rules that keep a decided sender out of the inbox.

| Route                                                     | Who                | Answer                                                                                                                                                                                                                                                                  |
| --------------------------------------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /cleanup/report`                                     | every token        | `account`, `kind` (sender or list), `order` (count, size, last), `limit` (default 50, per account): messages, bytes, first and last date, unread share, the owner's last reply, the unsubscribe offer (`one_click`, `link`, `mailto`, `none`), three subjects, the rule |
| `GET /cleanup/new-senders`                                | every token        | the weekly view: list-like senders whose first mail is newer than `days` (default 7) and that have no rule                                                                                                                                                              |
| `POST /cleanup/proposals`                                 | every token        | `{account, kind, key, action}` (trash, unsubscribe, trash_unsubscribe) stores a batch with the preview frozen: the message ids, a sample, the count. 409 for a sender the owner keeps, 422 for a mailto-only sender, an own address or an empty one                     |
| `GET /cleanup/batches`, `GET /cleanup/batches/:id`        | every token        | proposals and their results                                                                                                                                                                                                                                             |
| `POST /cleanup/batches/:id/execute`, `.../dismiss`        | owner session only | execute answers 202 and runs in the background; poll the batch                                                                                                                                                                                                          |
| `GET /cleanup/rules`; `POST`, `PATCH /:id`, `DELETE /:id` | read: every token  | rules: trash, unsubscribe, trash_unsubscribe or keep, and the per-rule `archive` switch (off by default); changes are the owner session only                                                                                                                            |

**The owner gate.** A change that acts on the mailbox needs the caller named `session` in `MAIL_CORE_TOKENS`. Only the VPS app holds that token, and it forwards a request after it checked the owner's signed-in session. Every other key gets a 403 on those routes; without a `session` entry nobody can execute.

**What a batch does.** Trash moves exactly the frozen message ids that are still in a folder (from the real folder, not a `Labels/*` copy; Gmail from All Mail) to the provider's Trash on a connection of its own, in chunks of 500, and writes one `audit` row per message (`trash`, or `trash_failed` with a reason). A Gmail message the API alone knows (no `locations`, never seen over IMAP) is trashed through the API instead: `messages.batchModify` adds the `TRASH` label, up to 1000 ids a call, and the mirror gets `TRASH` in `provider_labels` and `message_labels`. Such a message counts as live until it carries `TRASH`, so the report lists it and a batch previews it like any other. Unsubscribe is one RFC 8058 POST (`List-Unsubscribe=One-Click`) to the https URL of the newest message that offers one: no redirect is followed, a host that resolves to a private, loopback, link-local or tailnet address is not asked, and a mailto target is listed in the report and never mailed. The core has no mail transport and no delete call (a test scans the source). A trash or unsubscribe batch writes a rule for its sender or list.

**Rules.** New mail from a ruled sender is stored with tier `noise` (model `rule:cleanup`) and never reaches the classifier. With a rule's `archive` switch on, the pass that ingested it moves it out of the inbox (Proton to Archive, Gmail drops the Inbox label; for a message only the API knows, `batchModify` removes `INBOX`), once per message (the `archive` audit row is the mark).

**Limits.** A batch holds at most 20,000 messages. A batch that was running when the process stopped is marked failed (`interrupted`); its moves are audited, and a new proposal skips what is already in Trash. The IMAP adapter (`src/write/imap-writer.ts`) is exercised against the providers, not in tests; the Gmail API leg (`src/write/mail-writer.ts`) runs in tests on a fake Google. **A Gmail account read only through the API** (no app password) needs the stored credential to carry `gmail.modify` (the consent asks for it); Google's refusal (`forbidden`) fails the batch with that reason and changes no label, and a new consent fixes it. The cleanup's only Gmail write is `messages.batchModify`; the rest of the client's writes are §Writes.

## Triage

Four tiers: **needs me** (a person or an institution expects action), **worth reading**, **records** (receipts,
statements, notices: kept and searchable, never surfaced) and **noise**. The rules decide first and cost nothing; the
model sees only the rest, once, with no tools, and its verdict is the cache (the `classifications` row).

**Rules** (`src/triage/rules.ts`, first match wins; the source of the verdict is `classifications.model = rule:<name>`):
the owner's cleanup rule for the sender or list (noise; `keep` skips the noise rules below); Spam folder or SPAM label
(noise); the owner's own mail (records); Gmail promotions, social and forums (noise); a direct mail from someone the owner
has written to (needs me; a plain `List-Unsubscribe` footer does not change that, but a List-Id, one-click unsubscribe, bulk precedence, Auto-Submitted or a Gmail promotions category still wins); `List-Id`, one-click unsubscribe or
`Precedence: bulk|list|junk` (noise); `Auto-Submitted` (auto-replied: noise, otherwise records); Gmail updates or a receipt
word in the subject (records); a plain `List-Unsubscribe` (noise, a kept list is worth reading); Gmail personal (worth
reading); three earlier mails of the sender that all got one tier, noise or records only (that tier). Precedence and
Auto-Submitted are stored from migration 0005 on; mail synced before has them null and is decided by the other signals.

**Queue.** Ingest queues new mail of the classification window; `mail triage backfill` (`POST /triage/backfill`, a write
key) queues every live message without a classification row, in chunks, and can be run again: the queue is the resume
state. The rules pass runs first on every pending row (`rules_checked_at`); the model takes only rows the rules left and
whose body is stored. `mail triage status --price-in <USD> --price-out <USD>` (dollars per million tokens) shows the queue,
what the rules and the model decided, the tokens used (`input_tokens`, `output_tokens`, topic calls included) and an
estimate of the calls ahead. The core does not know the model's price: a cost is the tokens times the rate.

**Labels.** A tier's label is written back as `gw/<name>` on Gmail and `Labels/gw-<name>` on Proton: `needs-me`,
`worth-reading`, `records`, `noise`, through the audited label path with the actor `triage`. `TRIAGE_LABELS` is one switch per
label (default `needs-me,records`; `none` turns the write-back off). Only mail of the last `TRIAGE_LABEL_DAYS` (90) and
never Spam is labelled; a changed tier removes the old label; a provider refusal is retried after 15 minutes times the
attempt, at most a day apart, and never written off (`label_error`; `mail triage status` counts the rows that failed five times).

**Topics** are matched by the sender's organisation over every account, so one matter in Proton and Gmail is one topic.

**Digest.** `mail digest [--days N]`: topics with mail in the window that needs the owner, needs-me mail that is in no
topic, new senders (first mail in the window; those that look like lists and never needed the owner are flagged `cleanup?`
for the cleanup page) and the count per tier.

## CLI

`mail search`, `read`, `raw`, `thread`, `topic`, `attachments`, `attachment`, `export`, `accounts`, `cleanup` (the report, `--new` for the weekly view), `propose`, `batches`, `digest`, `triage` (`status`; `backfill` needs a write key); the write verbs `draft` (`create`, `update`, `discard`, `list`, `show`; the body from `--body` or `--body-file`, `-` for stdin), `label` (`add`, `remove`), `flag` and `calendar` (`list`, `create`, `update`, `delete`), which need a write key; `mail <verb> --help`,
`--format json` on every verb. `mail attachment <id> --out <dir>` saves every file attachment of a message (`<id> <ordinal>` one;
`--text` prints the text read from it) and checks the bytes against the hash the core sent; `mail export <id> [<ordinal>]` files a PDF
into the documents inbox. `MAIL_URL` (default the loopback port) and `MAIL_TOKEN`, else the token reference in
`~/.mail-core/cli.env.tpl` resolved through `secrets-run`.

## Environment

| Variable                                                                              | Default                      | What                                                                                                   |
| ------------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| `DATABASE_URL`                                                                        | required                     | the launch script sets the socket URL of database `mail`                                               |
| `MAIL_CORE_TOKENS`                                                                    | required                     | `name:token` pairs, 32+ characters each; the entry named `session` is the owner's app (§Cleanup)       |
| `MAIL_CORE_WRITE_KEYS`                                                                | unset                        | comma list of names from `MAIL_CORE_TOKENS` that may write (§Writes); unset leaves every key read-only |
| `IMAP_HOST`, `IMAP_PORT`                                                              | unset, 1143                  | Bridge; unset skips Proton                                                                             |
| `IMAP_USER`, `IMAP_PASSWORD`, `IMAP_USER_<n>`, `IMAP_PASSWORD_<n>`                    |                              | one pair per Proton address, any number                                                                |
| `IMAP_TLS_INSECURE`, `IMAP_TLS_CERT`                                                  |                              | Bridge's self-signed certificate: accept it on the tailnet, or pin it (PEM)                            |
| `GMAIL_IMAP_USER`, `GMAIL_IMAP_APP_PASSWORD` (`_<n>`)                                 |                              | one pair per Gmail account                                                                             |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URL`, `GOOGLE_TOKEN_KEY` | unset                        | the OAuth client and the 32-byte base64 key for the stored token; all four or none                     |
| `GOOGLE_ACCOUNT`                                                                      | first Gmail IMAP user        | the Gmail address the consent must belong to; needs no app password                                    |
| `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`                                            | unset                        | classification and topics; unset leaves them off                                                       |
| `LLM_WIRE`                                                                            | `openai-compatible`          | or `anthropic`: how the model is called                                                                |
| `LLM_EFFORT`                                                                          | `low`                        | `anthropic` wire only: `none` (thinking off), `low`, `medium`, `high`                                  |
| `LLM_CONCURRENCY`                                                                     | 16                           | model calls in flight at once (1 to 64)                                                                |
| `SYNC_INTERVAL_MS`, `CLASSIFY_WINDOW_DAYS`                                            | 60000, 30                    |                                                                                                        |
| `TRIAGE_LABELS`, `TRIAGE_LABEL_DAYS`                                                  | `needs-me,records`, 90       | the tiers whose `gw/` label is written back (§Triage; `none` for off), and how old the mail may be     |
| `ATTACHMENT_CACHE_DIR`                                                                | `~/.mail-core/attachments`   | content-addressed attachment cache, `<aa>/<sha256>`                                                    |
| `DOCUMENTS_DIR`                                                                       | unset                        | the Dokumente share root; unset turns the documents export off                                         |
| `EXPORT_HORIZON_MONTHS`                                                               | 24                           | how far back the export reaches                                                                        |
| `HC_BIN`, `OCR_BIN`, `OCR_LANGUAGES`                                                  | `hc`, `ocrmypdf`, `deu+eng`  | the herdr core client the share is written through; OCRmyPDF (`off` disables)                          |
| `PORT`, `HOST`, `APP_ENV`, `GIT_SHA`                                                  | 7742, loopback, dev, unknown | `APP_ENV=prod` needs a commit sha                                                                      |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `HOST_LABEL`             | unset                        | telemetry through basalt-server                                                                        |

## Attachments

Bytes stay on the provider. A download is fetched once, hashed and kept in the cache (`ATTACHMENT_CACHE_DIR`); the hash is
recorded on the attachment. A background worker reads PDFs and plain text (newest first, a few a second at most, bytes not
kept): unpdf for the text layer, OCRmyPDF for pages without one when the binary is on the host (`brew install ocrmypdf`), else
the status is `scan` and the documents filer reads the exported PDF itself. The text and the file name join the full-text
index: `/search` finds a message by its body or by any attachment (each matched on its own, so `foo -bar` also returns a message whose body has `bar` when a PDF has `foo` but not `bar`), and shows the attachment's passage as the snippet.

**Documents inbox.** A non-inline PDF is a document when the triage called its message an invoice (tier not noise), or its
file name or the subject names a kind of document (invoice, statement, contract, tax letter, receipt, reminder, in German and
English). New mail goes continuously, mail of the last `EXPORT_HORIZON_MONTHS` as a bounded trickle (ten a turn), older mail on
request (`POST …/export`, `mail export`). Each lands in `Eingang/Mail/` of the share as `<date>-<sha8>-<name>` with a
`<name>.json` sidecar (gateway message key, account, Message-ID, subject, sender, date, attachment, sha256). The share is written
through `hc exec`, the way the finances inbox job does (a LaunchAgent cannot read or write the share itself): sidecar first, the
file last through a temporary name, never over an existing name. A hash is written once: a second identical attachment is
recorded as `duplicate` in `attachment_exports` and writes nothing. `GET /topics/:id` lists a topic's `documents` with their
hashes; `attachments_v` carries `sha256` and `export_status`. A failed write is retried with a backoff, five times.
A supplier's terms, cancellation notice or privacy page never goes there: an attachment whose file name holds `agb`, `terms`, `widerruf`,
`bedingungen`, `conditions`, `datenschutz`, `privacy` or `cancellation` (`isBoilerplateName`, `src/attachments/kinds.ts`) is recorded as
`skipped_boilerplate` with its hash and writes nothing, and the same bytes under any later name are skipped too. An export on
request (`POST …/export`, `mail export`) ignores the rule.

## SQL

Role `mail_read` reads `messages_v` (one row per live message with labels, classification and body text) and
`attachments_v`, nothing else.
