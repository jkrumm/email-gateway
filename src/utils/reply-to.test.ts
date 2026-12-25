import { describe, expect, test } from 'bun:test'

import { replyToFor } from './reply-to'

const EMAIL = 'jane@example.com'

function wordsOf(header: string): string[] {
  return header.slice(0, header.lastIndexOf(' <')).split(' ')
}

// Each word has to decode on its own, so a split character fails here.
function decode(header: string): string {
  const utf8 = new TextDecoder('utf-8', { fatal: true })
  return wordsOf(header)
    .map((word) => {
      const base64 = /^=\?UTF-8\?B\?([A-Za-z0-9+/]+=*)\?=$/.exec(word)?.[1]
      if (!base64) throw new Error(`not an encoded word: ${word}`)
      return utf8.decode(Buffer.from(base64, 'base64'))
    })
    .join('')
}

describe('replyToFor', () => {
  test.each(['Jane Doe', "J. O'Neil-Smith"])('keeps the plain name %s', (name) => {
    expect(replyToFor(name, EMAIL)).toBe(`${name} <${EMAIL}>`)
  })

  test.each(['José', 'A (B)'])('encodes %s', (name) => {
    const header = replyToFor(name, EMAIL)

    expect(header).toEndWith(` <${EMAIL}>`)
    expect(decode(header)).toBe(name)
  })

  // The leading "a" shifts the byte count, so a split by bytes would cut an é.
  test.each(['é'.repeat(60), `a${'é'.repeat(60)}`, '😀'.repeat(30)])(
    'splits a long name into legal words',
    (name) => {
      const header = replyToFor(name, EMAIL)

      expect(wordsOf(header).length).toBeGreaterThan(1)
      for (const word of wordsOf(header)) expect(word.length).toBeLessThanOrEqual(75)
      expect(decode(header)).toBe(name)
    },
  )

  test.each([
    ['200 accented letters', 'é'.repeat(200)],
    ['200 Chinese letters', '名'.repeat(200)],
    ['a bracket and 199 letters', `(${'a'.repeat(199)}`],
    ['emoji', '😀'.repeat(200)],
  ])('cuts an encoded name of %s to fit', (_label, name) => {
    const header = replyToFor(name, EMAIL)

    expect(header.length).toBeLessThanOrEqual(320)
    expect(header).toEndWith(` <${EMAIL}>`)
    expect(name).toStartWith(decode(header))
  })

  test('cuts a plain name to fill the entry exactly', () => {
    const header = replyToFor('a'.repeat(400), EMAIL)

    expect(header).toBe(`${'a'.repeat(320 - EMAIL.length - 3)} <${EMAIL}>`)
  })

  test.each(['Jane', 'José'])('returns the bare address when %s cannot fit', (name) => {
    const email = `${'a'.repeat(64)}@${'b'.repeat(249)}.com`

    expect(replyToFor(name, email)).toBe(email)
  })

  test('drops a line break before encoding', () => {
    expect(decode(replyToFor('José\r\nDoe', EMAIL))).toBe('José  Doe')
    expect(replyToFor('Jane\nDoe', EMAIL)).toBe(`Jane Doe <${EMAIL}>`)
  })

  test.each([null, '', ' \r\n '])('returns the bare address for the name %p', (name) => {
    expect(replyToFor(name, EMAIL)).toBe(EMAIL)
  })
})
