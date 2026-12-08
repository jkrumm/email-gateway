#!/usr/bin/env bash
# Fails when a relative import under src/ or test/ resolves outside this app, which has to stand on its own.
# Type-only and dynamic imports count too, so the specifiers are read from the text, not from a transpiler's import list.
set -euo pipefail
cd "$(dirname "$0")/.."

exec bun - <<'JS'
import { dirname, relative, resolve, sep } from 'node:path'

const app = process.cwd()
const specifier = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*(['"`])(\.\.?(?:\/[^'"`\n]*)?)\1/g
const outside = []
let files = 0
for (const path of new Bun.Glob('{src,test}/**/*.{ts,tsx,js,mjs,cjs}').scanSync(app)) {
  files += 1
  const text = await Bun.file(path).text()
  for (const match of text.matchAll(specifier)) {
    const target = relative(app, resolve(app, dirname(path), match[2]))
    if (target === '..' || target.startsWith('..' + sep)) {
      outside.push(path + ':' + text.slice(0, match.index).split('\n').length + ' imports ' + match[2])
    }
  }
}
if (files === 0) outside.push('no source files found under ' + app)
if (outside.length > 0) {
  console.error('no-parent-src: imports that leave the app:\n' + outside.join('\n'))
  process.exit(1)
}
JS
