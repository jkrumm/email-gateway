/** Which attachments carry text the core reads, and which are documents in the file sense (a PDF). */

/** Larger attachments are neither read nor exported: the body budget's bound, as for stored message bodies. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024

type Kind = {
  readonly contentType: string
  readonly filename: string | null
  readonly inline: boolean
  readonly size: number | null
}

export function isPdf(kind: Pick<Kind, 'contentType' | 'filename'>): boolean {
  if (kind.contentType === 'application/pdf') return true
  return (
    kind.contentType === 'application/octet-stream' && /\.pdf$/i.test((kind.filename ?? '').trim())
  )
}

/**
 * File names of a supplier's terms, cancellation notice or privacy page (German and English), which the documents
 * filer has no use for. The short words need a word start (no "agb" inside another word); the long ones also match
 * inside a compound ("Geschaeftsbedingungen", "Widerrufsbelehrung").
 */
const BOILERPLATE_NAME =
  /(?:^|[^\p{L}])(?:agb|terms)|widerruf|bedingungen|datenschutz|privacy|cancellation|conditions/iu

/** The same word list as a POSIX regex for the export's candidate query (`~*`); the server test holds the two in step. */
export const BOILERPLATE_NAME_SQL =
  '(^|[^[:alpha:]])(agb|terms)|widerruf|bedingungen|datenschutz|privacy|cancellation|conditions'

export function isBoilerplateName(filename: string | null): boolean {
  return BOILERPLATE_NAME.test(filename ?? '')
}

/** The text_status a new attachment row starts with. Mirrors the backfill in migration 0002. */
export function initialTextStatus(kind: Kind): 'pending' | 'skipped' {
  if (kind.inline) return 'skipped'
  if (kind.size !== null && kind.size > MAX_ATTACHMENT_BYTES) return 'skipped'
  if (isPdf(kind) || kind.contentType === 'text/plain' || kind.contentType === 'text/csv')
    return 'pending'
  return 'skipped'
}
