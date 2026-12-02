/**
 * The attachment cache: bytes by SHA-256 in a directory on the host, `<dir>/<aa>/<sha256>`. Content addressed, so an
 * identical attachment from two messages is one file and a file is never rewritten.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

const HEX = /^[0-9a-f]{64}$/

export interface BlobStore {
  /** The file a hash lives at (it may not exist). */
  path(sha256: string): string
  read(sha256: string): Promise<Uint8Array | null>
  /** Stores the bytes and returns their hash. */
  put(bytes: Uint8Array): Promise<string>
}

export function createBlobStore(dir: string): BlobStore {
  const path = (sha256: string) => {
    if (!HEX.test(sha256)) throw new Error('not a sha256')
    return join(dir, sha256.slice(0, 2), sha256)
  }
  return {
    path,
    async read(sha256) {
      try {
        return new Uint8Array(await readFile(path(sha256)))
      } catch {
        return null
      }
    },
    async put(bytes) {
      const sha256 = sha256Hex(bytes)
      const target = path(sha256)
      if (
        await stat(target).then(
          () => true,
          () => false,
        )
      )
        return sha256
      await mkdir(join(dir, sha256.slice(0, 2)), { recursive: true, mode: 0o700 })
      const temp = join(dir, `.${randomUUID()}.part`)
      await writeFile(temp, bytes, { mode: 0o600 })
      await rename(temp, target)
      return sha256
    },
  }
}
