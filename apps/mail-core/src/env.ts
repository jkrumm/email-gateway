/**
 * The environment, parsed once by the entry file. Mail accounts are read from numbered variables: Proton addresses as
 * IMAP_USER / IMAP_PASSWORD, then IMAP_USER_2 / IMAP_PASSWORD_2 and on, with no upper bound (Bridge's split mode gives
 * one credential per address); Gmail as GMAIL_IMAP_USER / GMAIL_IMAP_APP_PASSWORD, likewise numbered.
 */
import { parseTokens, type NamedToken } from 'basalt-server/elysia'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { parseTokenKey } from './google/crypto.ts'
import { TIER_LABELS, TIERS, type Tier } from './triage/rules.ts'

export type AccountConfig = {
  readonly provider: 'proton' | 'gmail'
  readonly address: string
  /** Undefined for a Gmail account that is read through the API only (no app password). */
  readonly password: string | undefined
  readonly host: string
  readonly port: number
  /** 'starttls' for Bridge, 'implicit' for Gmail */
  readonly tls: 'starttls' | 'implicit'
  readonly tlsInsecure: boolean
  readonly tlsCert: string | undefined
}

export type GoogleConfig = {
  readonly clientId: string
  readonly clientSecret: string
  readonly redirectUrl: string
  /** AES-256 key for the stored refresh token. */
  readonly tokenKey: Buffer
  /** The Gmail address the consent must belong to, lowercase. */
  readonly account: string
}

const LLM_WIRES = ['openai-compatible', 'anthropic'] as const
const LLM_EFFORTS = ['none', 'low', 'medium', 'high'] as const

export type LlmConfig = {
  readonly wire: (typeof LLM_WIRES)[number]
  /** Thinking effort on the anthropic wire ('none' turns thinking off); the openai-compatible wire ignores it. */
  readonly effort: (typeof LLM_EFFORTS)[number]
  readonly baseUrl: string
  readonly apiKey: string
  readonly model: string
  /** Calls in flight at once. */
  readonly concurrency: number
}

export type Env = {
  readonly port: number
  readonly host: string
  readonly appEnv: 'prod' | 'dev'
  readonly version: string
  readonly databaseUrl: string
  readonly tokens: readonly NamedToken[]
  /** Names from the tokens that may write drafts, labels, flags and calendar events; every other key is read-only. */
  readonly writeKeys: ReadonlySet<string>
  readonly hostLabel: string | undefined
  readonly otlpEndpoint: string | undefined
  readonly otlpHeaders: string | undefined
  readonly accounts: readonly AccountConfig[]
  readonly google: GoogleConfig | undefined
  readonly llm: LlmConfig | undefined
  readonly syncIntervalMs: number
  readonly classifyWindowDays: number
  /** The tiers whose gw/ label is written back to the providers. */
  readonly triageLabels: ReadonlySet<Tier>
  /** Mail older than this many days is not labelled. */
  readonly triageLabelDays: number
  /** where attachment bytes are cached */
  readonly attachmentCacheDir: string
  /** the Dokumente share root; unset leaves the export to the documents inbox off */
  readonly documentsDir: string | undefined
  readonly exportHorizonMonths: number
  /** the herdr core's client, through which the share is written */
  readonly hcBin: string
  /** OCRmyPDF; undefined when OCR is off */
  readonly ocrBin: string | undefined
  readonly ocrLanguages: string
}

const flag = z
  .enum(['true', 'false', '1', '0'])
  .optional()
  .transform((value) => value === 'true' || value === '1')

const schema = z.object({
  PORT: z.coerce.number().int().min(0).max(65_535).default(7742),
  HOST: z.string().default('127.0.0.1'),
  APP_ENV: z.enum(['prod', 'dev']).default('dev'),
  GIT_SHA: z.string().default('unknown'),
  DATABASE_URL: z.string().min(1),
  MAIL_CORE_TOKENS: z.string().min(1),
  MAIL_CORE_WRITE_KEYS: z.string().optional(),
  HOST_LABEL: z.string().optional(),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
  OTEL_EXPORTER_OTLP_HEADERS: z.string().optional(),
  IMAP_HOST: z.string().optional(),
  IMAP_PORT: z.coerce.number().int().min(1).max(65_535).default(1143),
  IMAP_TLS_INSECURE: flag,
  IMAP_TLS_CERT: z.string().optional(),
  GMAIL_IMAP_HOST: z.string().default('imap.gmail.com'),
  GMAIL_IMAP_PORT: z.coerce.number().int().min(1).max(65_535).default(993),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_REDIRECT_URL: z.url().optional(),
  GOOGLE_TOKEN_KEY: z.string().optional(),
  GOOGLE_ACCOUNT: z.string().optional(),
  LLM_WIRE: z.enum(LLM_WIRES).default('openai-compatible'),
  LLM_EFFORT: z.enum(LLM_EFFORTS).default('low'),
  LLM_BASE_URL: z.url().optional(),
  LLM_API_KEY: z.string().optional(),
  LLM_MODEL: z.string().optional(),
  LLM_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(16),
  SYNC_INTERVAL_MS: z.coerce.number().int().min(5_000).default(60_000),
  CLASSIFY_WINDOW_DAYS: z.coerce.number().int().min(0).default(30),
  // One switch per label: the names listed are written back. 'none' turns the write-back off.
  TRIAGE_LABELS: z.string().default('needs-me,records'),
  TRIAGE_LABEL_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  ATTACHMENT_CACHE_DIR: z.string().optional(),
  DOCUMENTS_DIR: z.string().optional(),
  EXPORT_HORIZON_MONTHS: z.coerce.number().int().min(1).max(600).default(24),
  HC_BIN: z.string().default('hc'),
  OCR_BIN: z.string().default('ocrmypdf'),
  OCR_LANGUAGES: z.string().default('deu+eng'),
})

/** IMAP_USER, IMAP_USER_2, IMAP_USER_3, ...: the suffixes present, in order, with no cap. */
function numbered(source: Readonly<Record<string, string>>, userKey: string): string[] {
  const suffixes = Object.keys(source)
    .map((key) => (key === userKey ? 1 : new RegExp(`^${userKey}_(\\d+)$`).exec(key)?.[1]))
    .filter((value) => value !== undefined)
    .map(Number)
    .toSorted((a, b) => a - b)
  return [...new Set(suffixes)].map((n) => (n === 1 ? '' : `_${n}`))
}

function accountsFrom(
  source: Readonly<Record<string, string>>,
  parsed: z.infer<typeof schema>,
): AccountConfig[] {
  const accounts: AccountConfig[] = []
  if (parsed.IMAP_HOST) {
    for (const suffix of numbered(source, 'IMAP_USER')) {
      const address = source[`IMAP_USER${suffix}`]
      const password = source[`IMAP_PASSWORD${suffix}`]
      if (!address || !password)
        throw new Error(`IMAP_PASSWORD${suffix}: required with IMAP_USER${suffix}`)
      accounts.push({
        provider: 'proton',
        address,
        password,
        host: parsed.IMAP_HOST,
        port: parsed.IMAP_PORT,
        tls: 'starttls',
        tlsInsecure: parsed.IMAP_TLS_INSECURE,
        tlsCert: parsed.IMAP_TLS_CERT,
      })
    }
  }
  for (const suffix of numbered(source, 'GMAIL_IMAP_USER')) {
    const address = source[`GMAIL_IMAP_USER${suffix}`]
    const password = source[`GMAIL_IMAP_APP_PASSWORD${suffix}`]
    if (!address || !password) {
      throw new Error(`GMAIL_IMAP_APP_PASSWORD${suffix}: required with GMAIL_IMAP_USER${suffix}`)
    }
    accounts.push({
      provider: 'gmail',
      address,
      password,
      host: parsed.GMAIL_IMAP_HOST,
      port: parsed.GMAIL_IMAP_PORT,
      tls: 'implicit',
      tlsInsecure: false,
      tlsCert: undefined,
    })
  }
  return accounts
}

/**
 * The Google OAuth client and the one account it serves. All four of client id, secret, redirect URL and token key
 * turn it on; some of them alone is a mistake worth stopping the boot for. The account is GOOGLE_ACCOUNT, else the
 * first Gmail IMAP user.
 */
function googleFrom(
  parsed: z.infer<typeof schema>,
  accounts: readonly AccountConfig[],
): GoogleConfig | undefined {
  const named = {
    GOOGLE_CLIENT_ID: parsed.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: parsed.GOOGLE_CLIENT_SECRET,
    GOOGLE_REDIRECT_URL: parsed.GOOGLE_REDIRECT_URL,
    GOOGLE_TOKEN_KEY: parsed.GOOGLE_TOKEN_KEY,
  }
  const missing = Object.entries(named).filter(([, value]) => !value)
  if (missing.length === Object.keys(named).length) return undefined
  if (missing.length > 0) {
    throw new Error(
      `${missing.map(([key]) => key).join(', ')}: required with the other GOOGLE_ variables`,
    )
  }
  const account =
    parsed.GOOGLE_ACCOUNT?.toLowerCase() ??
    accounts.find((candidate) => candidate.provider === 'gmail')?.address.toLowerCase()
  if (!account) throw new Error('GOOGLE_ACCOUNT: required when no Gmail IMAP account is set')
  return {
    clientId: parsed.GOOGLE_CLIENT_ID!,
    clientSecret: parsed.GOOGLE_CLIENT_SECRET!,
    redirectUrl: parsed.GOOGLE_REDIRECT_URL!,
    tokenKey: parseTokenKey(parsed.GOOGLE_TOKEN_KEY!),
    account,
  }
}

/**
 * MAIL_CORE_WRITE_KEYS: comma-separated names of keys in MAIL_CORE_TOKENS that may write. A name with no token is a
 * mistake worth stopping the boot for: a typo would otherwise leave the writer silently read-only.
 */
function writeKeysFrom(
  value: string | undefined,
  tokens: readonly NamedToken[],
): ReadonlySet<string> {
  const names = (value ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '')
  const known = new Set(tokens.map((token) => token.name))
  const unknown = names.filter((name) => !known.has(name))
  if (unknown.length > 0) {
    throw new Error(
      `MAIL_CORE_WRITE_KEYS: ${unknown.length} name(s) have no entry in MAIL_CORE_TOKENS`,
    )
  }
  return new Set(names)
}

/** TRIAGE_LABELS: comma-separated label names (needs-me, worth-reading, records, noise), or 'none'. */
function triageLabelsFrom(value: string): ReadonlySet<Tier> {
  const names = value
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '' && name !== 'none')
  const tiers = new Set<Tier>()
  for (const name of names) {
    const tier = TIERS.find((candidate) => TIER_LABELS[candidate] === name)
    if (tier === undefined) throw new Error(`TRIAGE_LABELS: unknown label ${name}`)
    tiers.add(tier)
  }
  return tiers
}

function llmFrom(parsed: z.infer<typeof schema>): LlmConfig | undefined {
  const { LLM_BASE_URL: baseUrl, LLM_API_KEY: apiKey, LLM_MODEL: model } = parsed
  return baseUrl && apiKey && model
    ? {
        wire: parsed.LLM_WIRE,
        effort: parsed.LLM_EFFORT,
        baseUrl,
        apiKey,
        model,
        concurrency: parsed.LLM_CONCURRENCY,
      }
    : undefined
}

function apiOnlyGmail(address: string, parsed: z.infer<typeof schema>): AccountConfig {
  return {
    provider: 'gmail',
    address,
    password: undefined,
    host: parsed.GMAIL_IMAP_HOST,
    port: parsed.GMAIL_IMAP_PORT,
    tls: 'implicit',
    tlsInsecure: false,
    tlsCert: undefined,
  }
}

export function parseEnv(source: Readonly<Record<string, string | undefined>>): Env {
  // A variable set to nothing counts as unset, so its default applies.
  const set = Object.fromEntries(
    Object.entries(source).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== '',
    ),
  )
  const parsed = schema.safeParse(set)
  if (!parsed.success) {
    throw new Error(
      parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
    )
  }
  const env = parsed.data
  const tokens = parseTokens(env.MAIL_CORE_TOKENS, 'MAIL_CORE_TOKENS')
  const imapAccounts = accountsFrom(set, env)
  const google = googleFrom(env, imapAccounts)
  // The Google account is a Gmail account even when it has no app password: the API reads it.
  const accounts =
    google &&
    !imapAccounts.some((a) => a.provider === 'gmail' && a.address.toLowerCase() === google.account)
      ? [...imapAccounts, apiOnlyGmail(google.account, env)]
      : imapAccounts
  if (env.APP_ENV === 'prod' && !/^[0-9a-f]{7,40}$/.test(env.GIT_SHA)) {
    throw new Error('GIT_SHA: a commit sha is required with APP_ENV=prod')
  }
  return {
    port: env.PORT,
    host: env.HOST,
    appEnv: env.APP_ENV,
    version: env.GIT_SHA,
    databaseUrl: env.DATABASE_URL,
    tokens,
    writeKeys: writeKeysFrom(env.MAIL_CORE_WRITE_KEYS, tokens),
    hostLabel: env.HOST_LABEL,
    otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
    otlpHeaders: env.OTEL_EXPORTER_OTLP_HEADERS,
    accounts,
    google,
    llm: llmFrom(env),
    syncIntervalMs: env.SYNC_INTERVAL_MS,
    classifyWindowDays: env.CLASSIFY_WINDOW_DAYS,
    triageLabels: triageLabelsFrom(env.TRIAGE_LABELS),
    triageLabelDays: env.TRIAGE_LABEL_DAYS,
    attachmentCacheDir: cacheDir(env),
    documentsDir: env.DOCUMENTS_DIR,
    exportHorizonMonths: env.EXPORT_HORIZON_MONTHS,
    hcBin: env.HC_BIN,
    ocrBin: env.OCR_BIN === 'off' ? undefined : env.OCR_BIN,
    ocrLanguages: env.OCR_LANGUAGES,
  }
}

function cacheDir(env: z.infer<typeof schema>): string {
  return env.ATTACHMENT_CACHE_DIR ?? join(homedir(), '.mail-core', 'attachments')
}

export function accountId(account: Pick<AccountConfig, 'provider' | 'address'>): string {
  return `${account.provider}:${account.address.toLowerCase()}`
}
