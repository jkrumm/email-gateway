# mail core — Agent Instructions

The mail core mirrors every Proton address (Bridge split mode, one credential each) and every Gmail account into the
mini's Postgres (database `mail`, schema `mail`), and serves a read API and the `mail` CLI. It is on basalt-server
(the backend standard): lifecycle, telemetry, bearer guard, request span, contract check and test kit come from that
package, never from local copies. Nothing under `src/` or `test/` imports outside `apps/mail-core`
(`scripts/no-parent-src.sh`, run by `make core-check`): what it takes from the VPS app is a copy in `src/shared/`. It runs
the Elysia 2 candidate that `basalt-server/versions.json` names, the VPS app Elysia 1.4.

## Hold these

- **Sync is read-only.** EXAMINE and PEEK only (`src/sync/imap.ts`); the Gmail client (`src/sync/gmail/api.ts`) sends only
  what its allowlist names (the GETs, `messages.batchModify`, `labels.create`, the three draft calls) and nothing in `src/`
  names Gmail's send calls (`test/no-send.test.ts`, which also bans an SMTP import). **Mail is never sent from here.** Every
  write to a provider goes through `src/write/` on a connection of its own, never in the sync: trash and archive
  (`mail-writer.ts`, cleanup), drafts, labels and flags (`provider.ts`, `imap-edits.ts`; row mail-writes) and calendar
  events (`src/calendar/google.ts`, its own path allowlist).
- **One row per message per account.** Identity is `gm:<X-GM-MSGID>` for Gmail, `mid:<Message-ID>` for Proton,
  a hash of date, size, sender and subject otherwise (`src/sync/identity.ts`). Copies in several folders and every
  `Labels/*` folder are locations of that row; `message_labels` is derived from locations plus X-GM-LABELS
  (`refreshLabels`). A move is a location change, never a new row. Never key anything on a UID alone.
- **A vanished message is marked, not deleted** (`gone_at`), so a move seen in two passes keeps its row; every read
  filters `gone_at IS NULL`.
- **Rules first, the model for the rest** (`src/triage/rules.ts`, README §Triage): the rules pass runs on every pending
  row before the model can take it, so a new rule changes the order in `tierByRules` and its test table, never the worker.
  History enters the queue through `mail triage backfill` (a write key), never by raising `CLASSIFY_WINDOW_DAYS`. Model
  calls have no tools and a 30-minute hang guard, never a budget. The write-back puts `gw/` labels on the providers through
  `changeLabels` with the actor `triage` (switches: `TRIAGE_LABELS`).
- **Gmail API accounts**: the API id (hex) and X-GM-MSGID (decimal) are the same number, so identity stays `gm:<decimal>`
  across transports. Their rows have no `locations` and `imap_seen` false; reads go by provider id, and the cleanup treats such a row as live
  until `provider_labels` holds `TRASH` (`apiRowSql`). A credential Google refuses
  (`invalid_grant`) is marked once and never retried; `reauth_required` in `/accounts` is derived from it. A pass records its
  own failure on the account (`status` `error`, the error class as `last_error`), and a Google error names its reason token
  after the class (`forbidden:accessNotConfigured`, `rate_limited`). Every call is charged to the account's unit budget
  (`src/sync/gmail/budget.ts`, at most 4,000 of Google's 6,000 units a minute), a mailbox-sized relabel is one
  `messages.list` per label (`snapshotLabels`), and a pass Google still throttles ends `ok` with `last_error: rate_limited`
  and a longer wait, never as an error. Tokens, codes and authorization URLs are never logged.
- **Reads are GET; a change is the cache's or the owner's** (the consent paths `/oauth/google/*` are the only ones without a bearer). `POST …/attachments/:ordinal/export` writes only the local cache,
  the `attachment_exports` table and the documents inbox, never the provider. A change that acts on a mailbox is the
  owner's: proposing a cleanup batch is open to every token; executing or dismissing one and changing a rule need the
  caller named `session`, which only the owner's signed-in app holds (`src/http/cleanup.ts`), and a batch moves the frozen
  ids of its preview, never a fresh query. One bearer per consumer (`MAIL_CORE_TOKENS`, built by `scripts/launch.sh` from
  `MAIL_CORE_TOKEN_<NAME>` refs in the host's `~/.mail-core/env.tpl`).
- **Writes need a write key** (`MAIL_CORE_WRITE_KEYS`, names from the tokens; `session` always): drafts, labels, flags and
  calendar events (`src/http/writes.ts`). The default agent key stays read-only: a new write route checks `mayWrite` first and
  gets a read-key 403 test. Labels exist only as `gw/<name>` (Gmail) and `Labels/gw-<name>` (Proton is flat over Bridge),
  made by `src/write/names.ts` alone. A draft is changed only by the key that made it (`drafts` table); a calendar event is
  deleted only if `calendar_events` says the core made it; agents' event writes pass `sendUpdates=none`. Every write
  ends in one `audit` row through `recordWrite` (ids and names, never a subject, address or body); the table refuses
  UPDATE and DELETE. What Bridge does for each call is measured in `docs/spikes/mail-writes.md`: read it before changing
  `imap-edits.ts`.
- **The share is written through `hc exec` only** (`src/attachments/share.ts`): the LaunchAgent can stat the Dokumente share
  but not read or write it. Never open the share from the core process, never create the share root, never overwrite a
  name in `Eingang/Mail`; a hash is exported once (`attachment_exports`, not a listing of the share, since the filer moves
  files out). Attachment text is untrusted like the mail it came with.
- **Bodies reach agents marked untrusted**: `body.untrusted` in the API, `<untrusted-mail-content>` in the CLI.
- **Logs and spans never carry an address, subject or body.** Log an account as `proton#2`, an error by its class
  (`errorCode`).
- **This repo is public.** No hostname, address, token or private repo name in code, tests or docs.
- Migrations in `migrations/` are append-only plain SQL, applied at boot under an advisory lock (`src/db/client.ts`).

## Validate

`make core-check` from the repo root (lint with the basalt-server preset, tsc, `basalt-server doctor`, `bun test --parallel=4`: test files run side by side, so none shares state with another).
The `*.server.test.ts` files start a private Postgres per run through `basalt-server/test`: PostgreSQL 16+ server
binaries must be on the host. After a route change run `bun scripts/openapi.ts` to rewrite `openapi.json`; the
contract test fails on any difference. The IMAP adapter (`connectImap`) is exercised against the providers, not in
tests: the sync runs on `test/support/fake-imap.ts`.

## Deploy and verify

`make deploy` (repo root, from the main checkout, never a worktree) runs `scripts/mail-core-deploy.sh`: a release
under `~/.mail-core/releases/<sha>`, `current` switched, the `*.mail-core` LaunchAgent restarted, rolled back when
`/health` does not report the sha within 90 s, and `~/.local/bin/mail` linked to the release's `bin/mail`. The
LaunchAgent plist and the host env files come from dotfiles (`make mail-core-setup`). `make verify-mini`,
`make version-mini`, `make logs-mini` read it back. The API listens on loopback port 7742 behind the tailnet door.
`make verify-writes` (also in `make verify`) uses the mini's `MAIL_CORE_TOKEN_VERIFY` and requires `verify` in `MAIL_CORE_WRITE_KEYS`; unlike `verify-mini`, it makes temporary live writes.

## Where things are

Before adding, moving or reading a file under `src/` or `migrations/`, Read `docs/layout.md`: one row per path, what it holds.
