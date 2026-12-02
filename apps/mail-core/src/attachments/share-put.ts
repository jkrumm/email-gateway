/**
 * Writes files into the documents inbox on the Dokumente share. In production it runs as `hc exec -- bun share-put.ts`
 * (a LaunchAgent can stat the SMB share but not read or write it; the herdr core holds the access, as for the finances
 * inbox job): a JSON request on stdin, one JSON answer on stdout. Tests call `putFiles` directly.
 *
 * A file lands as its sidecar first, then the file under a temporary name renamed into place, so the filer never sees
 * a half-written file or a file without its sidecar. A name that exists is never overwritten.
 */
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export type ShareFile = {
  /** the file name in the inbox */
  readonly name: string
  /** a local file to copy (the attachment cache) */
  readonly source: string
  /** written as `<name>.json` */
  readonly sidecar: Readonly<Record<string, unknown>>
}

export type ShareRequest = {
  readonly root: string
  readonly folder: string
  readonly files: readonly ShareFile[]
}
export type ShareResult = { readonly name: string; readonly status: 'written' | 'exists' }
export type ShareAnswer =
  | { readonly ok: true; readonly results: readonly ShareResult[] }
  | { readonly ok: false; readonly error: string }

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  )

/** A share root that is not there (an unmounted share) is an error: nothing is created above the folder. */
export async function putFiles(request: ShareRequest): Promise<ShareResult[]> {
  if (
    !(await stat(request.root).then(
      (entry) => entry.isDirectory(),
      () => false,
    ))
  ) {
    throw new Error('documents root is not a directory')
  }
  const target = join(request.root, request.folder)
  await mkdir(target, { recursive: true })
  const results: ShareResult[] = []
  for (const file of request.files) {
    if (file.name.includes('/') || file.name.startsWith('.')) throw new Error('unsafe file name')
    const final = join(target, file.name)
    if (await exists(final)) {
      results.push({ name: file.name, status: 'exists' })
      continue
    }
    const bytes = await readFile(file.source)
    await writeFile(`${final}.json`, `${JSON.stringify(file.sidecar, null, 2)}\n`, { flag: 'w' })
    const part = join(target, `.${file.name}.part`)
    await writeFile(part, bytes)
    await rename(part, final)
    results.push({ name: file.name, status: 'written' })
  }
  return results
}

if (import.meta.main) {
  const answer = await (async (): Promise<ShareAnswer> => {
    try {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the request is written by our own adapter
      const request = JSON.parse(await Bun.stdin.text()) as ShareRequest
      return { ok: true, results: await putFiles(request) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'failed' }
    }
  })()
  process.stdout.write(`${JSON.stringify(answer)}\n`)
  process.exitCode = answer.ok ? 0 : 1
}
