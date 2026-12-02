/**
 * Drafts: created, replaced and discarded on the provider, tracked in `drafts` with the key that made each one. A key
 * touches only its own drafts (the owner's session any). Nothing here transmits mail: the provider keeps the source as
 * a draft and the owner sends it from their own client.
 */
import { randomUUID } from 'node:crypto'
import type { Sql } from '../db/client.ts'
import type { AccountConfig } from '../env.ts'
import { errorCode } from '../sync/scheduler.ts'
import { hexId } from '../sync/gmail/message.ts'
import { recordWrite } from './audit.ts'
import { accountOf, type EditDeps } from './labels.ts'
import { buildMime, isAddress, isHeaderSafe } from './mime.ts'
import type { ProviderEdits } from './provider.ts'

export type DraftDeps = EditDeps & { readonly now?: () => Date }

export type Actor = { readonly name: string; readonly owner: boolean }

export type DraftInput = {
  /** The account's address or id; a reply takes the account of the message it answers. */
  readonly account?: string | undefined
  /** The mirrored message a reply answers. */
  readonly replyTo?: number | undefined
  readonly to?: readonly string[] | undefined
  readonly cc?: readonly string[] | undefined
  readonly subject?: string | undefined
  readonly body: string
}

export type DraftView = {
  readonly id: number
  readonly account: string
  readonly createdBy: string
  readonly state: 'active' | 'discarded'
  readonly version: number
  readonly replyTo: number | null
  readonly createdAt: string
  readonly updatedAt: string
}

type Refusal =
  | 'no_account'
  | 'no_message'
  | 'account_mismatch'
  | 'not_found'
  | 'forbidden'
  | 'discarded'
  | 'draft_gone'
  | 'invalid'

export type DraftResult =
  | { readonly ok: true; readonly draft: DraftView; readonly previousRemains: boolean }
  | { readonly ok: false; readonly reason: Refusal }
  | { readonly ok: false; readonly reason: 'provider_error'; readonly code: string }

type DraftRow = {
  id: number
  account_id: string
  address: string
  created_by: string
  state: 'active' | 'discarded'
  provider_ref: string
  reply_to_message: number | null
  version: number
  created_at: Date
  updated_at: Date
}

const COLUMNS = (sql: Sql) => sql`
  d.id, d.account_id, a.address, d.created_by, d.state, d.provider_ref, d.reply_to_message, d.version, d.created_at,
  d.updated_at
`

const view = (row: DraftRow): DraftView => ({
  id: row.id,
  account: row.address,
  createdBy: row.created_by,
  state: row.state,
  version: row.version,
  replyTo: row.reply_to_message,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
})

const MAX_BODY = 200_000
const MAX_RECIPIENTS = 50

type Parent = {
  id: number
  account_id: string
  message_id: string | null
  refs: string[]
  subject: string
  from_addr: string
  thread_key: string | null
}

async function parentOf(sql: Sql, id: number): Promise<Parent | undefined> {
  const [row] = await sql<Parent[]>`
    SELECT m.id, m.account_id, m.message_id, m.refs, m.subject, m.from_addr, t.provider_key AS thread_key
    FROM messages m LEFT JOIN threads t ON t.id = m.thread_id
    WHERE m.id = ${id} AND m.gone_at IS NULL
  `
  return row
}

const bracketed = (id: string): string => `<${id}>`
const domainOf = (address: string): string =>
  address.slice(address.lastIndexOf('@') + 1).toLowerCase()
const answerSubject = (subject: string): string =>
  /^re:/i.test(subject) ? subject : `Re: ${subject}`

type Built = {
  readonly raw: string
  readonly messageId: string
  readonly threadId: string | undefined
}

/** The source of a draft, or the reason the input does not make one. */
function build(
  account: AccountConfig,
  input: DraftInput,
  parent: Parent | undefined,
  now: Date,
): Built | 'invalid' {
  const to = input.to ?? (parent ? [parent.from_addr] : [])
  const cc = input.cc ?? []
  const subject = input.subject ?? (parent ? answerSubject(parent.subject) : '')
  if (
    to.length + cc.length > MAX_RECIPIENTS ||
    ![...to, ...cc].every(isAddress) ||
    !isHeaderSafe(subject) ||
    subject.length > 500 ||
    input.body.length > MAX_BODY
  ) {
    return 'invalid'
  }
  const messageId = bracketed(`gw-${randomUUID()}@${domainOf(account.address)}`)
  const references = parent
    ? [...parent.refs, ...(parent.message_id === null ? [] : [parent.message_id])]
        .map(bracketed)
        .filter((id, index, all) => all.indexOf(id) === index)
        .slice(-20)
    : []
  const raw = buildMime({
    from: account.address,
    to,
    cc,
    subject,
    body: input.body,
    messageId,
    inReplyTo: parent?.message_id ? bracketed(parent.message_id) : undefined,
    references,
    date: now,
  })
  const thread = parent?.thread_key ? /^gm:(\d+)$/.exec(parent.thread_key)?.[1] : undefined
  const threadId = account.provider === 'gmail' && thread ? hexId(thread) : undefined
  return { raw, messageId, threadId }
}

async function load(sql: Sql, id: number): Promise<DraftRow | undefined> {
  const [row] = await sql<DraftRow[]>`
    SELECT ${COLUMNS(sql)} FROM drafts d JOIN accounts a ON a.id = d.account_id WHERE d.id = ${id}
  `
  return row
}

export async function getDraft(sql: Sql, id: number): Promise<DraftView | undefined> {
  const row = await load(sql, id)
  return row && view(row)
}

export async function listDrafts(
  sql: Sql,
  filter: { state?: 'active' | 'discarded' | undefined; limit: number },
): Promise<DraftView[]> {
  const rows = await sql<DraftRow[]>`
    SELECT ${COLUMNS(sql)} FROM drafts d JOIN accounts a ON a.id = d.account_id
    WHERE ${filter.state === undefined ? sql`true` : sql`d.state = ${filter.state}`}
    ORDER BY d.created_at DESC, d.id DESC LIMIT ${filter.limit}
  `
  return rows.map(view)
}

/** The provider call, audited whatever its answer; null after a failure, which the caller reports. */
async function providerSave(
  deps: DraftDeps,
  actor: string,
  action: 'draft.create' | 'draft.update',
  account: AccountConfig,
  accountKey: string,
  built: Built,
  previous: string | null,
  replyTo: number | undefined,
  draftId?: number,
): Promise<Awaited<ReturnType<ProviderEdits['saveDraft']>> | { readonly code: string }> {
  try {
    return await deps.provider.saveDraft(account, {
      raw: built.raw,
      messageId: built.messageId,
      previous,
      threadId: built.threadId,
    })
  } catch (error) {
    const code = errorCode(error)
    await recordWrite(deps.sql, {
      actor,
      action,
      accountId: accountKey,
      messageId: replyTo,
      result: code,
      ...(draftId === undefined ? {} : { detail: { draft: draftId } }),
    })
    return { code }
  }
}

export async function createDraft(
  deps: DraftDeps,
  actor: Actor,
  input: DraftInput,
): Promise<DraftResult> {
  const { sql } = deps
  const parent = input.replyTo === undefined ? undefined : await parentOf(sql, input.replyTo)
  if (input.replyTo !== undefined && !parent) return { ok: false, reason: 'no_message' }
  const reference = parent?.account_id ?? input.account
  if (reference === undefined) return { ok: false, reason: 'no_account' }
  const [row] = await sql<{ id: string }[]>`
    SELECT id FROM accounts WHERE id = ${reference} OR address = lower(${reference}) ORDER BY id LIMIT 1
  `
  if (!row) return { ok: false, reason: 'no_account' }
  if (parent && input.account !== undefined && input.account !== row.id) {
    const [named] = await sql<{ id: string }[]>`
      SELECT id FROM accounts WHERE id = ${input.account} OR address = lower(${input.account}) LIMIT 1
    `
    if (named?.id !== row.id) return { ok: false, reason: 'account_mismatch' }
  }
  const account = accountOf(deps.accounts, row.id)
  if (!account) return { ok: false, reason: 'no_account' }
  const built = build(account, input, parent, (deps.now ?? (() => new Date()))())
  if (built === 'invalid') return { ok: false, reason: 'invalid' }
  const saved = await providerSave(
    deps,
    actor.name,
    'draft.create',
    account,
    row.id,
    built,
    null,
    input.replyTo,
  )
  if ('code' in saved) return { ok: false, reason: 'provider_error', code: saved.code }
  const id = await sql.begin(async (tx) => {
    const [created] = await tx<{ id: number }[]>`
      INSERT INTO drafts (account_id, created_by, provider_ref, reply_to_message)
      VALUES (${row.id}, ${actor.name}, ${saved.ref}, ${input.replyTo ?? null}) RETURNING id
    `
    if (!created) throw new Error('draft insert returned no row')
    await recordWrite(tx, {
      actor: actor.name,
      action: 'draft.create',
      accountId: row.id,
      messageId: input.replyTo,
      result: 'ok',
      detail: { draft: created.id },
    })
    return created.id
  })
  const draft = await getDraft(sql, id)
  if (!draft) throw new Error('draft vanished after insert')
  return { ok: true, draft, previousRemains: false }
}

/** The draft this actor may change, or why not. */
async function ownDraft(
  sql: Sql,
  actor: Actor,
  id: number,
): Promise<{ row: DraftRow } | { reason: 'not_found' | 'forbidden' | 'discarded' }> {
  const row = await load(sql, id)
  if (!row) return { reason: 'not_found' }
  if (row.created_by !== actor.name && !actor.owner) return { reason: 'forbidden' }
  if (row.state === 'discarded') return { reason: 'discarded' }
  return { row }
}

/** Replaces the whole content of a draft the actor made. */
export async function updateDraft(
  deps: DraftDeps,
  actor: Actor,
  id: number,
  input: Omit<DraftInput, 'account' | 'replyTo'>,
): Promise<DraftResult> {
  const { sql } = deps
  const own = await ownDraft(sql, actor, id)
  if ('reason' in own) return { ok: false, reason: own.reason }
  const { row } = own
  const account = accountOf(deps.accounts, row.account_id)
  if (!account) return { ok: false, reason: 'no_account' }
  const parent =
    row.reply_to_message === null ? undefined : await parentOf(sql, row.reply_to_message)
  const built = build(account, input, parent, (deps.now ?? (() => new Date()))())
  if (built === 'invalid') return { ok: false, reason: 'invalid' }
  const saved = await providerSave(
    deps,
    actor.name,
    'draft.update',
    account,
    row.account_id,
    built,
    row.provider_ref,
    row.reply_to_message ?? undefined,
    id,
  )
  if ('code' in saved) return { ok: false, reason: 'provider_error', code: saved.code }
  if (saved.status === 'missing') {
    // The owner sent or deleted it from their client: it is no longer ours to change.
    await sql.begin(async (tx) => {
      await tx`UPDATE drafts SET state = 'discarded', discarded_at = now() WHERE id = ${id}`
      await recordWrite(tx, {
        actor: actor.name,
        action: 'draft.update',
        accountId: row.account_id,
        result: 'draft_gone',
        detail: { draft: id },
      })
    })
    return { ok: false, reason: 'draft_gone' }
  }
  await sql.begin(async (tx) => {
    await tx`UPDATE drafts SET provider_ref = ${saved.ref}, version = version + 1, updated_at = now() WHERE id = ${id}`
    await recordWrite(tx, {
      actor: actor.name,
      action: 'draft.update',
      accountId: row.account_id,
      messageId: row.reply_to_message ?? undefined,
      result: saved.status === 'previous_remains' ? 'previous_remains' : 'ok',
      detail: { draft: id, version: row.version + 1 },
    })
  })
  const draft = await getDraft(sql, id)
  if (!draft) throw new Error('draft vanished after update')
  return { ok: true, draft, previousRemains: saved.status === 'previous_remains' }
}

/** Discards a draft the actor made. A draft already gone from the provider is discarded here too. */
export async function discardDraft(
  deps: DraftDeps,
  actor: Actor,
  id: number,
): Promise<DraftResult> {
  const { sql } = deps
  const own = await ownDraft(sql, actor, id)
  if ('reason' in own) return { ok: false, reason: own.reason }
  const { row } = own
  const account = accountOf(deps.accounts, row.account_id)
  if (!account) return { ok: false, reason: 'no_account' }
  let found: boolean
  try {
    found = await deps.provider.discardDraft(account, row.provider_ref)
  } catch (error) {
    const code = errorCode(error)
    await recordWrite(sql, {
      actor: actor.name,
      action: 'draft.discard',
      accountId: row.account_id,
      result: code,
      detail: { draft: id },
    })
    return { ok: false, reason: 'provider_error', code }
  }
  await sql.begin(async (tx) => {
    await tx`UPDATE drafts SET state = 'discarded', discarded_at = now() WHERE id = ${id}`
    await recordWrite(tx, {
      actor: actor.name,
      action: 'draft.discard',
      accountId: row.account_id,
      result: found ? 'ok' : 'already_gone',
      detail: { draft: id },
    })
  })
  const draft = await getDraft(sql, id)
  if (!draft) throw new Error('draft vanished after discard')
  return { ok: true, draft, previousRemains: false }
}
