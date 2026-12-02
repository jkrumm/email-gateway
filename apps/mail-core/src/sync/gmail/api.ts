/**
 * The Gmail REST client the sync and the cleanup need, and nothing more. Every request goes through one allowlist of
 * method and path: the read endpoints (GET), messages.batchModify and labels.create (POST), and the three draft calls
 * (create, update, delete, on a draft id that is not "send"). Anything outside it throws before a request leaves, so no
 * code in this core can send or delete mail: neither of Gmail's two send calls is on it, `DELETE /messages/{id}` is not
 * either, and test/no-send.test.ts fails when a send is named anywhere in src/.
 */
import type { FetchLike } from '../../google/auth.ts'
import { GoogleError, googleFailure } from '../../google/errors.ts'
import { asJson, list, strings } from '../../google/json.ts'

/** A request that got no answer (a reset socket, a bad body) is the provider's failure, never one message's. */
const unanswered = (): never => {
  throw new GoogleError(0)
}

const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me'

/** One draft: its id is Gmail's, and never the one word that would turn the path into Gmail's send call. */
const DRAFT_PATH = /^\/drafts\/(?!send$)[A-Za-z0-9_-]+$/

/** The only paths (after the user) a request may name, by method. */
const ALLOWED = {
  GET: [/^\/profile$/, /^\/labels$/, /^\/messages$/, /^\/messages\/[0-9a-f]+$/, /^\/history$/],
  POST: [/^\/messages\/batchModify$/, /^\/labels$/, /^\/drafts$/],
  PUT: [DRAFT_PATH],
  DELETE: [DRAFT_PATH],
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
  /** Every label id the mailbox has, system and user; one listing per label rebuilds label sets cheaply. */
  labelIds(): Promise<string[]>
  /** One page of message ids, newest first, spam and trash included; only those under `labelId` when given. */
  list(
    pageToken: string | undefined,
    labelId?: string,
  ): Promise<{ ids: string[]; nextPageToken: string | undefined }>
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
  /** Saves a draft from an RFC 822 source and returns its id; `threadId` puts a reply into its thread. */
  createDraft(input: { readonly raw: string; readonly threadId?: string }): Promise<string>
  /** Replaces the content of a draft; its id stays. False when the draft no longer exists. */
  updateDraft(
    id: string,
    input: { readonly raw: string; readonly threadId?: string },
  ): Promise<boolean>
  /** Discards a draft (the draft only, never a sent message). False when it no longer exists. */
  deleteDraft(id: string): Promise<boolean>
  /** The id of the user label with this name, created when there is none. */
  ensureLabel(name: string): Promise<string>
}

export type GmailApiDeps = {
  /** An access token; `fresh` asks for a new one after a 401. */
  readonly accessToken: (options?: { fresh?: boolean }) => Promise<string>
  readonly fetch?: FetchLike
  /** Waits before a rate-limited request is tried again; a test passes one that does not wait. */
  readonly sleep?: (ms: number) => Promise<void>
}

/** A rate-limited request is tried again after 1, 2, 4, 8 and 16 seconds, then fails the pass. */
const RATE_LIMIT_RETRIES = 5

/** The message resource a draft call takes: the RFC 822 source, base64url, in its thread when it replies. */
const draftMessage = (raw: string, threadId: string | undefined) => ({
  raw: Buffer.from(raw).toString('base64url'),
  ...(threadId === undefined ? {} : { threadId }),
})

const messageIds = (entries: unknown): string[] =>
  list(entries)
    .map((entry) => asJson(asJson(entry)['message'])['id'])
    .filter((id): id is string => typeof id === 'string')

export function createGmailApi(deps: GmailApiDeps): GmailApi {
  const doFetch: FetchLike = deps.fetch ?? ((input, init) => fetch(input, init))
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  /** One request to an allowed method and path; `undefined` for a 404. The caller reads the body. */
  const request = async (
    method: keyof typeof ALLOWED,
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
    let refreshed = false
    let retryWithFreshToken = false
    for (let limited = 0; ;) {
      const token = await deps.accessToken(retryWithFreshToken ? { fresh: true } : undefined)
      retryWithFreshToken = false
      const response = await doFetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }).catch(unanswered)
      if (response.status === 401 && !refreshed) {
        refreshed = true
        retryWithFreshToken = true
        continue
      }
      if (response.status === 404 && method !== 'POST') return undefined
      if (!response.ok) {
        const failure = await googleFailure(response)
        if (failure.code !== 'rate_limited' || limited >= RATE_LIMIT_RETRIES) throw failure
        await sleep(1000 * 2 ** limited)
        limited += 1
        continue
      }
      return response
    }
  }

  /** Label id to name for the user's own labels; system labels keep their ids. */
  const userLabels = async (): Promise<Map<string, string>> => {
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
  }

  /** GET one allowed path as JSON; `undefined` for a 404. */
  const get = async (path: string, query: Record<string, string | string[] | undefined> = {}) => {
    const response = await request('GET', path, query)
    return response && asJson(await response.json().catch(unanswered))
  }

  /** Every label id the mailbox has, in one listing. */
  const allLabelIds = async (): Promise<string[]> => {
    const body = await get('/labels')
    return list(body?.['labels'])
      .map((entry) => asJson(entry)['id'])
      .filter((id): id is string => typeof id === 'string')
  }

  return {
    async batchModify({ ids, addLabelIds = [], removeLabelIds = [] }) {
      if (ids.length === 0) return
      if (ids.length > BATCH_MODIFY_LIMIT) throw new Error('gmail_batch_too_large')
      await request('POST', '/messages/batchModify', {}, { ids, addLabelIds, removeLabelIds })
    },
    async createDraft({ raw, threadId }) {
      const response = await request(
        'POST',
        '/drafts',
        {},
        { message: draftMessage(raw, threadId) },
      )
      const id = asJson(await response?.json().catch(unanswered))['id']
      if (typeof id !== 'string') throw new GoogleError(502)
      return id
    },
    async updateDraft(id, { raw, threadId }) {
      const response = await request(
        'PUT',
        `/drafts/${id}`,
        {},
        { id, message: draftMessage(raw, threadId) },
      )
      return response !== undefined
    },
    async deleteDraft(id) {
      return (await request('DELETE', `/drafts/${id}`)) !== undefined
    },
    async ensureLabel(name) {
      const existing = [...(await userLabels())].find(([, label]) => label === name)
      if (existing) return existing[0]
      try {
        const response = await request(
          'POST',
          '/labels',
          {},
          { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' },
        )
        const id = asJson(await response?.json().catch(unanswered))['id']
        if (typeof id !== 'string') throw new GoogleError(502)
        return id
      } catch (error) {
        // A label made in between (409): read it back instead of failing.
        if (!(error instanceof GoogleError) || error.status !== 409) throw error
        const again = [...(await userLabels())].find(([, label]) => label === name)
        if (again) return again[0]
        throw error
      }
    },
    async profile() {
      const body = await get('/profile')
      const historyId = body?.['historyId']
      if (typeof historyId !== 'string') throw new GoogleError(502)
      return { historyId }
    },
    labels: userLabels,
    labelIds: allLabelIds,
    async list(pageToken, labelId) {
      const body = await get('/messages', {
        maxResults: '500',
        includeSpamTrash: 'true',
        labelIds: labelId === undefined ? undefined : [labelId],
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
