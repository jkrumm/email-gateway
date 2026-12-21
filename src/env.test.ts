import { describe, expect, test } from 'bun:test'
import { envSchema, parseEnv } from './env'

const base = {
  SECRET_KEY: '0123456789-0123456789-0123456789',
  RECEIVER_EMAIL: 'me@example.com',
  SES_REGION: 'eu-central-1',
  SES_ACCESS_KEY_ID: 'id',
  SES_SECRET_ACCESS_KEY: 'secret',
  SES_CONFIGURATION_SET: 'events',
  SY_SERENDIPITY_RECEIVER_EMAIL: 'sy@example.com',
}

describe('values of the retired mail sync', () => {
  test('are ignored, so an environment that still carries them boots', () => {
    const parsed = envSchema.parse({
      ...base,
      IMAP_HOST: 'bridge',
      IMAP_USER: 'u',
      GMAIL_IMAP_USER: 'g',
      ARGO_READ_KEY: 'x'.repeat(32),
      MAIL_CORE_URL: 'https://core.example.com',
    })

    expect(parsed).not.toHaveProperty('IMAP_HOST')
    expect(parsed).not.toHaveProperty('GMAIL_IMAP_USER')
    expect(parsed).not.toHaveProperty('ARGO_READ_KEY')
    expect(parsed).not.toHaveProperty('MAIL_CORE_URL')
  })
})

describe('MAIL_HOST validation', () => {
  test('unset is allowed, but an empty string is not', () => {
    expect(envSchema.safeParse(base).success).toBe(true)

    const empty = envSchema.safeParse({ ...base, MAIL_HOST: '' })
    expect(empty.success).toBe(false)
    expect(empty.error?.issues.map((issue) => issue.path.join('.'))).toEqual(['MAIL_HOST'])
  })

  test('parseEnv fails a present-but-empty MAIL_HOST, yet an absent one is unset', () => {
    // The schema's min(1) alone is not enough: parseEnv strips "" to unset
    // before parsing, so this is the guard that actually fires on the raw env.
    expect(() => parseEnv({ ...base, MAIL_HOST: '' })).toThrow('MAIL_HOST must not be empty')
    expect(parseEnv(base).MAIL_HOST).toBeUndefined()
  })
})

describe('SY_SERENDIPITY_READ_KEY', () => {
  test('is optional, but must be at least 32 chars when set', () => {
    expect(envSchema.parse(base).SY_SERENDIPITY_READ_KEY).toBeUndefined()
    expect(envSchema.safeParse({ ...base, SY_SERENDIPITY_READ_KEY: 'short' }).success).toBe(false)
    expect(envSchema.safeParse({ ...base, SY_SERENDIPITY_READ_KEY: 'k'.repeat(32) }).success).toBe(
      true,
    )
  })
})

describe('SES env validation', () => {
  test('region, both keys and the configuration set are required', () => {
    for (const key of [
      'SES_REGION',
      'SES_ACCESS_KEY_ID',
      'SES_SECRET_ACCESS_KEY',
      'SES_CONFIGURATION_SET',
    ] as const) {
      const result = envSchema.safeParse({ ...base, [key]: undefined })

      expect(result.success).toBe(false)
      expect(result.error?.issues[0]?.path).toEqual([key])
    }
    expect(() => parseEnv({ ...base, SES_REGION: '' })).toThrow('SES_REGION')
  })

  test('the topic ARN is optional', () => {
    expect(envSchema.parse(base).SES_SNS_TOPIC_ARN).toBeUndefined()
  })

  test('a topic ARN in SES_REGION parses', () => {
    expect(
      envSchema.safeParse({
        ...base,
        SES_SNS_TOPIC_ARN: 'arn:aws:sns:eu-central-1:111122223333:ses-events',
      }).success,
    ).toBe(true)
  })

  test('a topic ARN in another region than SES_REGION fails startup', () => {
    const result = envSchema.safeParse({
      ...base,
      SES_SNS_TOPIC_ARN: 'arn:aws:sns:us-east-1:111122223333:ses-events',
    })

    expect(result.success).toBe(false)
    expect(result.error?.issues[0]?.path).toEqual(['SES_SNS_TOPIC_ARN'])
  })
})

describe('OTEL env validation', () => {
  test('unset: the exporter is off and the service name defaults', () => {
    const parsed = envSchema.parse(base)
    expect(parsed.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined()
    expect(parsed.OTEL_SERVICE_NAME).toBe('email-gateway')
  })

  test('the endpoint must be a URL', () => {
    expect(
      envSchema.parse({
        ...base,
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4319',
      }).OTEL_EXPORTER_OTLP_ENDPOINT,
    ).toBe('http://collector:4319')
    expect(envSchema.safeParse({ ...base, OTEL_EXPORTER_OTLP_ENDPOINT: 'nope' }).success).toBe(
      false,
    )
  })

  test('an empty compose-interpolated value reads as unset', () => {
    const parsed = parseEnv({
      ...base,
      OTEL_EXPORTER_OTLP_ENDPOINT: '',
      OTEL_SERVICE_NAME: '',
    })
    expect(parsed.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined()
    expect(parsed.OTEL_SERVICE_NAME).toBe('email-gateway')
  })
})
