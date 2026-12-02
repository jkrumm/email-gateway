import { CliError, type CliPorts, type WriteMethod } from './ports.ts'
import { resolveToken } from './token.ts'

export type Query = Readonly<Record<string, string | undefined>>

export type MailApi = {
  readonly get: (path: string, query?: Query) => Promise<Response>
  readonly post: (path: string, body?: unknown) => Promise<Response>
  readonly put: (path: string, body?: unknown) => Promise<Response>
  readonly patch: (path: string, body?: unknown) => Promise<Response>
  readonly del: (path: string) => Promise<Response>
}

const DEFAULT_BASE_URL = 'http://127.0.0.1:7742'

/**
 * The API client, token resolved now. Call it after the arguments are checked, so a usage error never reaches secrets-run.
 */
export async function connect(ports: CliPorts): Promise<MailApi> {
  const token = await resolveToken(ports)
  if (token === undefined)
    throw new CliError(
      'no API token: set MAIL_TOKEN, or add MAIL_TOKEN=<op reference> to cli.env.tpl',
      1,
    )
  const baseUrl = (ports.env.MAIL_URL || DEFAULT_BASE_URL).replace(/\/+$/, '')
  const send = async (
    path: string,
    init?: { readonly method: WriteMethod; readonly body?: string },
  ) => {
    let response: Response
    try {
      response = await ports.fetch(`${baseUrl}${path}`, { Authorization: `Bearer ${token}` }, init)
    } catch {
      throw new CliError(`cannot reach the mail core at ${baseUrl}`, 1)
    }
    if (!response.ok) throw await failure(response)
    return response
  }
  const write = (method: WriteMethod) => (path: string, body?: unknown) =>
    send(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return {
    get: (path, query = {}) => send(`${path}${queryString(query)}`),
    post: write('POST'),
    put: write('PUT'),
    patch: write('PATCH'),
    del: write('DELETE'),
  }
}

function queryString(query: Query): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, value)
  }
  const text = params.toString()
  return text === '' ? '' : `?${text}`
}

async function failure(response: Response): Promise<CliError> {
  const problem = problemOf(await response.json().catch(() => null))
  const title = problem.title ?? `HTTP ${response.status}`
  const message = problem.detail === undefined ? title : `${title}: ${problem.detail}`
  return new CliError(message, response.status === 404 ? 3 : 1)
}

function problemOf(body: unknown): { readonly title?: string; readonly detail?: string } {
  if (typeof body !== 'object' || body === null) return {}
  const title = 'title' in body && typeof body.title === 'string' ? body.title : undefined
  const detail = 'detail' in body && typeof body.detail === 'string' ? body.detail : undefined
  return { title, detail }
}
