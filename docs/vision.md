# Vision

**email-gateway is the one door to all of my email.** Every mailbox I own
(Proton Mail, Gmail) and every mail my apps send (Amazon SES) sits behind one API
and one UI. It classifies what arrives, shows me what matters, and hands the
same data to Hermes and any other agent or app.

Renamed from `bun-email-api` on 2026-09-27 to match `research-gateway` and
`audio-gateway`. The name describes the target, not the current state.

## Where it stands

<!-- prettier-ignore -->
| Area | Today |
|-|-|
| Send | Amazon SES with React Email templates, one route per caller: `/fpp`, `/fpp-daily-analytics`, `/sy-serendipity`, `/jkrumm-contact`, `/shutterflow` |
| Receive | Read-only IMAP sync of Proton (`hello@`) through Proton Mail Bridge on the homelab over the tailnet |
| Classify | LLM spam gate on contact forms, LLM enrichment of inbound mail, Jev in shadow mode as a durable retried queue |
| Store | SQLite (`bun:sqlite`) in a VPS volume |
| UI | React + basalt-ui SPA at `/app`, signed session cookie login; `/admin` redirects to `/app` |
| API | `/api/*` behind a bearer token or the `/app` session cookie: messages, submissions, sends, stats, sync, SES account |

## Target

**The providers stay the source of truth.** Proton (through Bridge) and Gmail
own the mail. The gateway reads through them live and keeps only what they
don't have: classifications, the send log, templates and job state. There is
no full mirror. If the gateway's store is wiped, nothing is lost that a
re-read cannot rebuild.

- **Providers as ports.** Proton (Bridge IMAP/SMTP) and Gmail each
  sit behind one provider interface covering list, read, search, flag and
  move; sending is its own port with Amazon SES as the one implementation.
  A new mailbox means a new adapter, not a new code path.
- **A lean store.** Rows are keyed by provider message ID and hold only
  derived data: category, spam probability, importance, summary, and the
  model that decided it. Bodies stay with the provider, with at most a short
  cache for the reading view. That volume is small enough that SQLite is
  enough. Postgres earns its place only if another app has to query the data
  directly.
- **Durable jobs.** Classification, Jev and outbound sends run as persisted
  jobs with claim, backoff and a terminal state. The Jev queue already works
  this way, so it becomes the template.
- **Classification that earns attention.** The inbox sorts by "needs me"
  rather than by date. The LLM and Jev stay side by side until Jev's agreement
  rate justifies promoting it.
- **Templates managed in the dashboard.** Templates can be previewed and
  test-sent from the UI, and every send is recorded against its template.
- **A real client.** A React + basalt-ui SPA built with Vite and served by the
  Elysia server itself, so it stays one deployable. It replaces the SSR admin.
- **An API for agents.** Typed endpoints (and likely an MCP surface) for
  Hermes: search, read, summarize a thread, list what needs action, draft a
  reply.

## Decided 2026-09-27

The four open questions were settled with the owner; the verbatim answers and
what they bind are in [docs/architecture.md](architecture.md) §Decisions.

- **Where it runs:** one VPS container, two hostnames — the public tunnel door
  serves only the send routes, a tailnet-only door serves the mail surface.
- **Mirror or mail client:** flags and moves, no sending as the owner yet.
- **Gmail access:** IMAP with an app password through the same adapter as
  Proton; argo's Gmail reads move here, argo keeps Calendar.
- **Today's stored mail:** disposable — the lean store is built fresh, the old
  file is left aside for the owner to delete.
