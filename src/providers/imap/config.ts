import { env } from '../../env'
import { splitMailboxes } from '../../utils/mailboxes'
import type { ImapConfig } from './adapter'

type ImapEnv = Pick<
  typeof env,
  | 'IMAP_HOST'
  | 'IMAP_PORT'
  | 'IMAP_USER'
  | 'IMAP_PASSWORD'
  | 'IMAP_USER_2'
  | 'IMAP_PASSWORD_2'
  | 'IMAP_USER_3'
  | 'IMAP_PASSWORD_3'
  | 'IMAP_USER_4'
  | 'IMAP_PASSWORD_4'
  | 'IMAP_MAILBOXES'
  | 'IMAP_TLS_CERT'
  | 'IMAP_TLS_INSECURE'
>

type GmailImapEnv = Pick<
  typeof env,
  | 'GMAIL_IMAP_USER'
  | 'GMAIL_IMAP_APP_PASSWORD'
  | 'GMAIL_IMAP_USER_2'
  | 'GMAIL_IMAP_APP_PASSWORD_2'
  | 'GMAIL_IMAP_USER_3'
  | 'GMAIL_IMAP_APP_PASSWORD_3'
  | 'GMAIL_IMAP_MAILBOXES'
>

// Gmail's IMAP endpoint is fixed: a public CA over implicit TLS (unlike
// Bridge's STARTTLS + optional pinned certificate).
const GMAIL_IMAP_HOST = 'imap.gmail.com'
const GMAIL_IMAP_PORT = 993

// One config per configured Proton address, in slot order (empty when IMAP
// ingest isn't configured). Bridge's split mode gives every address its own
// user and password on the same host. env.ts already rejected a half-set slot
// at startup.
export function imapConfigsFromEnv(source: ImapEnv = env): ImapConfig[] {
  const host = source.IMAP_HOST
  if (!host) return []

  const credentials = [
    [source.IMAP_USER, source.IMAP_PASSWORD],
    [source.IMAP_USER_2, source.IMAP_PASSWORD_2],
    [source.IMAP_USER_3, source.IMAP_PASSWORD_3],
    [source.IMAP_USER_4, source.IMAP_PASSWORD_4],
  ] as const

  return credentials.flatMap(([user, password]): ImapConfig[] => {
    if (!user || !password) return []
    return [
      {
        host,
        port: source.IMAP_PORT,
        user,
        password,
        mailboxes: splitMailboxes(source.IMAP_MAILBOXES),
        tls: 'starttls',
        tlsCert: source.IMAP_TLS_CERT,
        tlsInsecure: source.IMAP_TLS_INSECURE,
      },
    ]
  })
}

// One config per configured Gmail account, in slot order (empty when Gmail
// ingest isn't configured). Named per-account vars rather than a MAIL_ACCOUNTS
// JSON blob: they match the existing IMAP_* naming and keep 1Password
// templating (vps/apps/email-gateway/.env.tpl) one line per secret.
export function gmailImapConfigsFromEnv(source: GmailImapEnv = env): ImapConfig[] {
  const credentials = [
    [source.GMAIL_IMAP_USER, source.GMAIL_IMAP_APP_PASSWORD],
    [source.GMAIL_IMAP_USER_2, source.GMAIL_IMAP_APP_PASSWORD_2],
    [source.GMAIL_IMAP_USER_3, source.GMAIL_IMAP_APP_PASSWORD_3],
  ] as const

  return credentials.flatMap(([user, password]): ImapConfig[] => {
    if (!user || !password) return []
    return [
      {
        host: GMAIL_IMAP_HOST,
        port: GMAIL_IMAP_PORT,
        user,
        password,
        mailboxes: splitMailboxes(source.GMAIL_IMAP_MAILBOXES),
        tls: 'implicit',
        tlsInsecure: false,
      },
    ]
  })
}
