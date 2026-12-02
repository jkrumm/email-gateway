import { optionsOf, type Verb } from './verbs.ts'

export function renderVerbList(verbs: readonly Verb[]): string {
  const rows = [...verbs, { name: 'help', summary: `this list, or one verb's usage` }]
  const width = Math.max(...rows.map((row) => row.name.length))
  return [
    'usage: mail <verb> [arguments] [options]',
    '       mail help [verb]',
    '',
    'verbs:',
    ...rows.map((row) => `  ${row.name.padEnd(width)}  ${row.summary}`),
    '',
    `mail <verb> --help shows that verb's options and an example.`,
    '',
  ].join('\n')
}

export function renderVerbHelp(verb: Verb): string {
  const flags = Object.entries(optionsOf(verb)).map(([name, spec]) => ({
    flag: spec.placeholder === undefined ? `--${name}` : `--${name} <${spec.placeholder}>`,
    describe: spec.describe,
  }))
  const width = Math.max(...flags.map((option) => option.flag.length))
  return [
    `usage: mail ${verb.synopsis} [options]`,
    '',
    verb.summary,
    '',
    'options:',
    ...flags.map((option) => `  ${option.flag.padEnd(width)}  ${option.describe}`),
    '',
    'example:',
    `  ${verb.example}`,
    '',
  ].join('\n')
}
