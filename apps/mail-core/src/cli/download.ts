import { posix } from 'node:path'

/** The name an attachment is saved under: the server's filename reduced to a base name, so it never names a path. */
export function attachmentFileName(disposition: string | null, fallback: string): string {
  const name = dispositionFilename(disposition) ?? fallback
  const base = posix
    .basename(name.replaceAll('\\', '/'))
    .replaceAll(/\p{Cc}/gu, '')
    .trim()
  return base === '' || base === '.' || base === '..' ? fallback : base
}

function dispositionFilename(disposition: string | null): string | undefined {
  if (disposition === null) return undefined
  const encoded = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(disposition)?.[1]
  if (encoded !== undefined) return decode(encoded.trim())
  const quoted = /filename="([^"]*)"/i.exec(disposition)?.[1]
  return quoted ?? /filename=([^;]+)/i.exec(disposition)?.[1]?.trim()
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}
