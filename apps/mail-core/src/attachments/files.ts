/**
 * Attachment bytes on demand: from the cache when the hash is known and the file is there, else once from the
 * provider, hashed, cached and the hash recorded. The sync never calls this; the API, the text worker and the export do.
 */
import type { Sql } from '../db/client.ts'
import type { LiveMail } from '../read/live.ts'
import { attachmentPart, locate } from '../read/queries.ts'
import { sha256Hex, type BlobStore } from './blobs.ts'

export type AttachmentFile = {
  readonly bytes: Uint8Array
  readonly sha256: string
  readonly filename: string | null
  readonly contentType: string
  readonly cached: boolean
}

export type FetchOutcome =
  | { readonly kind: 'found'; readonly file: AttachmentFile }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'provider_missing' }

export interface AttachmentFiles {
  /** `keep: false` hashes and returns the bytes without leaving them in the cache (the text worker's reads). */
  fetch(messageId: number, ordinal: number, options?: { keep?: boolean }): Promise<FetchOutcome>
  /** The cache file of a hash, for a writer that copies it. */
  pathOf(sha256: string): string
}

export function createAttachmentFiles(deps: {
  sql: Sql
  live: Pick<LiveMail, 'attachment'>
  blobs: BlobStore
}): AttachmentFiles {
  const { sql, live, blobs } = deps
  return {
    pathOf: (sha256) => blobs.path(sha256),
    async fetch(messageId, ordinal, options = {}) {
      const [location, part] = await Promise.all([
        locate(sql, messageId),
        attachmentPart(sql, messageId, ordinal),
      ])
      if (!location || !part) return { kind: 'not_found' }
      if (part.sha256) {
        const bytes = await blobs.read(part.sha256)
        if (bytes) {
          return {
            kind: 'found',
            file: {
              bytes,
              sha256: part.sha256,
              filename: part.filename,
              contentType: part.contentType,
              cached: true,
            },
          }
        }
      }
      const download = await live.attachment(location, part.part)
      if (!download) return { kind: 'provider_missing' }
      const sha256 =
        options.keep === false ? sha256Hex(download.content) : await blobs.put(download.content)
      await sql`UPDATE attachments SET sha256 = ${sha256} WHERE message_id = ${messageId} AND ordinal = ${ordinal}`
      return {
        kind: 'found',
        file: {
          bytes: download.content,
          sha256,
          filename: part.filename ?? download.filename,
          contentType: part.contentType || download.contentType,
          cached: false,
        },
      }
    },
  }
}
