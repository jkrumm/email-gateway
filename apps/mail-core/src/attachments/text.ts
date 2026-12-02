/**
 * Text out of an attachment bytes: unpdf for a PDF's text layer, page by page; pages that have none are scans and go
 * to OCR when it is installed; plain text is decoded as it is. The result joins the full-text index.
 */
import { extractText, getDocumentProxy } from 'unpdf'
import { isPdf } from './kinds.ts'

/** A page with fewer non-space characters than this has no usable text layer: it is a scan. */
export const SCAN_PAGE_CHARS = 20

/** The OCR port. It gets a whole PDF and answers the text of the pages asked for, or null when it cannot read. */
export interface Ocr {
  recognise(pdf: Uint8Array, pages: readonly number[]): Promise<ReadonlyMap<number, string> | null>
}

export type Extracted = {
  readonly status: 'done' | 'scan'
  readonly text: string
  readonly pages: number
}

const MAX_PLAIN_BYTES = 2 * 1024 * 1024

export const isScanPage = (text: string) => text.replaceAll(/\s+/g, '').length < SCAN_PAGE_CHARS

const clean = (text: string) =>
  text
    .replaceAll('\u0000', '')
    .replaceAll(/[ \t]+/g, ' ')
    .replaceAll(/\n{3,}/g, '\n\n')
    .trim()

/** Null for a kind that carries no text (the caller marks it skipped). Throws on a PDF that cannot be parsed. */
export async function extractAttachmentText(
  input: { bytes: Uint8Array; contentType: string; filename: string | null },
  ocr: Ocr | undefined,
): Promise<Extracted | null> {
  if (input.contentType.startsWith('text/')) {
    const text = new TextDecoder('utf-8').decode(input.bytes.subarray(0, MAX_PLAIN_BYTES))
    return { status: 'done', text: clean(text), pages: 1 }
  }
  if (!isPdf(input)) return null
  const pdf = await getDocumentProxy(new Uint8Array(input.bytes))
  const { text: pages } = await extractText(pdf, { mergePages: false })
  const texts = pages.map(clean)
  const scans = texts.flatMap((text, index) => (isScanPage(text) ? [index + 1] : []))
  if (scans.length > 0 && ocr) {
    const read = await ocr.recognise(input.bytes, scans)
    for (const [page, text] of read ?? []) {
      if (page >= 1 && page <= texts.length) texts[page - 1] = clean(text)
    }
  }
  const unread = texts.filter((text) => isScanPage(text)).length
  return {
    status: unread > 0 ? 'scan' : 'done',
    text: texts.join('\n\n'),
    pages: texts.length,
  }
}
