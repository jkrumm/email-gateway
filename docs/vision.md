# Vision

**email-gateway is the send door for my apps, and the home of all my mail.** Every
mail my apps send (Amazon SES) goes out through one public send door on the VPS.
Every mailbox I own (Proton Mail, Gmail) is mirrored by one mail core on the mini,
which classifies and files it and serves it to Hermes, Argo and any other agent or app.

Renamed from `bun-email-api` on 2026-09-27 to match `research-gateway` and
`audio-gateway`. The name describes the target, not the current state.

## Where it stands

<!-- prettier-ignore -->
| Area | Today |
|-|-|
| Send | Amazon SES with React Email templates, one route per caller on the VPS: `/fpp`, `/fpp-daily-analytics`, `/sy-serendipity`, `/jkrumm-contact`, `/shutterflow` |
| Mail | The mail core on the mini (the argo repo's `apps/mail-core`): every Proton and Gmail account mirrored into Postgres, classified, filed and served by a read API, a cleanup API and the `mail` CLI. Argo reads it and serves the Cleanup page |
| Classify | LLM spam gate on contact forms and Jev in shadow mode on contact submissions, as a durable retried queue (VPS). Mail classification runs in the mail core |
| Store | SQLite (`bun:sqlite`) in a VPS volume: send log, submissions, templates, jobs. Mail lives in the mail core's Postgres |
| UI | React + basalt-ui SPA at `/app` (Templates, Submissions), signed session cookie login; `/admin` redirects to `/app` |
| API | `/api/*` on the VPS, behind a bearer token or the `/app` session cookie: sends, jobs, templates, submissions, send log, send stats, SES account and suppressions. Mail reads and writes go to the mail core's API |

## Target

**The providers stay the source of truth.** Proton (through Bridge) and Gmail own
the mail; Amazon SES owns what the send door sends. The mail core keeps a full
mirror on the mini, so a query over every message is one local read, and the
mirror is rebuilt by a sync. The send door keeps only what SES cannot give back:
the send log, submissions, templates and job state.

- **Two processes, two homes.** The VPS app serves the send routes, the SES
  webhook and the send console, and nothing else. The mail core on the mini holds
  the mail. The VPS app no longer touches Proton or Gmail.
- **Providers as ports.** Sending sits behind one send port with Amazon SES as the
  one implementation. Each mailbox sits behind the mail core's adapters; a new
  mailbox means a new adapter, not a new code path.
- **Durable jobs.** Sends and Jev submissions run as persisted jobs with claim,
  backoff and a terminal state. The Jev queue was the template.
- **Classification that earns attention.** The mail core sorts mail by "needs me"
  rather than by date and classifies the last 30 days first. On contact submissions
  the LLM spam gate and Jev stay side by side until Jev's agreement rate justifies
  promoting it.
- **Templates managed in the dashboard.** Templates can be previewed and
  test-sent from the UI, and every send is recorded against its template.
- **A real client.** A React + basalt-ui SPA built with Vite and served by the
  Elysia server itself, so it stays one deployable. It replaces the SSR admin.
- **Argo reads the mail core.** Argo serves the Cleanup page and its approval
  (D7); it reads mail from the core, not from the send door.
- **APIs for agents.** Agents send through the send door's API (`POST /api/sends`)
  and read and triage mail through the mail core's API and the `mail` CLI. There
  is no MCP.

## Decided 2026-09-27

The four open questions were settled with the owner; the verbatim answers and
what they bind are in [docs/architecture.md](architecture.md) §Decisions. Parts of
the answers were superseded on 2026-12-02 and 2026-12-09, as noted below.

- **Where it runs:** one VPS container, two hostnames. Superseded on 2026-12-09:
  the send door is the only thing on the VPS, and the mail surface moved to the mini.
- **Mirror or mail client:** flags and moves, no sending as the owner yet.
  Superseded on 2026-12-02 by the full mirror on the mini (D6).
- **Gmail access:** IMAP with an app password through the same adapter as
  Proton; argo's Gmail reads move to the mail core, argo keeps Calendar.
- **Today's stored mail:** disposable, rebuilt from the providers. The mail core
  now holds it.

## Decided 2026-12-02 and 2026-12-09

- **The mail is a full mirror on the mini** (D6): Postgres in database `mail`,
  a second process (the mail core, now in the argo repo), no MCP.
- **The owner approves cleanup; the core carries it out** (D7). Since 2026-12-05
  the approval is Argo's.
- **The VPS is the send door only** (D9, 2026-12-09): mail sync, mail tables, mail
  API and Cleanup left it (concept decision 2).
