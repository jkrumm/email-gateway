/** The writer port for the documents inbox, its `hc exec` adapter and the direct one tests use. */
import { fileURLToPath } from 'node:url'
import { putFiles, type ShareAnswer, type ShareFile, type ShareResult } from './share-put.ts'

export type { ShareFile, ShareResult }

export interface ShareWriter {
  put(files: readonly ShareFile[]): Promise<ShareResult[]>
}

/** Where in the Dokumente share the mail lands. */
export const INBOX_FOLDER = 'Eingang/Mail'

export function directShareWriter(root: string): ShareWriter {
  return { put: (files) => putFiles({ root, folder: INBOX_FOLDER, files }) }
}

const HELPER = fileURLToPath(new URL('./share-put.ts', import.meta.url))
const EXEC_TIMEOUT_SECONDS = 300

/** Runs the helper as a child of the herdr core: `hc exec -i -- <bun> share-put.ts`, the request on stdin. */
export function hcShareWriter(options: { root: string; hc: string; bun?: string }): ShareWriter {
  return {
    async put(files) {
      if (files.length === 0) return []
      const request = JSON.stringify({ root: options.root, folder: INBOX_FOLDER, files })
      const child = Bun.spawn(
        [
          options.hc,
          'exec',
          '-i',
          '--timeout',
          String(EXEC_TIMEOUT_SECONDS),
          '--',
          options.bun ?? process.execPath,
          HELPER,
        ],
        { stdin: new TextEncoder().encode(request), stdout: 'pipe', stderr: 'ignore' },
      )
      const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
      const line = out.trim().split('\n').pop() ?? ''
      let answer: ShareAnswer
      try {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the helper writes this shape
        answer = JSON.parse(line) as ShareAnswer
      } catch {
        throw new Error(`share_helper_exit_${code}`)
      }
      if (!answer.ok) throw new Error('share_write_failed')
      return [...answer.results]
    },
  }
}
