import { X509Certificate } from 'node:crypto'
import { z } from 'zod'
import { normalizePem } from './utils/pem'
import { splitMailboxes } from './utils/mailboxes'

// Extra accounts beyond the first of each provider: slot 1 is the unsuffixed
// name (IMAP_USER, GMAIL_IMAP_USER), the further ones a _2, _3 (and for Proton
// _4) suffix: Bridge lists one address per alias of the account.
// Each Proton address has its own Bridge user and password (split mode); each
// Gmail account its own app password. A slot's two keys are required together.
const PROTON_SLOTS = [
  { user: 'IMAP_USER', password: 'IMAP_PASSWORD' },
  { user: 'IMAP_USER_2', password: 'IMAP_PASSWORD_2' },
  { user: 'IMAP_USER_3', password: 'IMAP_PASSWORD_3' },
  { user: 'IMAP_USER_4', password: 'IMAP_PASSWORD_4' },
] as const
const GMAIL_SLOTS = [
  { user: 'GMAIL_IMAP_USER', password: 'GMAIL_IMAP_APP_PASSWORD' },
  { user: 'GMAIL_IMAP_USER_2', password: 'GMAIL_IMAP_APP_PASSWORD_2' },
  { user: 'GMAIL_IMAP_USER_3', password: 'GMAIL_IMAP_APP_PASSWORD_3' },
] as const

// Shared by both IMAP accounts' superRefine checks below: every key in
// `keys` must be set once any one of them is, so a half-configured account
// (host but no password, user but no app password) fails fast at startup
// instead of connecting with an undefined credential.
function requireTogether<T extends Record<string, unknown>>(
  context: z.RefinementCtx,
  value: T,
  keys: readonly (keyof T & string)[],
  reason: string,
): void {
  for (const key of keys) {
    if (!value[key]) {
      context.addIssue({
        code: 'custom',
        path: [key],
        message: `${key} is required when ${reason}`,
      })
    }
  }
}

function requireNonEmptyMailboxList(context: z.RefinementCtx, key: string, value: string): void {
  if (splitMailboxes(value).length === 0) {
    context.addIssue({
      code: 'custom',
      path: [key],
      message: `${key} must name at least one mailbox`,
    })
  }
}

export const envSchema = z
  .object({
    SECRET_KEY: z.string().min(10, 'SECRET_KEY is required!'),
    RECEIVER_EMAIL: z.email('RECEIVER_EMAIL is required!'),
    SY_SERENDIPITY_RECEIVER_EMAIL: z.email('SY_SERENDIPITY_RECEIVER_EMAIL is required!'),
    SY_SERENDIPITY_FROM_EMAIL: z.string().optional(),
    // POST /jkrumm-contact is public (the personal site is static and cannot
    // hold SECRET_KEY): comma-separated allowed browser Origins. Unset -> the
    // route 404s. JKRUMM_CONTACT_FROM_EMAIL falls back to the default sender;
    // JKRUMM_CONTACT_RECEIVER_EMAIL falls back to RECEIVER_EMAIL.
    JKRUMM_CONTACT_ORIGINS: z.string().optional(),
    JKRUMM_CONTACT_FROM_EMAIL: z.string().optional(),
    JKRUMM_CONTACT_RECEIVER_EMAIL: z.email().optional(),
    PORT: z.coerce.number().default(3010),

    LLM_BASE_URL: z.string().optional(),
    LLM_API_KEY: z.string().optional(),
    LLM_MODEL: z.string().optional(),
    // Shadow decision lane ("Jev", historical name). `ue` (default) is IU's
    // native decision API (`pplx-decider-v1-27b`, through `@ai-sdk/typesafe-ai`:
    // POST <origin>/decisions/v1/systemone) via LLM_API_KEY, its origin taken
    // from LLM_BASE_URL unless
    // DECISION_BASE_URL overrides the whole decisions base; `openrouter` is the
    // OpenRouter Decisions API via OPENROUTER_API_KEY (use an OpenRouter model
    // id such as `cloudflare/clef` with it). Missing creds -> the lane is
    // disabled everywhere.
    DECISION_PROVIDER: z.enum(['ue', 'openrouter']).default('ue'),
    OPENROUTER_API_KEY: z.string().optional(),
    DECISION_BASE_URL: z.string().url().optional(),
    DECISION_MODEL: z.string().default('pplx-decider-v1-27b'),
    ADMIN_PASSWORD: z.string().optional(),
    // The mail core's tailnet door and the bearer it knows as the owner session (cleanup page, src/web/cleanup-proxy.ts).
    // Unset -> the page's data routes answer 503.
    MAIL_CORE_URL: z.url().optional(),
    MAIL_CORE_SESSION_TOKEN: z.string().min(32).optional(),
    // Signing secret for the /app session cookie. Falls back to
    // ADMIN_PASSWORD when unset or shorter than 12 chars (src/session.ts's
    // sessionSecret), so there is no new required secret and a weak override
    // can't become the signing key.
    COOKIE_SECRET: z.string().optional(),
    // When set, the mail surface (/app, /api) answers only on this hostname;
    // unset -> reachable on any Host. Dev and prod leave it unset until Wave 9.
    // An empty string must be a validation error, not a silent gate bypass.
    MAIL_HOST: z.string().min(1).optional(),
    // Amazon SES, the only send provider (src/providers/ses). Region, both
    // keys and the configuration set are required. Credentials are passed to
    // the client explicitly — no ambient AWS credential chain.
    // SES_SNS_TOPIC_ARN turns on the public POST /webhooks/ses event door
    // (needs SES_REGION to pin the SNS host); unset -> that path 404s.
    SES_REGION: z.string().min(1, 'SES_REGION is required!'),
    SES_ACCESS_KEY_ID: z.string().min(1, 'SES_ACCESS_KEY_ID is required!'),
    SES_SECRET_ACCESS_KEY: z.string().min(1, 'SES_SECRET_ACCESS_KEY is required!'),
    SES_CONFIGURATION_SET: z.string().min(1, 'SES_CONFIGURATION_SET is required!'),
    SES_SNS_TOPIC_ARN: z.string().optional(),

    // OpenTelemetry (src/index.ts starts basalt-server's telemetry): traces and trace-linked
    // logs to `<endpoint>/v1/traces` and `/v1/logs`. Unset endpoint -> nothing is exported
    // (dev, tests); spans and records are still built.
    // HEADERS is `key=value,key=value` (e.g. a bearer for a public ingest).
    OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
    OTEL_EXPORTER_OTLP_HEADERS: z.string().optional(),
    OTEL_SERVICE_NAME: z.string().default('email-gateway'),
    // `deployment.environment.name`: `prod` or `dev`. Unset -> prod under NODE_ENV=production
    // (the image), dev otherwise.
    APP_ENV: z.enum(['prod', 'dev']).optional(),
    NODE_ENV: z.string().optional(),
    // The full git sha baked in at image build (Dockerfile ARG, deploy.yml build_args).
    // `service.version` is its first seven characters, and /health reports it; unset in dev,
    // where no version is reported. The telemetry boot step refuses a prod start without a commit sha.
    GIT_SHA: z.string().optional(),

    // Directory for the SQLite database file. Defaults to ./data so local dev
    // doesn't need any setup; ops sets it to a mounted volume path in prod.
    DATA_DIR: z.string().default('./data'),
    // Bearer key for /api/*. Unset -> bearer calls to /api are refused (404
    // when ARGO_READ_KEY and ADMIN_PASSWORD are unset too).
    API_KEY: z.string().min(16).optional(),
    // Read-only bearer key for GET /sy-serendipity/requests (the SY Serendipity
    // admin panel). Opens nothing else: not /api, not the send routes. Unset ->
    // the route 404s.
    SY_SERENDIPITY_READ_KEY: z.string().min(32).optional(),
    // Argo's read-only bearer for GET /api/topics and GET /api/topics/:id.
    // Opens nothing else; unset -> only API_KEY and the session read them.
    ARGO_READ_KEY: z.string().min(32).optional(),
    // POST /shutterflow: Shutterflow's auth-code mails. Its own bearer, never
    // SECRET_KEY; unset -> the route 404s. FROM falls back to the default sender.
    SHUTTERFLOW_SECRET_KEY: z.string().min(32).optional(),
    SHUTTERFLOW_FROM_EMAIL: z.string().optional(),

    // IMAP ingest (Proton Mail Bridge). Unset host -> IMAP ingest disabled.
    IMAP_HOST: z.string().optional(),
    IMAP_PORT: z.coerce.number().int().min(1).max(65535).default(1143),
    IMAP_USER: z.string().optional(),
    IMAP_PASSWORD: z.string().optional(),
    IMAP_USER_2: z.string().optional(),
    IMAP_PASSWORD_2: z.string().optional(),
    IMAP_USER_3: z.string().optional(),
    IMAP_PASSWORD_3: z.string().optional(),
    IMAP_USER_4: z.string().optional(),
    IMAP_PASSWORD_4: z.string().optional(),
    // Comma-separated, or "*": discover what Bridge lists (src/sync/mailboxes.ts
    // drops Labels/*, All Mail, Starred, Drafts and Trash). Applies to every
    // Proton account.
    IMAP_MAILBOXES: z.string().default('*'),
    // A newly seen mailbox backfills only this many days of history; the head
    // pass is unaffected (src/sync/ingest.ts). Both providers.
    IMAP_BACKFILL_DAYS: z.coerce.number().int().min(1).default(365),
    // PEM of the server certificate to pin (literal "\n" sequences accepted so
    // it fits a one-line secret). Preferred over IMAP_TLS_INSECURE.
    IMAP_TLS_CERT: z.string().optional(),
    IMAP_TLS_INSECURE: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),

    // IMAP ingest (Gmail, imap.gmail.com over implicit TLS). Unset user ->
    // Gmail ingest disabled. The port is fixed (993) and the certificate is
    // not pinned (a public CA). The default "*" discovers Gmail's \All mailbox
    // by its special-use flag (the path is localized, never named here); an
    // explicit list is used as given.
    GMAIL_IMAP_USER: z.string().optional(),
    GMAIL_IMAP_APP_PASSWORD: z.string().optional(),
    GMAIL_IMAP_USER_2: z.string().optional(),
    GMAIL_IMAP_APP_PASSWORD_2: z.string().optional(),
    GMAIL_IMAP_USER_3: z.string().optional(),
    GMAIL_IMAP_APP_PASSWORD_3: z.string().optional(),
    GMAIL_IMAP_MAILBOXES: z.string().default('*'),
  })
  .superRefine((value, context) => {
    if (value.SES_SNS_TOPIC_ARN) {
      // arn:aws:sns:<region>:<account>:<topic> — the webhook pins the SNS
      // host to SES_REGION, so a topic in another region could never verify.
      const topicRegion = value.SES_SNS_TOPIC_ARN.split(':')[3]
      if (topicRegion !== value.SES_REGION) {
        context.addIssue({
          code: 'custom',
          path: ['SES_SNS_TOPIC_ARN'],
          message: 'SES_SNS_TOPIC_ARN must be a topic in SES_REGION',
        })
      }
    }

    // Slot 1 keeps its old rule (below: a host needs credentials, credentials
    // without a host just leave ingest off). A further address is always an
    // explicit ask, so a half-set one or one without a host fails fast.
    for (const slot of PROTON_SLOTS.slice(1)) {
      if (!value[slot.user] && !value[slot.password]) continue
      requireTogether(context, value, [slot.user, slot.password], `${slot.user} is configured`)
      if (!value.IMAP_HOST) {
        context.addIssue({
          code: 'custom',
          path: ['IMAP_HOST'],
          message: `IMAP_HOST is required when ${slot.user} is configured`,
        })
      }
    }

    if (value.IMAP_HOST) {
      requireTogether(context, value, ['IMAP_USER', 'IMAP_PASSWORD'], 'IMAP_HOST is set')
      if (value.IMAP_TLS_CERT) {
        try {
          // oxlint-disable-next-line no-new -- the constructor is the parse: it throws on a bad PEM
          new X509Certificate(normalizePem(value.IMAP_TLS_CERT))
        } catch {
          context.addIssue({
            code: 'custom',
            path: ['IMAP_TLS_CERT'],
            message: 'IMAP_TLS_CERT is not a valid PEM certificate',
          })
        }
      }
      requireNonEmptyMailboxList(context, 'IMAP_MAILBOXES', value.IMAP_MAILBOXES)
    }

    let gmailConfigured = false
    for (const slot of GMAIL_SLOTS) {
      if (!value[slot.user] && !value[slot.password]) continue
      gmailConfigured = true
      requireTogether(context, value, [slot.user, slot.password], 'Gmail IMAP is configured')
    }
    if (gmailConfigured) {
      requireNonEmptyMailboxList(context, 'GMAIL_IMAP_MAILBOXES', value.GMAIL_IMAP_MAILBOXES)
    }
  })

export function parseEnv(environment: Record<string, string | undefined> = process.env) {
  // Compose interpolates an unset `${VAR}` to "", which must read as unset —
  // otherwise optional vars with a min length crash-loop the container. The
  // one exception is MAIL_HOST: a present-but-empty value would read as unset
  // and silently disable the mail-surface host gate (src/host-gate.ts), which
  // is exactly the bypass the schema's min(1) cannot catch once the strip has
  // run, so it is checked against the raw env before the generic strip.
  if (environment.MAIL_HOST === '') {
    throw new Error('Invalid environment variables:\n  - MAIL_HOST: MAIL_HOST must not be empty')
  }

  const definedEnv = Object.fromEntries(
    Object.entries(environment).filter(([, value]) => value !== ''),
  )
  const result = envSchema.safeParse(definedEnv)

  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n')
    throw new Error(`Invalid environment variables:\n${issues}`)
  }

  return result.data
}

export const env = parseEnv()
