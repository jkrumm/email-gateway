import { describe, expect, test } from 'bun:test'
import { gmailImapConfigsFromEnv, imapConfigsFromEnv } from './config'

const base = {
  IMAP_HOST: 'bridge.example',
  IMAP_PORT: 1143,
  IMAP_USER: 'hello',
  IMAP_PASSWORD: 'secret',
  IMAP_USER_2: undefined,
  IMAP_PASSWORD_2: undefined,
  IMAP_USER_3: undefined,
  IMAP_PASSWORD_3: undefined,
  IMAP_USER_4: undefined,
  IMAP_PASSWORD_4: undefined,
  IMAP_MAILBOXES: 'INBOX,Spam',
  IMAP_TLS_CERT: undefined,
  IMAP_TLS_INSECURE: false,
}

describe('imapConfigsFromEnv', () => {
  test('no host -> disabled', () => {
    expect(imapConfigsFromEnv({ ...base, IMAP_HOST: undefined })).toEqual([])
  })

  test('missing credentials -> disabled (env validation rejects this earlier)', () => {
    expect(imapConfigsFromEnv({ ...base, IMAP_USER: undefined })).toEqual([])
    expect(imapConfigsFromEnv({ ...base, IMAP_PASSWORD: undefined })).toEqual([])
  })

  test('maps env to config and splits, trims and drops empty mailbox names', () => {
    expect(
      imapConfigsFromEnv({
        ...base,
        IMAP_PORT: 993,
        IMAP_MAILBOXES: ' INBOX , ,Spam,Archive/2026 ',
        IMAP_TLS_CERT: 'PEM',
        IMAP_TLS_INSECURE: true,
      }),
    ).toEqual([
      {
        host: 'bridge.example',
        port: 993,
        user: 'hello',
        password: 'secret',
        mailboxes: ['INBOX', 'Spam', 'Archive/2026'],
        tls: 'starttls',
        tlsCert: 'PEM',
        tlsInsecure: true,
      },
    ])
  })

  test('a second Bridge address is its own account on the same host and mailbox list', () => {
    const configs = imapConfigsFromEnv({
      ...base,
      IMAP_MAILBOXES: '*',
      IMAP_USER_2: 'second',
      IMAP_PASSWORD_2: 'secret-2',
    })
    expect(configs.map((config) => [config.host, config.user, config.password])).toEqual([
      ['bridge.example', 'hello', 'secret'],
      ['bridge.example', 'second', 'secret-2'],
    ])
    expect(configs.map((config) => config.mailboxes)).toEqual([['*'], ['*']])
  })

  test('slot 2 alone (slot 1 unset) still yields that account', () => {
    const configs = imapConfigsFromEnv({
      ...base,
      IMAP_USER: undefined,
      IMAP_PASSWORD: undefined,
      IMAP_USER_2: 'second',
      IMAP_PASSWORD_2: 'secret-2',
    })
    expect(configs.map((config) => config.user)).toEqual(['second'])
  })
})

const gmailBase = {
  GMAIL_IMAP_USER: 'me@gmail.com',
  GMAIL_IMAP_APP_PASSWORD: 'app-password',
  GMAIL_IMAP_USER_2: undefined,
  GMAIL_IMAP_APP_PASSWORD_2: undefined,
  GMAIL_IMAP_USER_3: undefined,
  GMAIL_IMAP_APP_PASSWORD_3: undefined,
  GMAIL_IMAP_MAILBOXES: 'INBOX',
}

describe('gmailImapConfigsFromEnv', () => {
  test('no user -> disabled', () => {
    expect(gmailImapConfigsFromEnv({ ...gmailBase, GMAIL_IMAP_USER: undefined })).toEqual([])
  })

  test('missing app password -> disabled (env validation rejects this earlier)', () => {
    expect(gmailImapConfigsFromEnv({ ...gmailBase, GMAIL_IMAP_APP_PASSWORD: undefined })).toEqual(
      [],
    )
  })

  test('maps to the fixed Gmail endpoint over implicit TLS and splits mailboxes', () => {
    expect(
      gmailImapConfigsFromEnv({
        ...gmailBase,
        GMAIL_IMAP_MAILBOXES: ' INBOX , ,[Gmail]/Spam ',
      }),
    ).toEqual([
      {
        host: 'imap.gmail.com',
        port: 993,
        user: 'me@gmail.com',
        password: 'app-password',
        mailboxes: ['INBOX', '[Gmail]/Spam'],
        tls: 'implicit',
        tlsInsecure: false,
      },
    ])
  })

  test('several Gmail accounts are each their own config', () => {
    const configs = gmailImapConfigsFromEnv({
      ...gmailBase,
      GMAIL_IMAP_USER_2: 'two@gmail.com',
      GMAIL_IMAP_APP_PASSWORD_2: 'pw-2',
      GMAIL_IMAP_USER_3: 'three@gmail.com',
      GMAIL_IMAP_APP_PASSWORD_3: 'pw-3',
    })
    expect(configs.map((config) => config.user)).toEqual([
      'me@gmail.com',
      'two@gmail.com',
      'three@gmail.com',
    ])
  })
})
