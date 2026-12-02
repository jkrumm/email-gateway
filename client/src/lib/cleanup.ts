// The cleanup page's data. It talks to the mail core through the app's own session door (/app/core/cleanup/*, cookie only),
// so there is no token in the browser. Every field that came from mail is untrusted text: React escapes it, nothing renders it as HTML.

export type Kind = 'sender' | 'list'
export type BatchAction = 'trash' | 'unsubscribe' | 'trash_unsubscribe'
export type RuleAction = BatchAction | 'keep'
export type UnsubscribeOffer = 'one_click' | 'link' | 'mailto' | 'none'

export interface ReportRow {
  account: string
  kind: Kind
  key: string
  messages: number
  bytes: number
  firstDate: string | null
  lastDate: string | null
  unread: number
  unreadShare: number
  lastReplyAt: string | null
  unsubscribe: UnsubscribeOffer
  sampleSubjects: string[]
  rule: { id: number; action: RuleAction; archive: boolean } | null
}

export interface Batch {
  id: number
  account: string
  kind: Kind
  key: string
  action: BatchAction
  status: 'proposed' | 'running' | 'executed' | 'failed' | 'dismissed'
  count: number
  sample: { id: number; subject: string; date: string | null }[]
  unsubscribe: UnsubscribeOffer
  proposedBy: string
  executedBy: string | null
  trashed: number
  failed: number
  unsubscribeStatus: string | null
  error: string | null
  createdAt: string
  executedAt: string | null
}

export interface Rule {
  id: number
  account: string
  kind: Kind
  key: string
  action: RuleAction
  archive: boolean
  createdBy: string
  createdAt: string
}

const BASE = '/app/core/cleanup'

async function request<T>(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const response = await fetch(BASE + path, {
    method: init.method ?? 'GET',
    credentials: 'same-origin',
    headers: init.body === undefined ? {} : { 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const detail =
      typeof body === 'object' &&
      body !== null &&
      'detail' in body &&
      typeof body.detail === 'string'
        ? body.detail
        : response.status === 503
          ? 'The mail core is not reachable from here yet.'
          : 'HTTP ' + response.status
    throw new Error(detail)
  }
  return body as T
}

const query = (params: Record<string, string | number | undefined>) => {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value))
  }
  const text = search.toString()
  return text === '' ? '' : '?' + text
}

export const getReport = (params: { account?: string; kind: Kind; order: string; limit: number }) =>
  request<{ rows: ReportRow[] }>('/report' + query(params)).then((body) => body.rows)

export const getNewSenders = (params: { account?: string; days: number }) =>
  request<{ rows: ReportRow[] }>('/new-senders' + query(params)).then((body) => body.rows)

export const listBatches = (status?: Batch['status']) =>
  request<{ batches: Batch[] }>('/batches' + query({ status })).then((body) => body.batches)

export const getBatch = (id: number) => request<Batch>('/batches/' + id)

export const proposeBatch = (input: {
  account: string
  kind: Kind
  key: string
  action: BatchAction
}) => request<Batch>('/proposals', { method: 'POST', body: input })

export const executeBatch = (id: number) =>
  request<Batch>('/batches/' + id + '/execute', { method: 'POST' })

export const dismissBatch = (id: number) =>
  request<Batch>('/batches/' + id + '/dismiss', { method: 'POST' })

export const listRules = () => request<{ rules: Rule[] }>('/rules').then((body) => body.rules)

export const keepSender = (input: { account: string; kind: Kind; key: string }) =>
  request<Rule>('/rules', { method: 'POST', body: { ...input, action: 'keep' } })

export const setRuleArchive = (id: number, archive: boolean) =>
  request<Rule>('/rules/' + id, { method: 'PATCH', body: { archive } })

export const deleteRule = (id: number) =>
  request<{ ok: true }>('/rules/' + id, { method: 'DELETE' })
