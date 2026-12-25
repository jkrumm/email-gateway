// The name is untrusted free text: drop anything that could break out of the
// display-name part of the header. It matters for a queued send: a Reply-To the
// provider rejects fails the job after the caller was already answered. SES asks
// for an encoded display name outside plain ASCII (RFC 2047).
const PLAIN_NAME = /^[A-Za-z0-9 .'_&-]*$/

// An encoded word holds at most 75 characters: 12 of frame leave 60 of base64,
// which is 45 bytes of UTF-8.
const WORD_BYTES = 45

function encodedWords(text: string): string {
  const chunks: string[] = []
  let chunk = ''
  // Iterates code points, so no character is split between two words.
  for (const char of text) {
    if (Buffer.byteLength(chunk + char) > WORD_BYTES) {
      chunks.push(chunk)
      chunk = ''
    }
    chunk += char
  }
  chunks.push(chunk)
  return chunks.map((part) => `=?UTF-8?B?${Buffer.from(part).toString('base64')}?=`).join(' ')
}

export function replyToFor(name: string | null, email: string): string {
  const display = name?.replace(/[\r\n<>",;]/g, ' ').trim()
  if (!display) return email
  return `${PLAIN_NAME.test(display) ? display : encodedWords(display)} <${email}>`
}
