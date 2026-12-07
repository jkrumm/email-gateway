/**
 * The HTML alternative of a draft, generated from its plain-text body with no template. Blank-line-separated runs of
 * text become paragraphs, lines are joined by <br>, runs of '- ' lines become a bulleted list and runs of 'N. ' lines a
 * numbered one. Every character is escaped; the one style sits inline on the wrapping div.
 */

const STYLE =
  'font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.5; color: #222'

const ESCAPED: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

const escape = (text: string): string =>
  text.replace(/[&<>"']/g, (character) => ESCAPED[character]!)

const BULLET = /^- /
const NUMBERED = /^(\d+)\. /

type Kind = 'text' | 'bullet' | 'numbered'

const kindOf = (line: string): Kind => {
  if (BULLET.test(line)) return 'bullet'
  if (NUMBERED.test(line)) return 'numbered'
  return 'text'
}

function renderRun(kind: Kind, lines: readonly string[]): string {
  if (kind === 'bullet') {
    return `<ul>${lines.map((line) => `<li>${escape(line.slice(2))}</li>`).join('')}</ul>`
  }
  if (kind === 'numbered') {
    const start = Number(NUMBERED.exec(lines[0]!)![1])
    const items = lines.map((line) => `<li>${escape(line.replace(NUMBERED, ''))}</li>`).join('')
    return `<ol${start === 1 ? '' : ` start="${start}"`}>${items}</ol>`
  }
  return `<p>${lines.map(escape).join('<br>')}</p>`
}

export function plainTextToHtml(body: string): string {
  const html: string[] = []
  let run: { readonly kind: Kind; readonly lines: string[] } | undefined
  const flush = () => {
    if (run) html.push(renderRun(run.kind, run.lines))
    run = undefined
  }
  for (const line of body.split(/\r?\n/)) {
    if (line.trim() === '') {
      flush()
      continue
    }
    const kind = kindOf(line)
    if (!run || run.kind !== kind) {
      flush()
      run = { kind, lines: [] }
    }
    run.lines.push(line)
  }
  flush()
  return `<div style="${STYLE}">${html.join('')}</div>`
}
