import { resolve } from 'node:path'
import { choiceFlag, numberFlag, wholeArg, type OptionSpec, type ParsedArgs } from './args.ts'
import { createHash } from 'node:crypto'
import { isPdf } from '../attachments/kinds.ts'
import { connect, type MailApi, type Query } from './api.ts'
import { attachmentFileName } from './download.ts'
import { CliError, type CliPorts } from './ports.ts'
import {
  oneLine,
  renderAccounts,
  renderAttachmentText,
  renderAttachments,
  renderBatch,
  renderBatches,
  renderReport,
  renderMessage,
  renderSearch,
  renderThread,
  renderTopic,
  renderTopics,
} from './render.ts'
import type {
  Account,
  AttachmentInfo,
  AttachmentText,
  ExportResult,
  CleanupBatch,
  ReportRow,
  Message,
  SearchResult,
  Thread,
  Topic,
  TopicDetail,
} from './types.ts'

export const FORMATS = ['text', 'json'] as const
export type Format = (typeof FORMATS)[number]

const TIERS = ['needs_me', 'worth_reading', 'records', 'noise'] as const
const TOPIC_STATES = ['open', 'closed'] as const
const KINDS = ['sender', 'list'] as const
const ORDERS = ['count', 'size', 'last'] as const
const ACTIONS = ['trash', 'unsubscribe', 'trash_unsubscribe'] as const
const BATCH_STATES = ['proposed', 'running', 'executed', 'failed', 'dismissed'] as const

export type VerbInput = {
  readonly args: ParsedArgs
  readonly format: Format
  readonly ports: CliPorts
}

export type Verb = {
  readonly name: string
  readonly synopsis: string
  readonly summary: string
  readonly options: Readonly<Record<string, OptionSpec>>
  readonly min: number
  readonly max: number
  readonly example: string
  readonly run: (input: VerbInput) => Promise<void>
}

const COMMON_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  format: { placeholder: 'text|json', describe: 'output format (default text)' },
  help: { describe: 'show this usage' },
}

export function optionsOf(verb: Verb): Readonly<Record<string, OptionSpec>> {
  return { ...verb.options, ...COMMON_OPTIONS }
}

const search: Verb = {
  name: 'search',
  synopsis: 'search [words...]',
  summary: 'full-text and filtered search over mail',
  options: {
    from: { placeholder: 'ADDR', describe: 'sender contains' },
    to: { placeholder: 'ADDR', describe: 'recipient contains' },
    after: { placeholder: 'DATE', describe: 'received on or after an ISO date' },
    before: { placeholder: 'DATE', describe: 'received before an ISO date' },
    account: { placeholder: 'ACCOUNT', describe: 'one account' },
    folder: { placeholder: 'FOLDER', describe: 'one mailbox folder' },
    label: { placeholder: 'LABEL', describe: 'one label' },
    'has-attachment': { describe: 'only messages with attachments' },
    tier: { placeholder: 'TIER', describe: 'needs_me, worth_reading, records or noise' },
    topic: { placeholder: 'ID', describe: 'one topic' },
    thread: { placeholder: 'ID', describe: 'one thread' },
    limit: { placeholder: 'N', describe: 'results per page, 1 to 200 (default 50)' },
    offset: { placeholder: 'N', describe: 'skip the first N results' },
  },
  min: 0,
  max: Number.POSITIVE_INFINITY,
  example: 'mail search invoice "due date" --after 2026-01-01 --has-attachment',
  async run({ args, format, ports }) {
    const { values, switches, positionals } = args
    const query: Query = {
      q: positionals.length > 0 ? positionals.join(' ') : undefined,
      from: values.from,
      to: values.to,
      after: values.after,
      before: values.before,
      account: values.account,
      folder: values.folder,
      label: values.label,
      hasAttachment: switches.has('has-attachment') ? 'true' : undefined,
      tier: choiceFlag('tier', values.tier, TIERS),
      topic: numberFlag('topic', values.topic),
      thread: numberFlag('thread', values.thread),
      limit: numberFlag('limit', values.limit),
      offset: numberFlag('offset', values.offset),
    }
    const api = await connect(ports)
    emit(ports, format, await json<SearchResult>(await api.get('/search', query)), renderSearch)
  },
}

const read: Verb = {
  name: 'read',
  synopsis: 'read <id>',
  summary: 'one message: headers and body',
  options: { html: { describe: 'show the HTML body, when there is one, in place of the text' } },
  min: 1,
  max: 1,
  example: 'mail read 42 --html',
  async run({ args, format, ports }) {
    const id = wholeArg('message id', args.positionals[0])
    const html = args.switches.has('html')
    const api = await connect(ports)
    const message = await json<Message>(
      await api.get(`/messages/${id}`, { html: html ? 'true' : undefined }),
    )
    emit(ports, format, message, (body) => renderMessage(body, html))
  },
}

const raw: Verb = {
  name: 'raw',
  synopsis: 'raw <id>',
  summary: 'the RFC 822 source to stdout',
  options: {},
  min: 1,
  max: 1,
  example: 'mail raw 42 > message.eml',
  async run({ args, ports }) {
    const id = wholeArg('message id', args.positionals[0])
    const api = await connect(ports)
    ports.stdout(await (await api.get(`/messages/${id}/raw`)).text())
  },
}

const thread: Verb = {
  name: 'thread',
  synopsis: 'thread <id>',
  summary: 'the messages of one thread, oldest first',
  options: {},
  min: 1,
  max: 1,
  example: 'mail thread 7',
  async run({ args, format, ports }) {
    const id = wholeArg('thread id', args.positionals[0])
    const api = await connect(ports)
    emit(ports, format, await json<Thread>(await api.get(`/threads/${id}`)), renderThread)
  },
}

const topic: Verb = {
  name: 'topic',
  synopsis: 'topic [<id>]',
  summary: 'topics, or one topic with its messages',
  options: {
    state: { placeholder: 'open|closed', describe: 'list only: topics in this state' },
    limit: { placeholder: 'N', describe: 'list only: at most N topics' },
  },
  min: 0,
  max: 1,
  example: 'mail topic --state open --limit 10',
  async run({ args, format, ports }) {
    const [rawId] = args.positionals
    const state = choiceFlag('state', args.values.state, TOPIC_STATES)
    const limit = numberFlag('limit', args.values.limit)
    if (rawId === undefined) return topicList(ports, format, { state, limit })
    if (state !== undefined || limit !== undefined) {
      throw new CliError('--state and --limit apply to the topic list, not to one topic', 2)
    }
    const id = wholeArg('topic id', rawId)
    const api = await connect(ports)
    emit(ports, format, await json<TopicDetail>(await api.get(`/topics/${id}`)), renderTopic)
  },
}

async function topicList(ports: CliPorts, format: Format, query: Query): Promise<void> {
  const api = await connect(ports)
  const body = await json<{ readonly topics: readonly Topic[] }>(await api.get('/topics', query))
  emit(ports, format, body, (list) => renderTopics(list.topics))
}

const attachments: Verb = {
  name: 'attachments',
  synopsis: 'attachments <id>',
  summary: 'the attachments of one message',
  options: {},
  min: 1,
  max: 1,
  example: 'mail attachments 42',
  async run({ args, format, ports }) {
    const id = wholeArg('message id', args.positionals[0])
    const api = await connect(ports)
    const body = await json<{ readonly attachments: readonly AttachmentInfo[] }>(
      await api.get(`/messages/${id}/attachments`),
    )
    emit(ports, format, body, (list) => renderAttachments(list.attachments))
  },
}

const attachment: Verb = {
  name: 'attachment',
  synopsis: 'attachment <id> [<ordinal>]',
  summary: "download an attachment, or all of a message's, or print the text read from one",
  options: {
    out: {
      placeholder: 'PATH',
      describe:
        'a file (one attachment) or a directory (any number); default: the filename in the current directory',
    },
    force: { describe: 'overwrite an existing file' },
    text: { describe: 'print the text extracted from the attachment instead of saving it' },
  },
  min: 1,
  max: 2,
  example: 'mail attachment 42 --out ~/Downloads',
  async run({ args, ports }) {
    const id = wholeArg('message id', args.positionals[0])
    const ordinal =
      args.positionals[1] === undefined
        ? undefined
        : wholeArg('attachment ordinal', args.positionals[1])
    const api = await connect(ports)
    if (args.switches.has('text')) {
      if (ordinal === undefined) throw new CliError('--text needs an attachment ordinal', 2)
      const body = await json<AttachmentText>(
        await api.get(`/messages/${id}/attachments/${ordinal}/text`),
      )
      ports.stdout(renderAttachmentText(body))
      return
    }
    const ordinals = ordinal === undefined ? await fileOrdinals(api, id) : [ordinal]
    const out = args.values.out === undefined ? undefined : resolve(ports.cwd, args.values.out)
    const directory =
      out === undefined ||
      (args.values.out?.endsWith('/') ?? false) ||
      (await ports.isDirectory(out))
    if (!directory && ordinals.length !== 1) {
      throw new CliError('--out names a file; give a directory to save several attachments', 2)
    }
    const used = new Set<string>()
    for (const next of ordinals) {
      const response = await api.get(`/messages/${id}/attachments/${next}`)
      const bytes = new Uint8Array(await response.arrayBuffer())
      const expected = response.headers.get('x-content-sha256')
      const actual = createHash('sha256').update(bytes).digest('hex')
      if (expected !== null && expected !== actual) {
        throw new CliError(`attachment ${next}: checksum differs from what the core sent`, 1)
      }
      const fallback = `attachment-${id}-${next}`
      const name = attachmentFileName(response.headers.get('content-disposition'), fallback)
      const unique = used.has(name) ? `${next}-${name}` : name
      used.add(name)
      const target = directory ? resolve(out ?? ports.cwd, unique) : (out ?? '')
      if (!(await ports.writeFile(target, bytes, args.switches.has('force')))) {
        throw new CliError(`${target} exists; pass --force to overwrite`, 1)
      }
      ports.stdout(
        `saved ${target} (${bytes.length} bytes${expected === null ? '' : `, sha256 ${actual}`})\n`,
      )
    }
  },
}

/** The ordinals of a message's attachments that are files (not inline parts). */
async function fileOrdinals(api: MailApi, id: string, only?: (item: AttachmentInfo) => boolean) {
  const body = await json<{ readonly attachments: readonly AttachmentInfo[] }>(
    await api.get(`/messages/${id}/attachments`),
  )
  const found = body.attachments.filter((item) => !item.inline && (only?.(item) ?? true))
  if (found.length === 0) throw new CliError('the message has no attachment to take', 3)
  return found.map((item) => String(item.ordinal))
}

const exportDocument: Verb = {
  name: 'export',
  synopsis: 'export <id> [<ordinal>]',
  summary:
    'hand a PDF attachment to the Dokumente inbox (Eingang/Mail); without an ordinal, every PDF of the message',
  options: {},
  min: 1,
  max: 2,
  example: 'mail export 42 1',
  async run({ args, format, ports }) {
    const id = wholeArg('message id', args.positionals[0])
    const api = await connect(ports)
    const ordinals =
      args.positionals[1] === undefined
        ? await fileOrdinals(api, id, isPdf)
        : [wholeArg('attachment ordinal', args.positionals[1])]
    const results: { ordinal: string; status: string; sha256: string; name: string | null }[] = []
    for (const ordinal of ordinals) {
      const done = await json<ExportResult>(
        await api.post(`/messages/${id}/attachments/${ordinal}/export`),
      )
      results.push({ ordinal, ...done })
    }
    emit(ports, format, { exported: results }, (body) =>
      body.exported
        .map(
          (item) =>
            `${item.ordinal}  ${item.status}  ${item.sha256.slice(0, 12)}  ${oneLine(item.name ?? '-')}\n`,
        )
        .join(''),
    )
  },
}

const accounts: Verb = {
  name: 'accounts',
  synopsis: 'accounts',
  summary: 'accounts, their sync state and mailboxes',
  options: {},
  min: 0,
  max: 0,
  example: 'mail accounts',
  async run({ format, ports }) {
    const api = await connect(ports)
    const body = await json<{ readonly accounts: readonly Account[] }>(await api.get('/accounts'))
    emit(ports, format, body, (list) => renderAccounts(list.accounts))
  },
}

const cleanup: Verb = {
  name: 'cleanup',
  synopsis: 'cleanup',
  summary: 'senders or mailing lists by volume, or the new list-like senders of the last days',
  options: {
    account: {
      placeholder: 'ACCOUNT',
      describe: 'one account (default: every account, top N each)',
    },
    kind: { placeholder: 'sender|list', describe: 'group by sender (default) or by List-Id' },
    order: {
      placeholder: 'count|size|last',
      describe: 'rank by messages (default), bytes or last date',
    },
    limit: { placeholder: 'N', describe: 'rows per account, 1 to 500 (default 50)' },
    new: { describe: 'only list-like senders whose first mail is recent and that have no rule' },
    days: { placeholder: 'N', describe: 'with --new: how many days back (default 7)' },
  },
  min: 0,
  max: 0,
  example: 'mail cleanup --account me@example.com --order size --limit 20',
  async run({ args, format, ports }) {
    const { values, switches } = args
    const api = await connect(ports)
    const fresh = switches.has('new')
    const query: Query = {
      account: values.account,
      limit: numberFlag('limit', values.limit),
      ...(fresh
        ? { days: numberFlag('days', values.days) }
        : {
            kind: choiceFlag('kind', values.kind, KINDS),
            order: choiceFlag('order', values.order, ORDERS),
          }),
    }
    const body = await json<{ readonly rows: readonly ReportRow[] }>(
      await api.get(fresh ? '/cleanup/new-senders' : '/cleanup/report', query),
    )
    emit(ports, format, body, (report) => renderReport(report.rows))
  },
}

const propose: Verb = {
  name: 'propose',
  synopsis: 'propose <address-or-list-id>',
  summary: 'propose a cleanup batch for one sender or list; only the owner can run it, in the app',
  options: {
    account: { placeholder: 'ACCOUNT', describe: 'the account the mail is in (required)' },
    kind: { placeholder: 'sender|list', describe: 'sender (default) or list' },
    action: {
      placeholder: 'ACTION',
      describe: 'trash, unsubscribe or trash_unsubscribe (required)',
    },
  },
  min: 1,
  max: 1,
  example: 'mail propose news@example.com --account me@example.com --action trash_unsubscribe',
  async run({ args, format, ports }) {
    const { values, positionals } = args
    const account = values.account
    const action = choiceFlag('action', values.action, ACTIONS)
    if (account === undefined || action === undefined) {
      throw new CliError('mail propose: --account and --action are required', 2)
    }
    const api = await connect(ports)
    const batch = await json<CleanupBatch>(
      await api.post('/cleanup/proposals', {
        account,
        kind: choiceFlag('kind', values.kind, KINDS) ?? 'sender',
        key: positionals[0],
        action,
      }),
    )
    emit(ports, format, batch, renderBatch)
  },
}

const batches: Verb = {
  name: 'batches',
  synopsis: 'batches [<id>]',
  summary: 'cleanup batches (proposals and their results), or one with its preview',
  options: {
    status: {
      placeholder: 'STATUS',
      describe: 'list only: proposed, running, executed, failed or dismissed',
    },
    limit: { placeholder: 'N', describe: 'list only: at most N batches' },
  },
  min: 0,
  max: 1,
  example: 'mail batches --status proposed',
  async run({ args, format, ports }) {
    const [rawId] = args.positionals
    const api = await connect(ports)
    if (rawId !== undefined) {
      const id = wholeArg('batch id', rawId)
      emit(
        ports,
        format,
        await json<CleanupBatch>(await api.get(`/cleanup/batches/${id}`)),
        renderBatch,
      )
      return
    }
    const body = await json<{ readonly batches: readonly CleanupBatch[] }>(
      await api.get('/cleanup/batches', {
        status: choiceFlag('status', args.values.status, BATCH_STATES),
        limit: numberFlag('limit', args.values.limit),
      }),
    )
    emit(ports, format, body, (list) => renderBatches(list.batches))
  },
}

export const VERBS: readonly Verb[] = [
  search,
  read,
  raw,
  thread,
  topic,
  attachments,
  attachment,
  exportDocument,
  accounts,
  cleanup,
  propose,
  batches,
]

export function findVerb(name: string): Verb | undefined {
  return VERBS.find((verb) => verb.name === name)
}

/** The API's JSON is typed by the contract in types.ts: this is the one boundary where that shape is trusted. */
async function json<T>(response: Response): Promise<T> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the API contract in types.ts is the type at this boundary
  return (await response.json()) as T
}

/** JSON is the API's body unchanged, pretty-printed; text is the render. */
function emit<T>(ports: CliPorts, format: Format, body: T, render: (body: T) => string): void {
  ports.stdout(format === 'json' ? `${JSON.stringify(body, null, 2)}\n` : render(body))
}
