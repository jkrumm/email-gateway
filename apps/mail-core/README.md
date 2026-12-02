# mail core

Every mail account in one Postgres mirror on the mini, a read API and a `mail` CLI. The provider stays the source of
truth; the mirror can be rebuilt by a sync. The repo's root README.md covers the VPS app (send routes, SES).

## What it syncs

| Provider                                    | Folders                                                  | Identity               | Labels                         |
| ------------------------------------------- | -------------------------------------------------------- | ---------------------- | ------------------------------ |
| Proton (Bridge, one credential per address) | every folder, `Labels/*` included; not All Mail, Starred | Message-ID per account | the folders a message sits in  |
| Gmail (IMAP)                                | All Mail, Spam, Trash (by special-use)                   | X-GM-MSGID             | X-GM-LABELS plus Spam or Trash |

A pass per account every `SYNC_INTERVAL_MS` (60 s): UID SEARCH per folder against the stored UIDs, headers of new
UIDs newest first (4,000 a pass), then bodies for the rest of a 45 s budget: only the classification window's while
the header backfill runs, every message after it. Gmail label and flag changes arrive by CONDSTORE. A message larger
than 25 MB keeps its headers and gets no stored body.

Mail of the last `CLASSIFY_WINDOW_DAYS` (30) is classified (category, tier, summary) and filed into topics when
`LLM_BASE_URL`, `LLM_API_KEY` and `LLM_MODEL` are set; older mail waits for the cleanup.

## API

Bearer on every route but `/health`; errors are problem documents. `openapi.json` is the contract.

| Route                                                | Answer                                                                                                                                                                                        |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                                        | `{status, version, reasons}`; `degraded` with `sync` when an account's last pass failed                                                                                                       |
| `GET /accounts`                                      | per account: status, last error class, backfill timestamps, messages, stored bytes, bodies pending, per mailbox stored and provider counts                                                    |
| `GET /search`                                        | `q` (full text over subject, addresses, body; websearch syntax), `from`, `to`, `after`, `before`, `account`, `folder`, `label`, `hasAttachment`, `tier`, `topic`, `thread`, `limit`, `offset` |
| `GET /messages/:id`                                  | headers, labels, `body` (`untrusted: true`; `?html=true` adds the HTML), attachments, classification                                                                                          |
| `GET /messages/:id/raw`                              | the RFC 822 source, fetched from the provider                                                                                                                                                 |
| `GET /messages/:id/attachments`, `/:ordinal`         | the list (hash, text status, export status), and one attachment: from the cache, else once from the provider; `x-content-sha256` carries its hash                                             |
| `GET /messages/:id/attachments/:ordinal/text`        | the text read from it (`untrusted: true`), or its `text_status`                                                                                                                               |
| `POST /messages/:id/attachments/:ordinal/export`     | hands the attachment to the documents inbox now (any age, any kind); `503` while `DOCUMENTS_DIR` is unset                                                                                     |
| `GET /threads/:id`, `GET /topics`, `GET /topics/:id` | a thread or topic with its messages                                                                                                                                                           |

## CLI

`mail search`, `read`, `raw`, `thread`, `topic`, `attachments`, `attachment`, `export`, `accounts`; `mail <verb> --help`,
`--format json` on every verb. `mail attachment <id> --out <dir>` saves every file attachment of a message (`<id> <ordinal>` one;
`--text` prints the text read from it) and checks the bytes against the hash the core sent; `mail export <id> [<ordinal>]` files a PDF
into the documents inbox. `MAIL_URL` (default the loopback port) and `MAIL_TOKEN`, else the token reference in
`~/.mail-core/cli.env.tpl` resolved through `secrets-run`.

## Environment

| Variable                                                                  | Default                      | What                                                                          |
| ------------------------------------------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------- |
| `DATABASE_URL`                                                            | required                     | the launch script sets the socket URL of database `mail`                      |
| `MAIL_CORE_TOKENS`                                                        | required                     | `name:token` pairs, 32+ characters each                                       |
| `IMAP_HOST`, `IMAP_PORT`                                                  | unset, 1143                  | Bridge; unset skips Proton                                                    |
| `IMAP_USER`, `IMAP_PASSWORD`, `IMAP_USER_<n>`, `IMAP_PASSWORD_<n>`        |                              | one pair per Proton address, any number                                       |
| `IMAP_TLS_INSECURE`, `IMAP_TLS_CERT`                                      |                              | Bridge's self-signed certificate: accept it on the tailnet, or pin it (PEM)   |
| `GMAIL_IMAP_USER`, `GMAIL_IMAP_APP_PASSWORD` (`_<n>`)                     |                              | one pair per Gmail account                                                    |
| `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`                                | unset                        | classification and topics; unset leaves them off                              |
| `SYNC_INTERVAL_MS`, `CLASSIFY_WINDOW_DAYS`                                | 60000, 30                    |                                                                               |
| `ATTACHMENT_CACHE_DIR`                                                    | `~/.mail-core/attachments`   | content-addressed attachment cache, `<aa>/<sha256>`                           |
| `DOCUMENTS_DIR`                                                           | unset                        | the Dokumente share root; unset turns the documents export off                |
| `EXPORT_HORIZON_MONTHS`                                                   | 24                           | how far back the export reaches                                               |
| `HC_BIN`, `OCR_BIN`, `OCR_LANGUAGES`                                      | `hc`, `ocrmypdf`, `deu+eng`  | the herdr core client the share is written through; OCRmyPDF (`off` disables) |
| `PORT`, `HOST`, `APP_ENV`, `GIT_SHA`                                      | 7742, loopback, dev, unknown | `APP_ENV=prod` needs a commit sha                                             |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `HOST_LABEL` | unset                        | telemetry through basalt-server                                               |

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

## SQL

Role `mail_read` reads `messages_v` (one row per live message with labels, classification and body text) and
`attachments_v`, nothing else.
