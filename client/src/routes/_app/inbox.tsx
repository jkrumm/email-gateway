import { createFileRoute, linkOptions } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useControl } from 'basalt-ui'
import { filterSlot, spec } from 'basalt-ui/controls'
import { Page, PageBar } from 'basalt-ui/page'
import { defineControls, field, navTarget } from 'basalt-ui/router'
import { col, DataTable, useDataTable } from 'basalt-ui/table'
import { compareMessages, isUnread, messageRowView } from '../../lib/messages'
import type { MessageRow } from '../../lib/types'
import { accountsQuery, messagesQuery } from '../../queries/mail'

const CATEGORIES = [
  'all',
  'inquiry',
  'customer',
  'support',
  'feedback',
  'invoice',
  'notification',
  'newsletter',
  'marketing',
  'spam',
  'personal',
  'other',
] as const

const PRIORITIES = ['all', 'high', 'medium', 'low'] as const

const inbox = defineControls({
  id: 'inbox',
  scope: 'page',
  fields: {
    needsMe: field.boolean(false),
    unreadOnly: field.boolean(false),
    category: field.enum(CATEGORIES, 'all').labels({ all: 'All' }),
    priority: field.enum(PRIORITIES, 'all').labels({ all: 'All' }),
    account: field.string(''),
  },
})

export const Route = createFileRoute('/_app/inbox')({
  validateSearch: inbox.validateSearch,
  search: { middlewares: inbox.middlewares },
  component: InboxPage,
})

interface InboxRow {
  key: string
  provider: string
  from: string
  unread: boolean
  subject: string
  actionRequired: boolean
  category: string
  date: string
}

const c = col<InboxRow>()

const columns = [
  c.text('provider', { header: 'Account' }),
  c.entity('from', {
    header: 'From',
    tag: (row) => (row.unread ? { label: 'unread', tone: 'accent' } : null),
  }),
  c.entity('subject', {
    header: 'Subject',
    href: (row) => navTarget(linkOptions({ to: '/messages/$key', params: { key: row.key } })),
    tag: (row) => (row.actionRequired ? { label: 'action', tone: 'warn' } : null),
  }),
  c.text('category', { header: 'Category' }),
  c.date('date', { header: 'Date' }),
]

function toRow(message: MessageRow): InboxRow {
  const view = messageRowView(message)
  return {
    key: message.key,
    provider: view.provider,
    from: view.from,
    unread: view.unread,
    subject: view.subject,
    actionRequired: Boolean(view.actionRequired),
    category: view.category ?? 'unclassified',
    date: message.date ?? '',
  }
}

function InboxPage() {
  const [needsMe] = useControl(inbox.field.needsMe)
  const [unreadOnly] = useControl(inbox.field.unreadOnly)
  const [category] = useControl(inbox.field.category)
  const [priority] = useControl(inbox.field.priority)
  const [account] = useControl(inbox.field.account)

  const accounts = useQuery(accountsQuery)
  const messages = useQuery(
    messagesQuery({
      needs_me: needsMe ? '1' : undefined,
      category: category === 'all' ? undefined : category,
      account: account || undefined,
      limit: 100,
    }),
  )

  const shown = (messages.data?.rows ?? [])
    .filter((message) => (unreadOnly ? isUnread(message) : true))
    .filter((message) =>
      priority === 'all' ? true : message.classification?.priority === priority,
    )
    .toSorted(compareMessages)

  const table = useDataTable({
    id: 'inbox',
    label: 'Inbox',
    errorTitle: 'Could not load messages.',
    columns,
    data: messages.data ? shown.map(toRow) : undefined,
    phase: messages,
    getRowId: (row) => row.key,
    mode: { kind: 'client' },
    empty: { cause: 'No messages match these filters.' },
  })

  const accountOptions = [
    { value: '', label: 'All' },
    ...(accounts.data?.map((entry) => ({
      value: entry.id,
      label: `${entry.provider} · ${entry.address}`,
    })) ?? []),
  ]

  return (
    <Page area="inbox">
      <PageBar
        title="Inbox"
        controls={filterSlot(
          [
            spec(inbox.field.needsMe, 'Needs me'),
            spec(inbox.field.unreadOnly, 'Unread only'),
            spec(inbox.field.category, 'Category', { clearable: true }),
            spec(inbox.field.priority, 'Priority', { clearable: true }),
            spec(inbox.field.account, 'Account', { options: accountOptions, clearable: true }),
          ],
          { match: { shown: shown.length, total: messages.data?.rows.length ?? 0 } },
        )}
      />
      <DataTable table={table} />
    </Page>
  )
}
