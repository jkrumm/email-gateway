/** Labels and flags on one mirrored message. Labels live in the `gw/` namespace only (names.ts); a failure is audited too. */
import type { Sql } from '../db/client.ts'
import { accountId, type AccountConfig } from '../env.ts'
import { errorCode } from '../sync/scheduler.ts'
import { recordWrite } from './audit.ts'
import { isLabelName } from './names.ts'
import type { FlagChange, ProviderEdits } from './provider.ts'
import { resolveTarget } from './targets.ts'

export type EditDeps = {
  readonly sql: Sql
  readonly accounts: readonly AccountConfig[]
  readonly provider: ProviderEdits
}

export type EditFailure =
  | { readonly ok: false; readonly reason: 'not_found' | 'no_location' | 'no_account' | 'invalid' }
  | { readonly ok: false; readonly reason: 'provider_error'; readonly code: string }

export type LabelChange = {
  readonly add: readonly string[]
  readonly remove: readonly string[]
}

export type LabelResult =
  | {
      readonly ok: true
      readonly added: readonly string[]
      readonly removed: readonly string[]
      readonly absent: readonly string[]
    }
  | EditFailure

export function accountOf(
  accounts: readonly AccountConfig[],
  id: string,
): AccountConfig | undefined {
  return accounts.find((account) => accountId(account) === id)
}

export async function changeLabels(
  deps: EditDeps,
  actor: string,
  messageId: number,
  change: LabelChange,
): Promise<LabelResult> {
  const names = [...change.add, ...change.remove]
  if (
    names.length === 0 ||
    !names.every(isLabelName) ||
    new Set(names).size !== names.length ||
    names.length > 20
  ) {
    return { ok: false, reason: 'invalid' }
  }
  const resolved = await resolveTarget(deps.sql, messageId)
  if (typeof resolved === 'string') return { ok: false, reason: resolved }
  const account = accountOf(deps.accounts, resolved.accountId)
  if (!account) return { ok: false, reason: 'no_account' }
  const added: string[] = []
  const removed: string[] = []
  const absent: string[] = []
  const steps = [
    ...change.add.map((name) => ({ name, action: 'label.add' as const })),
    ...change.remove.map((name) => ({ name, action: 'label.remove' as const })),
  ]
  for (const { name, action } of steps) {
    const audit = (result: string) =>
      recordWrite(deps.sql, {
        actor,
        action,
        accountId: resolved.accountId,
        messageId,
        result,
        detail: { label: name },
      })
    try {
      if (action === 'label.add') {
        await deps.provider.addLabel(account, resolved.target, name)
        added.push(name)
      } else if (await deps.provider.removeLabel(account, resolved.target, name)) {
        removed.push(name)
      } else {
        absent.push(name)
      }
    } catch (error) {
      const code = errorCode(error)
      await audit(code)
      return { ok: false, reason: 'provider_error', code }
    }
    await audit('ok')
  }
  return { ok: true, added, removed, absent }
}

export type FlagResult = { readonly ok: true } | EditFailure

export async function changeFlags(
  deps: EditDeps,
  actor: string,
  messageId: number,
  change: FlagChange,
): Promise<FlagResult> {
  if (change.seen === undefined && change.starred === undefined) {
    return { ok: false, reason: 'invalid' }
  }
  const resolved = await resolveTarget(deps.sql, messageId)
  if (typeof resolved === 'string') return { ok: false, reason: resolved }
  const account = accountOf(deps.accounts, resolved.accountId)
  if (!account) return { ok: false, reason: 'no_account' }
  const detail = {
    ...(change.seen === undefined ? {} : { seen: change.seen }),
    ...(change.starred === undefined ? {} : { starred: change.starred }),
  }
  try {
    await deps.provider.setFlags(account, resolved.target, change)
  } catch (error) {
    const code = errorCode(error)
    await recordWrite(deps.sql, {
      actor,
      action: 'flag.set',
      accountId: resolved.accountId,
      messageId,
      result: code,
      detail,
    })
    return { ok: false, reason: 'provider_error', code }
  }
  await recordWrite(deps.sql, {
    actor,
    action: 'flag.set',
    accountId: resolved.accountId,
    messageId,
    result: 'ok',
    detail,
  })
  return { ok: true }
}
