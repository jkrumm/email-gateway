import { join } from 'node:path'
import type { CliPorts } from './ports.ts'

const TOKEN_KEY = 'MAIL_TOKEN'
const TEMPLATE = 'cli.env.tpl'

/** MAIL_TOKEN from the environment, else from the cli.env.tpl reference resolved by secrets-run. Undefined when neither works. */
export async function resolveToken(ports: CliPorts): Promise<string | undefined> {
  const fromEnv = ports.env[TOKEN_KEY]
  if (fromEnv) return fromEnv
  const template = templatePath(ports.env)
  if (template === undefined || !(await ports.exists(template))) return undefined
  return tokenFromSecrets(ports, template)
}

function templatePath(env: CliPorts['env']): string | undefined {
  if (env.MAIL_CORE_HOME) return join(env.MAIL_CORE_HOME, TEMPLATE)
  if (env.HOME) return join(env.HOME, '.mail-core', TEMPLATE)
  return undefined
}

async function tokenFromSecrets(ports: CliPorts, template: string): Promise<string | undefined> {
  const result = await ports
    .run(['secrets-run', 'export', `--env-file=${template}`])
    .catch(() => null)
  if (result === null || result.exitCode !== 0) return undefined
  return exportedValue(result.stdout, TOKEN_KEY) || undefined
}

/** Reads KEY from `export KEY=VALUE` lines. A single-quoted value is unquoted, and the shell form '\'' is one quote. */
export function exportedValue(output: string, key: string): string | undefined {
  const prefix = `export ${key}=`
  const line = output.split('\n').find((candidate) => candidate.startsWith(prefix))
  if (line === undefined) return undefined
  const value = line.slice(prefix.length).trimEnd()
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("'\\''", "'")
  }
  return value
}
