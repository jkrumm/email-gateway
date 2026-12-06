import { createFileRoute, linkOptions } from '@tanstack/react-router'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useControl } from 'basalt-ui'
import { filterSlot, spec } from 'basalt-ui/controls'
import { Page, PageBar } from 'basalt-ui/page'
import { defineControls, field, navTarget } from 'basalt-ui/router'
import { col, DataTable, useDataTable } from 'basalt-ui/table'
import { Button } from 'basalt-ui/ui/button'
import { CATEGORIES } from '../../../../src/enrich/categories'
import { IMPORTANCE_LEVELS, importanceLevel, importanceTone } from '../../lib/importance'
import type { Topic } from '../../lib/types'
import { accountsQuery, topicsQuery } from '../../queries/mail'

const CATEGORY_OPTIONS = ['all', ...CATEGORIES] as const

const topics = defineControls({
  id: 'topics',
  scope: 'page',
  fields: {
    needsMe: field.boolean(false),
    openOnly: field.boolean(false),
    showHidden: field.boolean(false),
    category: field.enum(CATEGORY_OPTIONS, 'all').labels({ all: 'All' }),
    account: field.string(''),
  },
})

export const Route = createFileRoute('/_app/topics/')({
  validateSearch: topics.validateSearch,
  search: { middlewares: topics.middlewares },
  component: TopicsPage,
})

interface TopicRow {
  id: string
  title: string
  summary: string
  needsMe: boolean
  closed: boolean
  importance: (typeof IMPORTANCE_LEVELS)[number]
  organisation: string
  messageCount: number
  lastAt: string
}

const c = col<TopicRow>()

const columns = [
  c.status('importance', {
    header: 'Importance',
    options: IMPORTANCE_LEVELS,
    tone: importanceTone,
  }),
  c.entity('title', {
    header: 'Topic',
    href: (row) => navTarget(linkOptions({ to: '/topics/$id', params: { id: row.id } })),
    sub: (row) => row.summary,
    tag: (row) =>
      row.needsMe
        ? { label: 'needs me', tone: 'warn' }
        : row.closed
          ? { label: 'closed', tone: 'neutral' }
          : null,
  }),
  c.text('organisation', { header: 'From' }),
  c.number('messageCount', { header: 'Mails' }),
  c.date('lastAt', { header: 'Last mail' }),
]

function toRow(topic: Topic): TopicRow {
  return {
    id: topic.id,
    title: topic.title,
    summary: topic.summary,
    needsMe: topic.needsMe,
    closed: topic.state === 'closed',
    importance: importanceLevel(topic.importance),
    organisation: topic.organisation ?? '—',
    messageCount: topic.messageCount,
    lastAt: topic.lastAt,
  }
}

function TopicsPage() {
  const [needsMe] = useControl(topics.field.needsMe)
  const [showHidden] = useControl(topics.field.showHidden)
  const [openOnly] = useControl(topics.field.openOnly)
  const [category] = useControl(topics.field.category)
  const [account] = useControl(topics.field.account)

  const accounts = useQuery(accountsQuery)
  const query = useInfiniteQuery(
    topicsQuery({
      needs_me: needsMe ? '1' : undefined,
      min_importance: showHidden ? 0 : undefined,
      state: openOnly ? 'open' : undefined,
      category: category === 'all' ? undefined : category,
      account: account || undefined,
    }),
  )

  const table = useDataTable({
    id: 'topics',
    label: 'Topics',
    errorTitle: 'Could not load topics.',
    columns,
    data: query.data?.pages.flatMap((page) => page.rows.map(toRow)),
    phase: query,
    getRowId: (row) => row.id,
    mode: { kind: 'client' },
    empty: { cause: 'No topics match these filters.' },
  })

  const accountOptions = [
    { value: '', label: 'All' },
    ...(accounts.data?.map((entry) => ({
      value: entry.id,
      label: `${entry.provider} · ${entry.address}`,
    })) ?? []),
  ]

  return (
    <Page area="topics">
      <PageBar
        title="Topics"
        controls={filterSlot([
          spec(topics.field.needsMe, 'Needs me'),
          spec(topics.field.openOnly, 'Open only'),
          spec(topics.field.showHidden, 'Show hidden'),
          spec(topics.field.category, 'Category', { clearable: true }),
          spec(topics.field.account, 'Account', { options: accountOptions, clearable: true }),
        ])}
      />
      <DataTable table={table} />
      {query.hasNextPage ? (
        <Button loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
          Load more
        </Button>
      ) : null}
    </Page>
  )
}
