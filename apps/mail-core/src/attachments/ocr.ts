/**
 * OCR through OCRmyPDF, a host tool (Homebrew on the mini, like Postgres). It runs only for the pages unpdf found
 * without a text layer. Absent or failing, scans stay `scan` and the documents filer reads the exported PDF itself.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Ocr } from './text.ts'

export type Run = (argv: readonly string[]) => Promise<{ readonly code: number }>

export const spawnRun: Run = async (argv) => {
  const child = Bun.spawn([...argv], { stdout: 'ignore', stderr: 'ignore', stdin: 'ignore' })
  return { code: await child.exited }
}

/** OCRmyPDF's sidecar separates pages with a form feed and marks a page it skipped. */
export function sidecarPages(sidecar: string): string[] {
  return sidecar.split('\f').map((page) => (page.trim() === '[skipped page]' ? '' : page))
}

export function createOcrmypdf(options: { bin: string; languages: string; run?: Run }): Ocr {
  const run = options.run ?? spawnRun
  return {
    async recognise(pdf, pages) {
      const dir = await mkdtemp(join(tmpdir(), 'mail-ocr-'))
      try {
        await writeFile(join(dir, 'in.pdf'), pdf)
        const result = await run([
          options.bin,
          '--skip-text',
          '--quiet',
          '-l',
          options.languages,
          '--sidecar',
          join(dir, 'out.txt'),
          join(dir, 'in.pdf'),
          join(dir, 'out.pdf'),
        ]).catch(() => ({ code: 127 }))
        if (result.code !== 0) return null
        const all = sidecarPages(await readFile(join(dir, 'out.txt'), 'utf-8'))
        return new Map(pages.map((page) => [page, all[page - 1] ?? ''] as const))
      } catch {
        return null
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  }
}
