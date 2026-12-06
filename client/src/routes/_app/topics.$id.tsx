import { createFileRoute, linkOptions } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { Facts, Page, PageBar, QueryState, Section } from 'basalt-ui/page'
import { navTarget } from 'basalt-ui/router'
import { col, DataTable, useDataTable } from 'basalt-ui/table'
import { Badge } from 'basalt-ui/ui/badge'
import { useDateTime } from '../../lib/format'
import { importanceLevel, importanceTone } from '../../lib/importance'
import type { TopicMessage } from '../../lib/types'
import { topicQuery } from '../../queries/mail'

export const Route = createFileRoute('/_app/topics/$id')({ component: TopicPage })

interface MessageRow {
  key: string
  subject: string
  fromAddress: string
  date: string
  category: string
  actionRequired: boolean
  summary: string
}

const c = col<MessageRow>()

const columns = [
  c.entity('subject', {
    header: 'Mail',
    href: (row) => navTarget(linkOptions({ to: '/messages/$key', params: { key: row.key } })),
    sub: (row) => row.summary,
    tag: (row) => (row.actionRequired ? { label: 'action', tone: 'warn' } : null),
  }),
  c.text('fromAddress', { header: 'From' }),
  c.text('category', { header: 'Category' }),
  c.date('date', { header: 'Date' }),
]

function toRow(message: TopicMessage): MessageRow {
  return {
    key: message.key,
    subject: message.subject ?? '(no subject)',
    fromAddress: message.fromAddress ?? '—',
    date: message.date,
    category: message.category ?? 'unclassified',
    actionRequired: Boolean(message.actionRequired),
    summary: message.summary ?? 'Not classified yet.',
  }
}

function TopicPage() {
  const { id } = Route.useParams()
  const query = useQuery(topicQuery(id))
  const formatDate = useDateTime()

  const table = useDataTable({
    id: 'topic-messages',
    label: 'Mails in this topic',
    columns,
    data: query.data?.messages.map(toRow),
    phase: query,
    getRowId: (row) => row.key,
    mode: { kind: 'client' },
    empty: { cause: 'This topic has no mails.' },
  })

  const topic = query.data?.topic
  const level = topic ? importanceLevel(topic.importance) : null

  return (
    <Page area="topics">
      <PageBar
        title={topic?.title ?? 'Topic'}
        parent={{
          label: 'Topics',
          href: navTarget(linkOptions({ to: '/topics' })),
        }}
        identity={
          topic && level
            ? {
                tags: (
                  <>
                    <Badge tone={importanceTone(level)}>{level}</Badge>
                    {topic.needsMe ? <Badge tone="warn">needs me</Badge> : null}
                    <Badge>{topic.state}</Badge>
                  </>
                ),
              }
            : undefined
        }
      />
      <QueryState phase={query} label="this topic">
        <div className="flex flex-col gap-6">
          {topic ? (
            <Facts
              rows={[
                { label: 'Summary', value: topic.summary },
                {
                  label: 'Mails',
                  value: `${topic.messageCount} mail${topic.messageCount === 1 ? '' : 's'}`,
                },
                { label: 'First mail', value: formatDate(topic.firstAt) },
                { label: 'Last mail', value: formatDate(topic.lastAt) },
              ]}
            />
          ) : null}
          <Section title="Mails">
            <DataTable table={table} />
          </Section>
        </div>
      </QueryState>
    </Page>
  )
}
