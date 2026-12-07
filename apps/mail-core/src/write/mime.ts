/**
 * A draft's RFC 822 source, built here and handed to the provider: multipart/alternative with the plain-text body first
 * and a generated HTML part after it, both in base64, every header value free of line breaks. Nothing in this core
 * transmits mail: the source is saved as a draft and never sent.
 */
import { randomUUID } from 'node:crypto'
import { plainTextToHtml } from './html.ts'

export type DraftMail = {
  readonly from: string
  readonly to: readonly string[]
  readonly cc: readonly string[]
  readonly subject: string
  readonly body: string
  /** The draft's own Message-ID, with its angle brackets. */
  readonly messageId: string
  /** The parent's Message-ID with its brackets, when this answers a message. */
  readonly inReplyTo?: string | undefined
  readonly references?: readonly string[] | undefined
  readonly date: Date
}

/** One plain address, no display name, no list: the shape a draft's recipients take. */
const ADDRESS = /^[^\s<>@,;:"()[\]\\]+@[^\s<>@,;:"()[\]\\]+\.[^\s<>@,;:"()[\]\\]+$/

export const isAddress = (value: string): boolean => value.length <= 320 && ADDRESS.test(value)

/** A value that can sit in a header: no line break, no NUL. */
export const isHeaderSafe = (value: string): boolean =>
  !value.includes('\r') && !value.includes('\n') && !value.includes(String.fromCharCode(0))

const ASCII = /^[\u0020-\u007e]*$/

/** RFC 2047 encoded words of at most 36 bytes each, so a line stays under 78 characters and no character is cut. */
function encodeWords(value: string): string {
  const words: string[] = []
  let current = ''
  for (const character of value) {
    if (Buffer.byteLength(current + character) > 36) {
      words.push(current)
      current = ''
    }
    current += character
  }
  if (current !== '') words.push(current)
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word).toString('base64')}?=`).join('\r\n ')
}

/** Folds a space-separated list (References) so no line passes 78 characters. */
function fold(name: string, values: readonly string[]): string {
  const lines: string[] = []
  let line = `${name}:`
  for (const value of values) {
    if (line.length + value.length + 1 > 78) {
      lines.push(line)
      line = ''
    }
    line += ` ${value}`
  }
  lines.push(line)
  return lines.join('\r\n')
}

/** The body in base64 with CRLF line ends, folded to 76 characters a line. */
function base64Lines(text: string): string {
  const encoded = Buffer.from(text.replaceAll('\r\n', '\n').replaceAll('\n', '\r\n')).toString(
    'base64',
  )
  return encoded.replace(/.{1,76}/g, '$&\r\n')
}

export function buildMime(mail: DraftMail): string {
  const boundary = `gw-${randomUUID()}`
  const lines = [
    `From: ${mail.from}`,
    ...(mail.to.length > 0 ? [`To: ${mail.to.join(', ')}`] : []),
    ...(mail.cc.length > 0 ? [`Cc: ${mail.cc.join(', ')}`] : []),
    `Subject: ${ASCII.test(mail.subject) ? mail.subject : encodeWords(mail.subject)}`,
    `Date: ${mail.date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${mail.messageId}`,
    ...(mail.inReplyTo ? [`In-Reply-To: ${mail.inReplyTo}`] : []),
    ...(mail.references && mail.references.length > 0 ? [fold('References', mail.references)] : []),
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative;',
    ` boundary="${boundary}"`,
  ]
  const part = (type: string, text: string) =>
    [
      `--${boundary}`,
      `Content-Type: ${type}; charset=utf-8`,
      'Content-Transfer-Encoding: base64',
      '',
      base64Lines(text),
    ].join('\r\n')
  return `${lines.join('\r\n')}\r\n\r\n${part('text/plain', mail.body)}${part('text/html', plainTextToHtml(mail.body))}--${boundary}--\r\n`
}
