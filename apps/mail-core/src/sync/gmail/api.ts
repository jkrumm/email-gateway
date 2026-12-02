/**
 * The Gmail REST client the sync and the cleanup need, and nothing more. Every request goes through one allowlist of
 * method and path: the read endpoints (GET) and one write, messages.batchModify (POST, labels only). Anything outside
 * it throws before a request leaves, so no code in this core can send or delete mail (neither of Gmail's two send calls
 * is on it, and test/no-send.test.ts fails when either is named anywhere in src/). Row mail-writes widens the list for
 * drafts and labels, never for sending.
 */
import type { FetchLike } from '../../google/auth.ts'
import { GoogleError } from '../../google/errors.ts'
import { asJson, list, strings } from '../../google/json.ts'

/** A request that got no answer (a reset socket, a bad body) is the provider's failure, never one message's. */
const unanswered = (): never => {
  throw new GoogleError(0)
}

const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me'

/** The only paths (after the user) a request may name, by method. */
const ALLOWED = {
  GET: [/^\/profile$/, /^\/labels$/, /^\/messages$/, /^\/messages\/[0-9a-f]+$/, /^\/history$/],
  POST: [/^\/messages\/batchModify$/],
} as const

/** Gmail's limit of ids in one batchModify call. */
export const BATCH_MODIFY_LIMIT = 1000

export type RawMessage = {
  readonly id: string
  readonly threadId: string
  readonly labelIds: readonly string[]
  /** The RFC 822 source. */
  readonly raw: Uint8Array
  /** Milliseconds since the epoch, as Gmail dated its arrival. */
  readonly internalDate: number | null
  readonly sizeEstimate: number | null
}

export type MessageLabels = {
  readonly id: string
  readonly threadId: string
  readonly labelIds: readonly string[]
}

export type HistoryPage = {
  readonly added: readonly string[]
  readonly deleted: readonly string[]
  /** Messages whose labels changed. */
  readonly touched: readonly string[]
  readonly nextPageToken: string | undefined
  /** The mailbox's history id when the page was served; the next cursor once every page is read. */
  readonly historyId: string
}

export interface GmailApi {
  /** The mailbox's current history id. */
  profile(): Promise<{ readonly historyId: string }>
  /** Label id to display name, for the user's own labels; system labels keep their ids. */
  labels(): Promise<Map<string, string>>
  /** One page of message ids, newest first, spam and trash included. */
  list(pageToken: string | undefined): Promise<{ ids: string[]; nextPageToken: string | undefined }>
  /** The source once; null when the message no longer exists. */
  raw(id: string): Promise<RawMessage | null>
  /** Labels only; null when the message no longer exists. */
  minimal(id: string): Promise<MessageLabels | null>
  /** One page of changes since a cursor; 'expired' when Gmail no longer has that history (HTTP 404). */
  history(startHistoryId: string, pageToken: string | undefined): Promise<HistoryPage | 'expired'>
  /**
   * Adds and removes labels on up to 1000 messages in one call (all or none). The cleanup's only write: TRASH to
   * trash, INBOX removed to archive. Throws when Gmail refuses.
   */
  batchModify(input: {
    readonly ids: readonly string[]
    readonly addLabelIds?: readonly string[]
    readonly removeLabelIds?: readonly string[]
  }): Promise<void>
}

export type GmailApiDeps = {
  /** An access token; `fresh` asks for a new one after a 401. */
  readonly accessToken: (options?: { fresh?: boolean }) => Promise<string>
  readonly fetch?: FetchLike
}

const messageIds = (entries: unknown): string[] =>
  list(entries)
    .map((entry) => asJson(asJson(entry)['message'])['id'])
    .filter((id): id is string => typeof id === 'string')

export function createGmailApi(deps: GmailApiDeps): GmailApi {
  const doFetch: FetchLike = deps.fetch ?? ((input, init) => fetch(input, init))

  /** One request to an allowed method and path; `undefined` for a 404. The caller reads the body. */
  const request = async (
    method: 'GET' | 'POST',
    path: string,
    query: Record<string, string | string[] | undefined> = {},
    body?: unknown,
  ): Promise<Response | undefined> => {
    if (!ALLOWED[method].some((pattern) => pattern.test(path))) {
      throw new Error('gmail_path_not_allowed')
    }
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) {
      for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
        params.append(key, item)
      }
    }
    const url = `${BASE}${path}${params.size > 0 ? `?${params.toString()}` : ''}`
    for (let attempt = 0; ; attempt += 1) {
      const token = await deps.accessToken(attempt === 0 ? undefined : { fresh: true })
      const response = await doFetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }).catch(unanswered)
      if (response.status === 401 && attempt === 0) continue
      if (response.status === 404 && method === 'GET') return undefined
      if (!response.ok) throw new GoogleError(response.status)
      return response
    }
  }

  /** GET one allowed path as JSON; `undefined` for a 404. */
  const get = async (path: string, query: Record<string, string | string[] | undefined> = {}) => {
    const response = await request('GET', path, query)
    return response && asJson(await response.json().catch(unanswered))
  }

  return {
    async batchModify({ ids, addLabelIds = [], removeLabelIds = [] }) {
      if (ids.length === 0) return
      if (ids.length > BATCH_MODIFY_LIMIT) throw new Error('gmail_batch_too_large')
      await request('POST', '/messages/batchModify', {}, { ids, addLabelIds, removeLabelIds })
    },
    async profile() {
      const body = await get('/profile')
      const historyId = body?.['historyId']
      if (typeof historyId !== 'string') throw new GoogleError(502)
      return { historyId }
    },
    async labels() {
      const body = await get('/labels')
      const names = new Map<string, string>()
      for (const entry of list(body?.['labels'])) {
        const label = asJson(entry)
        const id = label['id']
        const name = label['name']
        if (typeof id === 'string' && typeof name === 'string' && label['type'] === 'user') {
          names.set(id, name)
        }
      }
      return names
    },
    async list(pageToken) {
      const body = await get('/messages', {
        maxResults: '500',
        includeSpamTrash: 'true',
        pageToken,
      })
      const entries = list(body?.['messages'])
      const token = body?.['nextPageToken']
      return {
        ids: entries
          .map((entry) => asJson(entry)['id'])
          .filter((id): id is string => typeof id === 'string'),
        nextPageToken: typeof token === 'string' ? token : undefined,
      }
    },
    async raw(id) {
      const body = await get(`/messages/${id}`, { format: 'raw' })
      if (!body) return null
      const raw = body['raw']
      if (typeof raw !== 'string') throw new GoogleError(502)
      const date = Number(body['internalDate'])
      const size = body['sizeEstimate']
      return {
        id,
        threadId: typeof body['threadId'] === 'string' ? body['threadId'] : id,
        labelIds: strings(body['labelIds']),
        raw: Buffer.from(raw, 'base64url'),
        internalDate: Number.isFinite(date) ? date : null,
        sizeEstimate: typeof size === 'number' ? size : null,
      }
    },
    async minimal(id) {
      const body = await get(`/messages/${id}`, { format: 'minimal' })
      if (!body) return null
      return {
        id,
        threadId: typeof body['threadId'] === 'string' ? body['threadId'] : id,
        labelIds: strings(body['labelIds']),
      }
    },
    async history(startHistoryId, pageToken) {
      const body = await get('/history', {
        startHistoryId,
        maxResults: '500',
        historyTypes: ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved'],
        pageToken,
      })
      if (!body) return 'expired'
      const added: string[] = []
      const deleted: string[] = []
      const touched: string[] = []
      for (const record of list(body['history'])) {
        const entry = asJson(record)
        added.push(...messageIds(entry['messagesAdded']))
        deleted.push(...messageIds(entry['messagesDeleted']))
        touched.push(...messageIds(entry['labelsAdded']), ...messageIds(entry['labelsRemoved']))
      }
      const historyId = body['historyId']
      const token = body['nextPageToken']
      if (typeof historyId !== 'string') throw new GoogleError(502)
      return {
        added,
        deleted,
        touched,
        historyId,
        nextPageToken: typeof token === 'string' ? token : undefined,
      }
    },
  }
}
