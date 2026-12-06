/** The attachment pieces that need no database: cache, text, OCR, kinds, names, the share writer. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBlobStore, sha256Hex } from '../src/attachments/blobs.ts'
import { inboxName, safeName } from '../src/attachments/export.ts'
import { initialTextStatus, isBoilerplateName, isPdf } from '../src/attachments/kinds.ts'
import { createOcrmypdf, sidecarPages } from '../src/attachments/ocr.ts'
import { hcShareWriter } from '../src/attachments/share.ts'
import { putFiles } from '../src/attachments/share-put.ts'
import { extractAttachmentText, isScanPage, type Ocr } from '../src/attachments/text.ts'
import { failure } from './support/failure.ts'
import { buildPdf } from './support/pdf.ts'

let dir: string
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mail-attachments-'))
})
afterAll(async () => rm(dir, { recursive: true, force: true }))

describe('blob cache', () => {
  test('stores bytes by hash once and reads them back', async () => {
    const store = createBlobStore(join(dir, 'cache'))
    const bytes = new TextEncoder().encode('same bytes')
    const sha = await store.put(bytes)
    expect(sha).toBe(sha256Hex(bytes))
    expect(await store.put(bytes)).toBe(sha)
    expect(new TextDecoder().decode((await store.read(sha)) ?? new Uint8Array())).toBe('same bytes')
    expect(store.path(sha)).toBe(join(dir, 'cache', sha.slice(0, 2), sha))
    expect(await store.read('0'.repeat(64))).toBeNull()
    expect(() => store.path('../escape')).toThrow()
  })
})

describe('kinds', () => {
  const base = { filename: 'a.pdf', inline: false, size: 10 }
  test('PDFs and plain text are read; inline, huge and other kinds are skipped', () => {
    expect(initialTextStatus({ ...base, contentType: 'application/pdf' })).toBe('pending')
    expect(initialTextStatus({ ...base, contentType: 'text/csv' })).toBe('pending')
    expect(initialTextStatus({ ...base, contentType: 'application/octet-stream' })).toBe('pending')
    expect(
      initialTextStatus({ ...base, contentType: 'application/octet-stream', filename: 'a.bin' }),
    ).toBe('skipped')
    expect(initialTextStatus({ ...base, contentType: 'application/pdf', inline: true })).toBe(
      'skipped',
    )
    expect(initialTextStatus({ ...base, contentType: 'application/pdf', size: 99_000_000 })).toBe(
      'skipped',
    )
    expect(initialTextStatus({ ...base, contentType: 'image/png' })).toBe('skipped')
    expect(isPdf({ contentType: 'application/pdf', filename: null })).toBe(true)
  })
})

describe('boilerplate names', () => {
  test('terms, cancellation and privacy file names match in German and English; invoices do not', () => {
    for (const name of [
      'AGB.pdf',
      'agb-2026.pdf',
      'Allgemeine_Geschaeftsbedingungen.pdf',
      'Widerrufsbelehrung.pdf',
      'Datenschutzerklaerung.pdf',
      'Terms of Service.pdf',
      'privacy-policy.pdf',
      'Cancellation_form.pdf',
      'Conditions generales.pdf',
      'Rechnung_AGB.pdf',
    ])
      expect(isBoilerplateName(name)).toBe(true)
    for (const name of ['rechnung-2026-11.pdf', 'invoice.pdf', 'magbe.pdf', 'determs.pdf', null])
      expect(isBoilerplateName(name)).toBe(false)
  })
})

describe('text', () => {
  test('a PDF text layer is read page by page', async () => {
    const pdf = buildPdf(['Invoice number quokka-42', 'Total due 99 EUR payable now'])
    const result = await extractAttachmentText(
      { bytes: pdf, contentType: 'application/pdf', filename: 'a.pdf' },
      undefined,
    )
    expect(result?.status).toBe('done')
    expect(result?.pages).toBe(2)
    expect(result?.text).toContain('quokka-42')
    expect(result?.text).toContain('99 EUR')
  })

  test('a page without a text layer is a scan: OCR fills it, and without OCR the status says scan', async () => {
    const pdf = buildPdf(['Page with a real text layer here', ''])
    const ocr: Ocr = {
      recognise: async (_pdf, pages) =>
        new Map(pages.map((page) => [page, 'read by ocr: the wombat ledger page'])),
    }
    const read = await extractAttachmentText(
      { bytes: pdf, contentType: 'application/pdf', filename: 'a.pdf' },
      ocr,
    )
    expect(read?.status).toBe('done')
    expect(read?.text).toContain('wombat')
    const unread = await extractAttachmentText(
      { bytes: pdf, contentType: 'application/pdf', filename: 'a.pdf' },
      undefined,
    )
    expect(unread?.status).toBe('scan')
    expect(unread?.text).toContain('real text layer')
    const failing = await extractAttachmentText(
      { bytes: pdf, contentType: 'application/pdf', filename: 'a.pdf' },
      { recognise: async () => null },
    )
    expect(failing?.status).toBe('scan')
  })

  test('plain text is decoded, other kinds yield nothing, a broken PDF throws', async () => {
    const text = await extractAttachmentText(
      { bytes: new TextEncoder().encode('a,b\n1,2'), contentType: 'text/csv', filename: 'a.csv' },
      undefined,
    )
    expect(text).toEqual({ status: 'done', text: 'a,b\n1,2', pages: 1 })
    expect(
      await extractAttachmentText(
        { bytes: new Uint8Array([1]), contentType: 'image/png', filename: 'a.png' },
        undefined,
      ),
    ).toBeNull()
    expect(
      await failure(
        extractAttachmentText(
          {
            bytes: new TextEncoder().encode('not a pdf'),
            contentType: 'application/pdf',
            filename: null,
          },
          undefined,
        ),
      ),
    ).not.toBe('')
    expect(isScanPage('  \n ')).toBe(true)
    expect(isScanPage('A line of more than twenty characters')).toBe(false)
  })
})

describe('ocrmypdf adapter', () => {
  test('reads the sidecar pages for the pages asked for', async () => {
    expect(sidecarPages('one\fsecond page\f[skipped page]\f')).toEqual([
      'one',
      'second page',
      '',
      '',
    ])
    const ocr = createOcrmypdf({
      bin: 'ocrmypdf',
      languages: 'deu+eng',
      run: async (argv) => {
        const sidecar = argv[argv.indexOf('--sidecar') + 1] ?? ''
        await writeFile(sidecar, '[skipped page]\fscanned words here\f')
        return { code: 0 }
      },
    })
    const result = await ocr.recognise(new Uint8Array([1]), [2])
    expect(result?.get(2)).toBe('scanned words here')
  })

  test('a failing or missing binary reads nothing', async () => {
    const failing = createOcrmypdf({ bin: 'x', languages: 'eng', run: async () => ({ code: 1 }) })
    expect(await failing.recognise(new Uint8Array([1]), [1])).toBeNull()
    const missing = createOcrmypdf({
      bin: 'x',
      languages: 'eng',
      run: async () => {
        throw new Error('ENOENT')
      },
    })
    expect(await missing.recognise(new Uint8Array([1]), [1])).toBeNull()
  })
})

describe('names', () => {
  test('a file name is reduced to a safe base name and the inbox name carries date and hash', () => {
    expect(safeName('../../etc/Rechnung März 2026.pdf', 'x.pdf')).toBe('Rechnung_März_2026.pdf')
    expect(safeName('   ', 'attachment-1.pdf')).toBe('attachment-1.pdf')
    expect(safeName('.hidden', 'f')).toBe('hidden')
    expect(safeName(`${'a'.repeat(300)}.pdf`, 'f').length).toBeLessThanOrEqual(120)
    expect(
      inboxName(
        { date: new Date('2026-03-01T10:00:00Z'), filename: 'inv.pdf', ordinal: 1 },
        'abcdef0123456789',
      ),
    ).toBe('2026-03-01-abcdef01-inv.pdf')
    expect(inboxName({ date: null, filename: null, ordinal: 3 }, 'abcdef0123456789')).toBe(
      '0000-00-00-abcdef01-attachment-3.pdf',
    )
  })
})

describe('share writer', () => {
  test('writes sidecar and file, never overwrites, and refuses a missing root', async () => {
    const root = join(dir, 'share')
    await mkdir(root, { recursive: true })
    const source = join(dir, 'blob')
    await writeFile(source, 'pdf bytes')
    const file = {
      name: '2026-03-01-abcdef01-inv.pdf',
      source,
      sidecar: { sha256: 'abc', messageKey: 7 },
    }
    const first = await putFiles({ root, folder: 'Eingang/Mail', files: [file] })
    expect(first).toEqual([{ name: file.name, status: 'written' }])
    const folder = join(root, 'Eingang', 'Mail')
    expect((await readdir(folder)).toSorted()).toEqual([file.name, `${file.name}.json`])
    expect(await readFile(join(folder, file.name), 'utf-8')).toBe('pdf bytes')
    expect(JSON.parse(await readFile(join(folder, `${file.name}.json`), 'utf-8'))).toEqual(
      file.sidecar,
    )
    await writeFile(source, 'changed')
    expect(await putFiles({ root, folder: 'Eingang/Mail', files: [file] })).toEqual([
      { name: file.name, status: 'exists' },
    ])
    expect(await readFile(join(folder, file.name), 'utf-8')).toBe('pdf bytes')
    expect(
      await failure(
        putFiles({ root: join(dir, 'unmounted'), folder: 'Eingang/Mail', files: [file] }),
      ),
    ).toContain('not a directory')
    expect(
      await failure(
        putFiles({ root, folder: 'Eingang/Mail', files: [{ ...file, name: '../x.pdf' }] }),
      ),
    ).toContain('unsafe')
  })

  test('the hc adapter runs the helper under hc exec and reads its answer', async () => {
    const root = join(dir, 'hc-share')
    await mkdir(root, { recursive: true })
    const source = join(dir, 'hc-blob')
    await writeFile(source, 'hc bytes')
    // A stand-in for `hc exec -i --timeout N -- <program> <args>`: it drops everything up to the `--` and runs the rest.
    const hc = join(dir, 'fake-hc')
    await writeFile(hc, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n')
    await chmod(hc, 0o755)
    const writer = hcShareWriter({ root, hc })
    const results = await writer.put([{ name: 'a.pdf', source, sidecar: { k: 1 } }])
    expect(results).toEqual([{ name: 'a.pdf', status: 'written' }])
    expect(await readFile(join(root, 'Eingang', 'Mail', 'a.pdf'), 'utf-8')).toBe('hc bytes')
    expect(await writer.put([])).toEqual([])
    const unmounted = hcShareWriter({ root: join(dir, 'gone'), hc })
    expect(await failure(unmounted.put([{ name: 'b.pdf', source, sidecar: {} }]))).toBe(
      'share_write_failed',
    )
    const noHc = hcShareWriter({ root, hc: join(dir, 'missing-hc') })
    expect(await failure(noHc.put([{ name: 'c.pdf', source, sidecar: {} }]))).not.toBe('')
  })
})
