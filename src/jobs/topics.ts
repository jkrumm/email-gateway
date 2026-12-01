import type { Database } from 'bun:sqlite'
import type { JobQueue } from '../db/jobs'
import type { MessagesRepo } from '../db/messages'
import type { AssignableMessage, TopicsRepo } from '../db/topics'
import {
  accountsRepo as defaultAccounts,
  messagesRepo as defaultMessages,
  topicsRepo as defaultTopics,
} from '../db/mail-index'
import type { AccountsRepo } from '../db/accounts'
import { senderOrganisation } from '../enrich/sender-organisation'
import { isNoise } from '../enrich/importance'
import { assignTopic as defaultAssignTopic } from '../llm/assign-topic'
import { summarizeThread as defaultSummarizeThread } from '../llm/thread-summary'
import { getLlmConfig } from '../llm/model'
import { providerForAccountId as defaultProviderFor } from '../providers/from-env'
import type { MailProvider, MessageRef } from '../providers/port'
import type { JobHandler } from './runner'
import { log } from '../telemetry/log'
import { errorName } from '../telemetry/otel-format'

export const BACKFILL_WINDOW_MS = 90 * 24 * 60 * 60_000
// The newest members are enough to say where a long matter stands.
const SUMMARY_MESSAGE_LIMIT = 100

export interface AssignTopicPayload {
  key: string
  // Present on the one-time backfill's jobs, for its progress line.
  backfill?: { index: number; total: number }
}

export interface TopicSummaryPayload {
  id: string
}

export function enqueueAssignTopic(
  queue: Pick<JobQueue, 'enqueue'>,
  payload: AssignTopicPayload,
  now?: Date,
): void {
  queue.enqueue({ kind: 'assign_topic', payload, subjectKey: payload.key, now })
}

export function enqueueTopicSummary(queue: Pick<JobQueue, 'enqueue'>, id: string): void {
  queue.enqueue({ kind: 'topic_summary', payload: { id }, subjectKey: id })
}

// The `assign_topic` job: puts one classified inbound message into a topic.
// One model call: it picks among the candidates (or none) and rewrites the
// topic's title and summary.
export function createAssignTopicHandler({
  topics = defaultTopics,
  messages = defaultMessages,
  accounts = defaultAccounts,
  providerFor = defaultProviderFor,
  assignTopic = defaultAssignTopic,
  isLlmConfigured = () => getLlmConfig() !== null,
}: {
  topics?: TopicsRepo
  messages?: Pick<MessagesRepo, 'getMessage' | 'linkThread'>
  accounts?: Pick<AccountsRepo, 'getAccount'>
  providerFor?: (accountId: string) => MailProvider | null
  assignTopic?: typeof defaultAssignTopic
  isLlmConfigured?: () => boolean
} = {}): JobHandler {
  // A message stored before threading headers were kept has to be read once.
  // Best effort: a message that has since left the mailbox is still assigned.
  async function threadFromProvider(message: AssignableMessage): Promise<void> {
    if (message.threadKey || message.messageId) return
    const location = messages.getMessage(message.key)?.locations[0]
    const provider = providerFor(message.account)
    if (!location || !provider) return
    try {
      const full = await provider.read(location.providerRef as MessageRef)
      messages.linkThread(message.key, full)
    } catch (error) {
      log.warn('[topics] could not read threading headers', { error: errorName(error) })
    }
  }

  function logProgress(progress: AssignTopicPayload['backfill']): void {
    if (!progress) return
    const done = topics.counts()
    log.info(
      `[topics] backfill ${progress.index}/${progress.total}: ${done.topics} topics, ${done.messages} messages assigned`,
    )
  }

  return async (payload) => {
    const { key, backfill } = payload as AssignTopicPayload

    let message = topics.getAssignable(key)
    if (!message || message.direction !== 'inbound') return

    // Already filed: a re-classification may have moved its rank.
    if (message.topicId) {
      topics.refresh(message.topicId)
      logProgress(backfill)
      return
    }
    // The classify job enqueues this again once there is something to go by.
    if (!message.classified || !isLlmConfigured()) return

    if (backfill) {
      await threadFromProvider(message)
      message = topics.getAssignable(key)!
    }

    const organisation = senderOrganisation({
      fromAddress: message.fromAddress,
      toAddresses: message.toAddresses,
      ownAddress: accounts.getAccount(message.account)?.address ?? '',
    })
    const noise = isNoise(message.category)
    const threadTopic = message.threadKey
      ? topics.topicOfThread(message.threadKey, { noise })
      : null
    const candidates = threadTopic
      ? [threadTopic]
      : organisation
        ? topics.candidates({ organisation, date: message.date, noise })
        : []

    const outcome = await assignTopic({
      message: {
        fromAddress: message.fromAddress,
        subject: message.subject,
        date: message.date,
        category: message.category,
        summary: message.summary,
      },
      candidates,
      assigned: threadTopic ? 0 : null,
    })
    // Thrown so the runner retries on its backoff ladder.
    if (!outcome.ok) throw new Error(outcome.error)

    // Another job for this message (a re-classification during a deploy's
    // two-container overlap) may have filed it while the model answered.
    if (topics.getAssignable(key)?.topicId) return

    topics.assign({
      key,
      topicId: outcome.candidate === null ? null : (candidates[outcome.candidate]?.id ?? null),
      organisation,
      title: outcome.title,
      summary: outcome.summary,
    })
    logProgress(backfill)
  }
}

// Rebuilds a topic's cached summary from its messages' own summaries, after the
// owner merged or split it.
export function createTopicSummaryHandler({
  topics = defaultTopics,
  summarize = defaultSummarizeThread,
  isLlmConfigured = () => getLlmConfig() !== null,
}: {
  topics?: TopicsRepo
  summarize?: typeof defaultSummarizeThread
  isLlmConfigured?: () => boolean
} = {}): JobHandler {
  return async (payload) => {
    const { id } = payload as TopicSummaryPayload
    if (!topics.getTopic(id) || !isLlmConfigured()) return

    const outcome = await summarize({
      messages: topics
        .listTopicMessages(id)
        .slice(-SUMMARY_MESSAGE_LIMIT)
        .map((message) => ({
          fromAddress: message.fromAddress,
          subject: message.subject,
          date: message.date,
          direction: message.direction,
          summary: message.summary,
        })),
    })
    if (!outcome.ok) throw new Error(outcome.error)
    topics.updateText(id, { summary: outcome.summary })
  }
}

// Where the backfill stands; the first run has none of it.
export interface TopicBackfillPayload {
  since?: string
  after?: { date: string; key: string }
  index?: number
  total?: number
}

// The one-time backfill, oldest first so a topic grows in the order the matter
// happened. One message per run: it queues that message's job and then its own
// next step, so mail that arrives meanwhile is claimed in between instead of
// waiting behind the whole backlog on the shared lane. Safe to run twice — an
// already-filed message is left where it is.
export function createTopicBackfillHandler({
  topics = defaultTopics,
  queue,
  enqueueClassify,
  now = () => new Date(),
}: {
  topics?: Pick<TopicsRepo, 'nextUnassigned' | 'countUnassigned'>
  queue: Pick<JobQueue, 'enqueue'>
  enqueueClassify: (key: string) => void
  now?: () => Date
}): JobHandler {
  return async (payload) => {
    const state = (payload ?? {}) as TopicBackfillPayload
    const start = now()
    const since = state.since ?? new Date(start.getTime() - BACKFILL_WINDOW_MS).toISOString()
    const total = state.total ?? topics.countUnassigned(since)
    if (state.total === undefined) log.info(`[topics] backfill queued: ${total} messages`)

    const message = topics.nextUnassigned(since, state.after)
    if (!message) {
      log.info('[topics] backfill: every message queued')
      return
    }

    const index = (state.index ?? 0) + 1
    // Classifying files it too.
    if (message.classified) {
      enqueueAssignTopic(queue, { key: message.key, backfill: { index, total } }, start)
    } else {
      enqueueClassify(message.key)
    }
    // A later timestamp: the queue claims oldest created_at first.
    queue.enqueue({
      kind: 'topic_backfill',
      payload: {
        since,
        total,
        index,
        after: { date: message.date, key: message.key },
      } satisfies TopicBackfillPayload,
      subjectKey: 'topics-v1',
      now: new Date(now().getTime() + 1),
    })
  }
}

// Enqueues the backfill at boot unless one was ever queued: the jobs table is
// its record.
export function ensureTopicBackfill(db: Database, queue: Pick<JobQueue, 'enqueue'>): boolean {
  const existing = db.query("SELECT 1 FROM jobs WHERE kind = 'topic_backfill' LIMIT 1").get()
  if (existing) return false
  queue.enqueue({ kind: 'topic_backfill', payload: {}, subjectKey: 'topics-v1' })
  return true
}
