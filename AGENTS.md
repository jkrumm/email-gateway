# email-gateway — Agent Instructions

The send door for the owner's apps; the mail's home is the mail core, which lives in the argo repo's `apps/mail-core`, not here. The VPS app (`src/`, Bun + Elysia 2) is the public send door only: it sends app mail through Amazon SES (`/fpp`, `/fpp-daily-analytics`, `/sy-serendipity`, `/shutterflow`, `/jkrumm-contact`), gates contact forms with an LLM plus Jev in shadow mode (never `/fpp`: no model reads it), and serves the `/app` console and a bearer `/api` for send views. It holds no mail. Before editing the SPA in `client/`, Read [client/AGENTS.md](client/AGENTS.md) and [client/DESIGN.md](client/DESIGN.md).
**README.md is the contract** (endpoints, env vars, storage); this
file is what a dispatched agent needs before touching code.

| Doc                    | Holds                                                                 |
| ---------------------- | --------------------------------------------------------------------- |
| `README.md`            | Endpoints, env, spam gate, Jev queue, storage tables — first          |
| `docs/vision.md`       | Where this is going, in the owner's words                             |
| `docs/architecture.md` | The settled target: lean store, jobs, client, topology, **Decisions** |
| `docs/agent-api.md`    | The VPS app's `/api/*` send views, curl for every route               |
| `docs/waves/PLAN.md`   | The wave chain building it; exactly one wave is `active`              |

## Stack

Bun 1.5 · Elysia 2 · `bun:sqlite` (WAL, migrations by
`PRAGMA user_version`, append-only) ·
react-email 6 · `@aws-sdk/client-sesv2` 3.1176.0 (SES, the only send provider) · AI SDK 7 (`ai` 7.0.181; `@ai-sdk/openai-compatible` for the LLM; the shadow
lane "Jev" runs `pplx-decider-v1-27b` on IU's native decision API
(`POST <ue-origin>/decisions/v1/systemone`) through the official
`@ai-sdk/typesafe-ai` provider and `experimental_decide`) · OpenTelemetry through `basalt-server/telemetry` (no
`@opentelemetry/*` import; `src/telemetry/` adds the redaction) · a Vite 8 + React 19 + basalt-ui SPA in `client/`
(TanStack Router + Query, Eden Treaty typed against `src/app.ts`'s `App`) served
by Elysia at `/app` from `client/dist` · zod 4 · TypeScript strict,
`verbatimModuleSyntax`. The Dockerfile builds `client/dist`; the server runs `src/index.ts` directly.

`package.json` `overrides` holds `htmlparser2` 12 for the domutils advisories (needs domutils 4): `@react-email/render` > `html-to-text` and the client's `postcss-html` still ask for an older major. Drop it once both ask for 11 or newer.

## Validate

```bash
bun install --frozen-lockfile
bun run dev            # watch mode (secrets-run + .env.tpl — dev secrets, see Local dev)
bun run typecheck      # bun check for the server, then the client workspace
bun test               # bun test, preload src/test/setup.ts (in-memory DB, dummy env)
bun run build          # build the SPA into client/dist
bun run format:check   # bun fmt — the gate runs this, run `bun run format` before committing; factory plan rows (docs/plan/**/*.yaml) are not checked
bun run lint           # bun lint --config .oxlintrc.server.json --type-aware --deny-warnings (server lane) + basalt-ui lint (client lane: .oxlintrc.json)
bun run pins           # basalt-config pin compare (Bun and @types/bun, typescript)
make check             # the whole chain below; `make help` lists every target
```

Gate for every change: `/check` (format:check, dead-exports, typecheck, `bun test`),
then `/review` on code. `typecheck` now covers both the server and the client
workspace. Call Bun's own `bun fmt`, `bun lint` and `bun check` with `--no-script`: a bare `bun check` runs the `check` script, the whole gate.

The server pins `basalt-server` 4.5.0 and `basalt-config` 2.0.0. Its strict level is `package.json` `basaltServer.strict: true`; the two entries in `basaltServer.doctor.allow` hold `effect` and `no-unsafe-type-assertion` off with their reasons, and `basalt-server doctor .` prints the strict line. It takes its lifecycle, telemetry, lint preset and doctor (in `make check`). `elysia` and `@elysia/openapi` are the release candidate in basalt-server's `versions.json` (read it there, not here), `@elysia/static` and `@elysia/eden` the newest `rc` tag that clears the release-age hold, so the workspace holds one Elysia. Elysia 2 takes a route's options before its handler (`.get(path, { query }, handler)`), mounts no route for `openapi({ provider: null })` (`/api/openapi/json` is our own route), and answers HEAD only through `autoHead()` (`src/app.ts`); the migration notes are basalt-server's `MIGRATING.md`, "Elysia 2". Lint, format and tsconfig come from `basalt-config` (exact version in `devDependencies`; its `toolPins` holds the Bun and TypeScript versions): `.oxlintrc.server.json` extends the base and the basalt-server preset, the client lane keeps the basalt-ui preset, `oxfmt.config.ts` spreads its format keys (width 100), `tsconfig.json` extends `basalt-config/tsconfig.base.json`. Rules and tools change in basalt-config, not here; each check turned off for volume in `.oxlintrc.server.json` and `tsconfig.json` names its finding count. `bunfig.toml` exempts `basalt-config`, `basalt-server` and `basalt-ui` alone from the release-age hold.

`make check` is `bun install --frozen-lockfile && bun run pins && basalt-server doctor && bun run format:check && bun run lint && bun run dead-exports && bun run
typecheck && make test` (`make test`: `bun test --parallel=4`, so test files share no state; JUnit to `$FACTORY_JUNIT_DIR` if set). It does **not** cover the client bundle (`bun run
build`, built by the Dockerfile's client stage) or the React Email preview
(`bun run email`); neither runs in CI, since deploys have no test gate (§Deploy).

## Invariants that change a decision

Before changing a send route, the SES webhook, the job queue, a migration or the host gate, Read `docs/invariants.md` (each rule with its reason). The ones every change must hold:

- `POST /jkrumm-contact` is the one unauthenticated send route: never add a recipient the caller controls (open relay).
- Live callers (fpp-api, FPP v1, fpp-analytics, sy-serendipity) freeze the send routes' paths, body schemas and 2xx-on-suppressed (every send route answers 202). No route calls SES: it queues `send` jobs (`src/services/route-send.ts`). `/fpp` callers abort at 7 s: classifier deadline (5 s) plus the queue write stays under it.
- `/shutterflow` carries one-time codes: own bearer, `sensitiveSubject: true`, never log a body, a rendered mail or a code.
- Every push to `master` deploys, and two containers share one SQLite file during the overlap: queues go through `src/db/jobs.ts`.
- Migrations are append-only. Fail open on the submission path: the gate never 500s after delivery.
- SES is the only send provider; `POST /webhooks/ses` is signature-verified and is the only source of send status.
- Stored mail is redacted and kept 30 days, submissions and `send_log` 180 days. Memory is 256 MB in prod.

## Deploy

Every push to `master` ships: GitHub Actions
(`.github/workflows/deploy.yml`) calls RollHook (OIDC) for a zero-downtime
rolling update. There is no CI test gate, so `make check` is the only gate and
it must pass locally before pushing. `make deploy` only prints that CI owns the VPS. On a health-check failure during a
rollout RollHook rolls back to the previous container; to undo a change
deliberately, revert it on `master` and push. Traefik's active `/health` probe
stops routing to a draining instance the moment the container's Docker
HEALTHCHECK flips unhealthy (see §Verify & Monitor).

VPS container, `vps/apps/email-gateway/compose.yml` (image
`rollhook.jkrumm.com/email-gateway`, port 3010, `/var/lib/email-gateway:/data`,
Traefik host `email-gateway.<domain>` behind Cloudflare Tunnel, rate-limit +
security-headers middlewares). Secrets:
`vps/apps/email-gateway/.env.tpl` → `make email-gateway-env` (1Password). The process reads `SECRET_KEY`, the receiver and sender addresses, `SES_*`, `ADMIN_PASSWORD`, `COOKIE_SECRET`, `MAIL_HOST`, `API_KEY`, `SY_SERENDIPITY_READ_KEY`, `SHUTTERFLOW_*`, `LLM_*`, `DECISION_*`, `OTEL_*`, `DATA_DIR` and `GIT_SHA`. `IMAP_*`, `GMAIL_*`, `ARGO_READ_KEY`, `MAIL_CORE_URL` and `MAIL_CORE_SESSION_TOKEN` are no longer read. **No backup covers
`/var/lib/email-gateway` yet** — `scripts/backup.ts` (VACUUM INTO snapshot +
prune, warden's pattern) is unit-tested; `scripts/backup.sh` (container
discovery + the off-box rsync) has no test harness in this repo and needs a
manual dry-run before trusting it unattended. Neither is installed on the
VPS: the cron entry needs a tailnet ACL
grant (`tag:vps → tag:homelab tcp:22`) this repo cannot add on its own. See
`docs/vps-cutover.md` for the exact grant and cron entry.

## Verify & Monitor

- **Health URL (full):** `https://email-gateway.<your-domain>/health` — `GET`
  returns the lifecycle body `{"status":"ok","version":"<GIT_SHA>","reasons":[]}` (503 `draining` during a
  stop); public (Cloudflare Tunnel → Traefik), never lists real mail addresses. The host is a placeholder
  because this repo is public (`rules/security.md`).
- **Uptime Kuma monitor:** `EmailGateway - HTTP` — a keyword monitor on that URL in the Kuma `VPS` group;
  its keyword must be `"status":"ok"` (it was `{"ok":true}`).
- **OTel `service.name`:** `email-gateway` — traces and trace-linked logs (and basalt-server's `process.uptime`
  gauge) to the ClickStack collector, off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Resource:
  `service.namespace`, `deployment.environment.name` (`APP_ENV`, else `prod` under `NODE_ENV=production`),
  `service.version` (short `GIT_SHA`), `host.name`. Span and event names: README.md §Observability.
  Telemetry never carries an address, subject, body, auth code or message id (`src/telemetry/` drops sensitive
  keys and scrubs address-shaped text).
- `make verify` runs `verify-vps`: `rollhook verify email-gateway --sha <running sha>`, then the public `/health` must be
  `status ok` on that sha (`HEALTH_URL=<public-url>` overrides the probe URL). It needs `ROLLHOOK_URL` and a read
  `ROLLHOOK_TOKEN`. `make logs` stays on ssh (RollHook serves no logs of a healthy container); it prints the last lines, then exits.
- `make version` prints `.version` from `rollhook status email-gateway` (`make version-vps`).
  `project.yaml`: `deploy.mode make`, target `vps`, ship by push.

## Local dev

`.env.tpl` + `secrets-run` feeds `bun run dev` / `make dev`, matching the
siblings. Only the model keys (`op://common/anthropic`)
come from 1Password; the prod-only values (send secret, receiver
addresses, `/app` password, API key) are local placeholders, so the mini's
secrets cache never holds a key that sends real mail or opens the live `/app`.
Local sends never reach SES: the `SES_*` vars are dummy placeholders (they are required, so startup needs them), by design. The VPS app's `.env.tpl` carries no mail values;
the mail core reads every account on the mini itself.
`src/test/setup.ts` sets dummy required env and `DATA_DIR=":memory:"`, so
tests never need secrets.

## File map

Before changing a file under `src/`, Read `docs/file-map.md`: what each module holds, its entry points and where it is wired.

## Conventions

Deep modules, ports and adapters: route factories take their
dependencies as parameters; tests inject in-memory SQLite (`openDatabase(":memory:")`),
the fake send provider, `MockLanguageModelV4`, `fakeJevModel`. No
`mock.module`, no `spyOn`. Tests live next to the code as `*.test.ts` and build
Elysia apps from the factories, calling `app.handle(new Request(...))`. Dates
render in `Europe/Berlin`. Never add AI/tool attribution anywhere.

## Gotchas

Before adding a `score` question to the Jev lane, Read `docs/gotchas.md`: decision-1 under-scores urgent mail on score questions.
