import { resolve } from 'node:path'
import { choiceFlag, numberFlag, wholeArg, type OptionSpec, type ParsedArgs } from './args.ts'
import { connect, type Query } from './api.ts'
import { attachmentFileName } from './download.ts'
import { CliError, type CliPorts } from './ports.ts'
import {
  renderAccounts,
  renderAttachments,
  renderMessage,
  renderSearch,
  renderThread,
  renderTopic,
  renderTopics,
} from './render.ts'
import type {
  Account,
  AttachmentInfo,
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
  synopsis: 'attachment <id> <ordinal>',
  summary: 'download one attachment',
  options: {
    out: {
      placeholder: 'PATH',
      describe: 'where to write it (default: its filename in the current directory)',
    },
    force: { describe: 'overwrite an existing file' },
  },
  min: 2,
  max: 2,
  example: 'mail attachment 42 1 --out invoice.pdf',
  async run({ args, ports }) {
    const id = wholeArg('message id', args.positionals[0])
    const ordinal = wholeArg('attachment ordinal', args.positionals[1])
    const api = await connect(ports)
    const response = await api.get(`/messages/${id}/attachments/${ordinal}`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    const fallback = `attachment-${id}-${ordinal}`
    const name =
      args.values.out ?? attachmentFileName(response.headers.get('content-disposition'), fallback)
    const target = resolve(ports.cwd, name)
    if (!(await ports.writeFile(target, bytes, args.switches.has('force')))) {
      throw new CliError(`${target} exists; pass --force to overwrite`, 1)
    }
    ports.stdout(`saved ${target} (${bytes.length} bytes)\n`)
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

export const VERBS: readonly Verb[] = [
  search,
  read,
  raw,
  thread,
  topic,
  attachments,
  attachment,
  accounts,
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
