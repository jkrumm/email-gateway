import { choiceFlag, parseArgs } from './args.ts'
import { renderVerbHelp, renderVerbList } from './help.ts'
import { CliError, type CliPorts } from './ports.ts'
import { FORMATS, VERBS, findVerb, optionsOf, type Verb } from './verbs.ts'

/** Runs one invocation and returns its exit code. Every failure is one error line on stderr. */
export async function runCli(argv: readonly string[], ports: CliPorts): Promise<number> {
  try {
    await dispatch(argv, ports)
    return 0
  } catch (error) {
    const exitCode = error instanceof CliError ? error.exitCode : 1
    ports.stderr(`error: ${error instanceof Error ? error.message : String(error)}\n`)
    return exitCode
  }
}

async function dispatch(argv: readonly string[], ports: CliPorts): Promise<void> {
  const [name, ...rest] = argv
  if (name === undefined || name === '--help') {
    ports.stdout(renderVerbList(VERBS))
    return
  }
  if (name === 'help') {
    showHelp(rest, ports)
    return
  }
  const verb = requireVerb(name)
  const args = parseArgs(verb.name, rest, optionsOf(verb))
  if (args.switches.has('help')) {
    ports.stdout(renderVerbHelp(verb))
    return
  }
  const format = choiceFlag('format', args.values.format, FORMATS) ?? 'text'
  if (args.positionals.length < verb.min || args.positionals.length > verb.max) {
    throw new CliError(
      `mail ${verb.name}: wrong number of arguments (see mail ${verb.name} --help)`,
      2,
    )
  }
  await verb.run({ args, format, ports })
}

function showHelp(rest: readonly string[], ports: CliPorts): void {
  const [name] = rest
  ports.stdout(name === undefined ? renderVerbList(VERBS) : renderVerbHelp(requireVerb(name)))
}

function requireVerb(name: string): Verb {
  const verb = findVerb(name)
  if (verb === undefined) throw new CliError(`unknown verb "${name}" (see mail help)`, 2)
  return verb
}
