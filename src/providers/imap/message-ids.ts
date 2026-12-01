// RFC 5322 message ids as they appear in Message-ID, In-Reply-To and
// References: `<id>` tokens, possibly folded over several lines and, in
// broken clients, mixed with free text. Ids come back without brackets.
export function messageIds(value: string | null | undefined): string[] {
  if (!value) return []
  const bracketed = [...value.matchAll(/<([^<>\s]+)>/g)].map((match) => match[1]!)
  if (bracketed.length > 0) return [...new Set(bracketed)]
  const bare = value.trim()
  // An id without brackets is only trusted when it looks like one.
  return /^\S+@\S+$/.test(bare) ? [bare] : []
}

// The References value out of a raw header block (IMAP's HEADER.FIELDS reply).
export function referencesHeader(headers: Uint8Array | undefined): string[] {
  if (!headers) return []
  const unfolded = Buffer.from(headers)
    .toString('utf-8')
    .replace(/\r?\n[ \t]+/g, ' ')
  const line = /^references:(.*)$/im.exec(unfolded)
  return messageIds(line?.[1])
}

export function threadingHeaders({
  messageId,
  inReplyTo,
  references,
}: {
  messageId?: string | null
  inReplyTo?: string | null
  references: string[]
}): { messageId?: string; inReplyTo?: string; references?: string[] } {
  const own = messageIds(messageId)[0]
  const parent = messageIds(inReplyTo)[0]
  return {
    ...(own ? { messageId: own } : {}),
    ...(parent ? { inReplyTo: parent } : {}),
    ...(references.length > 0 ? { references } : {}),
  }
}
