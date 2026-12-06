import { createFileRoute, linkOptions } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { notify, useControl } from 'basalt-ui'
import { CodeBlock } from 'basalt-ui/content'
import { EmptyState, Facts, Page, PageBar, QueryState, Section } from 'basalt-ui/page'
import { defineControls, field, navTarget } from 'basalt-ui/router'
import { col, DataTable, useDataTable } from 'basalt-ui/table'
import { Button } from 'basalt-ui/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from 'basalt-ui/ui/collapsible'
import { Send } from 'lucide-react'
import { testSendTemplate } from '../../lib/api'
import { useDateTime } from '../../lib/format'
import type { SendLogEntry } from '../../lib/types'
import { sendLogQuery, templatePreviewQuery, templatesQuery } from '../../queries/mail'

// Memory lane: the preview width never needs to be linkable or survive a reload.
const preview = defineControls({
  id: 'template-preview',
  scope: 'page',
  fields: {
    width: field.enum(['375', '600'], '600', { url: false }),
  },
})

export const Route = createFileRoute('/_app/templates/$id')({
  validateSearch: preview.validateSearch,
  search: { middlewares: preview.middlewares },
  component: TemplatePage,
})

const STATUSES = ['queued', 'sent', 'delivered', 'bounced', 'complained', 'other'] as const

interface SendLogRow {
  id: string
  createdAt: string
  recipients: string
  status: (typeof STATUSES)[number]
  statusText: string | null
  requestedBy: string
}

function statusOf(status: string | null): SendLogRow['status'] {
  if (status === null) return 'queued'
  return STATUSES.find((known) => known === status) ?? 'other'
}

function toRow(entry: SendLogEntry): SendLogRow {
  const status = statusOf(entry.status)
  return {
    id: entry.id,
    createdAt: entry.createdAt,
    recipients: entry.recipients.join(', ') || '—',
    status,
    statusText: status === 'other' ? entry.status : null,
    requestedBy: entry.requestedBy,
  }
}

const c = col<SendLogRow>()

const columns = [
  c.date('createdAt', { header: 'Sent' }),
  c.text('recipients', { header: 'Recipients' }),
  c.status('status', {
    header: 'Status',
    options: STATUSES,
    tone: (value) =>
      value === 'delivered'
        ? 'good'
        : value === 'bounced' || value === 'complained'
          ? 'bad'
          : value === 'sent'
            ? 'info'
            : 'neutral',
    sub: (row) => row.statusText,
  }),
  c.text('requestedBy', { header: 'Requested by' }),
]

function TemplatePreview({ id, previewProps }: { id: string; previewProps: unknown }) {
  const [width] = useControl(preview.field.width)
  const query = useQuery(templatePreviewQuery(id, width))
  const previewUrl = `/api/templates/${encodeURIComponent(id)}/preview?width=${encodeURIComponent(width)}`

  return (
    <Section title="Preview" tabs={{ state: preview.field.width, label: 'Preview width' }}>
      <QueryState phase={query} label="the preview" tier="section">
        <div className={width === '375' ? 'max-w-sm' : 'max-w-2xl'}>
          <iframe
            title="template preview"
            sandbox=""
            srcDoc={query.data}
            className="h-120 w-full"
          />
        </div>
      </QueryState>
      <Collapsible>
        <div className="flex gap-2">
          <Button variant="ghost" render={<a href={previewUrl} target="_blank" rel="noreferrer" />}>
            Open raw HTML
          </Button>
          <CollapsibleTrigger render={<Button variant="ghost" />}>Preview props</CollapsibleTrigger>
        </div>
        <CollapsibleContent>
          <CodeBlock lang="json" code={JSON.stringify(previewProps, null, 2)} />
        </CollapsibleContent>
      </Collapsible>
    </Section>
  )
}

function TemplatePage() {
  const { id } = Route.useParams()
  const queryClient = useQueryClient()
  const formatDate = useDateTime()

  const templates = useQuery(templatesQuery)
  const sendLog = useQuery(sendLogQuery(id))

  const testSend = useMutation({
    mutationFn: () => testSendTemplate(id),
    onSuccess: async () => {
      notify('success', { message: 'Test send queued.' })
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: templatesQuery.queryKey }),
        queryClient.invalidateQueries({ queryKey: sendLogQuery(id).queryKey }),
      ])
    },
    onError: (error) => notify('error', { message: `Test send failed: ${error.message}` }),
  })

  const table = useDataTable({
    id: 'send-log',
    label: 'Send log',
    errorTitle: 'Could not load the send log.',
    columns,
    data: sendLog.data?.data.map(toRow),
    phase: sendLog,
    getRowId: (row) => row.id,
    mode: { kind: 'client' },
    empty: { cause: 'No sends recorded for this template.' },
  })

  const template = templates.data?.find((entry) => entry.id === id)
  const hasMore = sendLog.data?.nextCursor != null

  return (
    <Page area="templates">
      <PageBar
        title={template?.name ?? 'Template'}
        parent={{ label: 'Templates', href: navTarget(linkOptions({ to: '/templates' })) }}
        identity={template ? { subtitle: template.id } : undefined}
        actions={[
          {
            id: 'test-send',
            label: 'Send test',
            icon: Send,
            primary: true,
            onClick: () => {
              if (!testSend.isPending) testSend.mutate()
            },
          },
        ]}
      />
      <QueryState phase={templates} label="templates">
        {template ? (
          <div className="flex flex-col gap-6">
            <Facts
              rows={[{ label: 'Last test send', value: formatDate(template.lastTestSendAt) }]}
            />
            <TemplatePreview id={id} previewProps={template.previewProps} />
            <Section
              title="Send log"
              summary={
                hasMore
                  ? `The most recent ${sendLog.data?.data.length} sends; more are not shown.`
                  : undefined
              }
            >
              <DataTable table={table} />
            </Section>
          </div>
        ) : (
          <EmptyState cause={`No template with id ${id}.`} />
        )}
      </QueryState>
    </Page>
  )
}
