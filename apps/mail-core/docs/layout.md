# mail core — where things are

<!-- marker: mail-core-layout-7431 -->

Moved verbatim from `apps/mail-core/AGENTS.md` (§Where things are) so the nested file stays under its 8,000-byte budget.
Read it before adding or moving a file under `src/` or `migrations/`.

## Where things are

| Path               | Holds                                                                                                                                                                                                                         |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/index.ts`     | boot order: env, telemetry, migrate, compose, listen, schedules; the drain                                                                                                                                                    |
| `src/sync/`        | IMAP port and adapter, folder choice, per-account pass, ingest, bodies, the loop; `gmail/` the API client, message mapping and pass                                                                                           |
| `src/google/`      | OAuth (consent, token store, refresh), token encryption, the errors the Google adapters throw                                                                                                                                 |
| `src/calendar/`    | the Calendar adapter: reads, and event create, update and delete behind a path allowlist                                                                                                                                      |
| `src/classify/`    | the model port (prompts in `src/shared/`) and the queue loop                                                                                                                                                                  |
| `src/shared/`      | prompts, schemas and pure helpers copied from the VPS app: importance, sender organisation, message ids, addresses, PEM                                                                                                       |
| `src/triage/`      | the rules, the rules pass, the backfill, the label write-back, the status and the digest                                                                                                                                      |
| `src/read/`        | the read queries and the live provider fetch (raw source, attachments)                                                                                                                                                        |
| `src/attachments/` | the blob cache, text and OCR, the text worker, document rules and export, the share writer                                                                                                                                    |
| `src/cleanup/`     | report, rules, batches, execution, the one-click unsubscribe, the archive sweep                                                                                                                                               |
| `src/write/`       | cleanup moves (`mail-writer.ts`, `imap-writer.ts`); drafts, labels, flags (`drafts.ts`, `labels.ts`, `provider.ts`, `imap-edits.ts`, `names.ts`, `mime.ts`, `html.ts`: a draft's HTML part from its text); events; `audit.ts` |
| `src/http/`        | routes with `t` schemas per status, problem documents, the OpenAPI route                                                                                                                                                      |
| `src/cli/`         | the `mail` CLI over the API                                                                                                                                                                                                   |
| `migrations/`      | the schema, the `messages_v` / `attachments_v` views granted to `mail_read`                                                                                                                                                   |
