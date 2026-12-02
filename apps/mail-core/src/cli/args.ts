import { CliError } from './ports.ts'

export type OptionSpec = { readonly placeholder?: string; readonly describe: string }

export type ParsedArgs = {
  readonly positionals: readonly string[]
  readonly values: Readonly<Record<string, string>>
  readonly switches: ReadonlySet<string>
}

/**
 * Long flags only: `--name value`, `--name=value`, or a bare switch for an option without a placeholder. A word not
 * starting with `--` is a positional, so a search can carry `-exclude` as a word.
 */
export function parseArgs(
  verb: string,
  argv: readonly string[],
  options: Readonly<Record<string, OptionSpec>>,
): ParsedArgs {
  const positionals: string[] = []
  const values: Record<string, string> = {}
  const switches = new Set<string>()
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index] ?? ''
    if (!word.startsWith('--')) {
      positionals.push(word)
      continue
    }
    const equals = word.indexOf('=')
    const name = equals === -1 ? word.slice(2) : word.slice(2, equals)
    const option = Object.hasOwn(options, name) ? options[name] : undefined
    if (option === undefined)
      throw new CliError(`unknown flag --${name} for mail ${verb} (see mail ${verb} --help)`, 2)
    const inline = equals === -1 ? undefined : word.slice(equals + 1)
    if (option.placeholder === undefined) {
      if (inline !== undefined) throw new CliError(`--${name} takes no value`, 2)
      switches.add(name)
      continue
    }
    let value = inline
    if (value === undefined) {
      index += 1
      value = argv[index]
    }
    if (!value || value.startsWith('--'))
      throw new CliError(`--${name} needs a value <${option.placeholder}>`, 2)
    values[name] = value
  }
  return { positionals, values, switches }
}

/** A numeric id or ordinal, digits only, so it can be placed in a URL path. */
export function wholeArg(label: string, value: string | undefined): string {
  if (value === undefined) throw new CliError(`missing ${label}`, 2)
  if (!/^\d+$/.test(value)) throw new CliError(`${label} must be a whole number, got "${value}"`, 2)
  return value
}

export function numberFlag(name: string, value: string | undefined): string | undefined {
  return value === undefined ? undefined : wholeArg(`--${name}`, value)
}

export function choiceFlag<T extends string>(
  name: string,
  value: string | undefined,
  allowed: readonly T[],
): T | undefined {
  if (value === undefined) return undefined
  const match = allowed.find((candidate) => candidate === value)
  if (match === undefined)
    throw new CliError(`--${name} must be one of ${allowed.join(', ')}, got "${value}"`, 2)
  return match
}
