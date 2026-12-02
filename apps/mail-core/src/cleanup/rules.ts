/** The owner's decisions per sender or list, and the arrival lookup that tiers a ruled sender's new mail as noise. */
import type { Sql, Tx } from '../db/client.ts'
import { listKey, senderKey, type Action, type Kind } from './keys.ts'

export type Rule = {
  id: number
  account: string
  kind: Kind
  key: string
  action: Action
  archive: boolean
  createdBy: string
  createdAt: string
}

type RuleRow = {
  id: number
  address: string
  kind: Kind
  key: string
  action: Action
  archive: boolean
  created_by: string
  created_at: Date
}

const toRule = (row: RuleRow): Rule => ({
  id: row.id,
  account: row.address,
  kind: row.kind,
  key: row.key,
  action: row.action,
  archive: row.archive,
  createdBy: row.created_by,
  createdAt: row.created_at.toISOString(),
})

export async function resolveAccount(
  sql: Sql,
  reference: string,
): Promise<{ id: string; address: string } | undefined> {
  const [account] = await sql<{ id: string; address: string }[]>`
    SELECT id, address FROM accounts WHERE id = ${reference} OR address = lower(${reference}) ORDER BY id LIMIT 1
  `
  return account
}

/** A key as the rules store it; undefined when the text names nothing. */
export function normalizeKey(kind: Kind, key: string): string | undefined {
  const value = kind === 'list' ? listKey(key) : senderKey(key)
  return value === null || value === '' ? undefined : value
}

export async function listRules(sql: Sql, account?: string): Promise<Rule[]> {
  const rows = await sql<RuleRow[]>`
    SELECT r.id, a.address, r.kind, r.key, r.action, r.archive, r.created_by, r.created_at
    FROM cleanup_rules r JOIN accounts a ON a.id = r.account_id
    WHERE ${account ? sql`(a.id = ${account} OR a.address = lower(${account}))` : sql`true`}
    ORDER BY r.created_at DESC, r.id DESC
  `
  return rows.map(toRule)
}

export type RuleInput = {
  accountId: string
  kind: Kind
  key: string
  action: Action
  archive?: boolean | undefined
  actor: string
}

/** Writes the rule for a sender or list, replacing an earlier one; archive keeps its value unless one is given. */
export async function upsertRule(sql: Sql | Tx, input: RuleInput): Promise<number> {
  const [row] = await sql<{ id: number }[]>`
    INSERT INTO cleanup_rules (account_id, kind, key, action, archive, created_by)
    VALUES (${input.accountId}, ${input.kind}, ${input.key}, ${input.action}, ${input.archive ?? false}, ${input.actor})
    ON CONFLICT (account_id, kind, key) DO UPDATE SET
      action = EXCLUDED.action,
      archive = CASE WHEN ${input.archive === undefined} THEN cleanup_rules.archive ELSE EXCLUDED.archive END,
      updated_at = now()
    RETURNING id
  `
  if (!row) throw new Error('rule upsert returned no row')
  return row.id
}

export async function currentAction(
  sql: Sql | Tx,
  accountId: string,
  kind: Kind,
  key: string,
): Promise<Action | undefined> {
  const [row] = await sql<{ action: Action }[]>`
    SELECT action FROM cleanup_rules WHERE account_id = ${accountId} AND kind = ${kind} AND key = ${key}
  `
  return row?.action
}

export async function patchRule(
  sql: Sql,
  id: number,
  patch: { archive?: boolean | undefined; action?: Action | undefined },
): Promise<Rule | undefined> {
  const [row] = await sql<{ id: number }[]>`
    UPDATE cleanup_rules SET archive = coalesce(${patch.archive ?? null}, archive),
      action = coalesce(${patch.action ?? null}, action), updated_at = now()
    WHERE id = ${id} RETURNING id
  `
  if (!row) return undefined
  return (await listRules(sql)).find((rule) => rule.id === id)
}

export async function deleteRule(sql: Sql, id: number): Promise<boolean> {
  const rows = await sql`DELETE FROM cleanup_rules WHERE id = ${id} RETURNING id`
  return rows.length > 0
}

/** True when the sender or the list of a new message has a trash or unsubscribe rule (keep does not count). */
export async function hasNoiseRule(
  tx: Tx,
  accountId: string,
  message: { fromAddr: string; listId: string | undefined },
): Promise<boolean> {
  const list = listKey(message.listId)
  const rows = await tx`
    SELECT 1 FROM cleanup_rules
    WHERE account_id = ${accountId} AND action <> 'keep'
      AND ((kind = 'sender' AND key = ${senderKey(message.fromAddr)}) OR (kind = 'list' AND key = ${list}))
    LIMIT 1
  `
  return rows.length > 0
}
