/** A minimal valid PDF whose pages carry the given text lines; an empty string is a page with no text (a scan). */
export function buildPdf(pages: readonly string[]): Uint8Array<ArrayBuffer> {
  const objects: string[] = []
  const pageIds = pages.map((_, index) => 4 + index * 2)
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>'
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  pages.forEach((text, index) => {
    const id = pageIds[index] ?? 0
    const stream =
      text === '' ? '' : `BT /F1 12 Tf 72 700 Td (${text.replaceAll(/[()\\]/g, '')}) Tj ET`
    objects[id] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${id + 1} 0 R >>`
    objects[id + 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
  })
  let body = '%PDF-1.4\n'
  const offsets: number[] = []
  for (let id = 1; id < objects.length; id += 1) {
    offsets[id] = body.length
    body += `${id} 0 obj\n${objects[id]}\nendobj\n`
  }
  const xref = body.length
  const rows = offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n `)
  body += `xref\n0 ${objects.length}\n0000000000 65535 f \n${rows.join('\n')}\n`
  body += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(body)
}
