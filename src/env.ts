import { z } from 'zod'

export const envSchema = z
  .object({
    // 32 characters or more: basalt-server's bearer() refuses a shorter token at boot.
    SECRET_KEY: z.string().min(32, 'SECRET_KEY must be at least 32 characters'),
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
    // Signing secret for the /app session cookie. Falls back to
    // ADMIN_PASSWORD when unset or shorter than 12 chars (src/session.ts's
    // sessionSecret), so there is no new required secret and a weak override
    // can't become the signing key.
    COOKIE_SECRET: z.string().optional(),
    // When set, the console and API (/app, /api) answer only on this hostname;
    // unset -> reachable on any Host. Dev leaves it unset.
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
    // Bearer key for /api/*, 32 characters or more: basalt-server's bearer() refuses a shorter token at boot.
    // Unset -> bearer calls to /api are refused (404 when ADMIN_PASSWORD is unset too).
    API_KEY: z.string().min(32).optional(),
    // Read-only bearer key for GET /sy-serendipity/requests (the SY Serendipity
    // admin panel). Opens nothing else: not /api, not the send routes. Unset ->
    // the route 404s.
    SY_SERENDIPITY_READ_KEY: z.string().min(32).optional(),
    // POST /shutterflow: Shutterflow's auth-code mails. Its own bearer, never
    // SECRET_KEY; unset -> the route 404s. FROM falls back to the default sender.
    SHUTTERFLOW_SECRET_KEY: z.string().min(32).optional(),
    SHUTTERFLOW_FROM_EMAIL: z.string().optional(),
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
  })

export function parseEnv(environment: Record<string, string | undefined> = process.env) {
  // Compose interpolates an unset `${VAR}` to "", which must read as unset —
  // otherwise optional vars with a min length crash-loop the container. The
  // one exception is MAIL_HOST: a present-but-empty value would read as unset
  // and silently disable the mail-surface host gate (src/host-gate.ts), which
  // is exactly the bypass the schema's min(1) cannot catch once the strip has
  // run, so it is checked against the raw env before the generic strip.
  if (environment['MAIL_HOST'] === '') {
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
