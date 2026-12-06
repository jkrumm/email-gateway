import { createFileRoute, linkOptions } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { navTarget } from 'basalt-ui/router'
import { Page, PageBar } from 'basalt-ui/page'
import { col, DataTable, useDataTable } from 'basalt-ui/table'
import { templatesQuery } from '../../queries/mail'
import type { Template } from '../../lib/types'

export const Route = createFileRoute('/_app/templates/')({
  component: TemplatesPage,
})

const c = col<Template>()

const columns = [
  c.entity('name', {
    header: 'Name',
    href: (row) => navTarget(linkOptions({ to: '/templates/$id', params: { id: row.id } })),
  }),
  c.text('id', { header: 'Template ID', quiet: true }),
  c.date('lastTestSendAt', { header: 'Last test send' }),
]

function TemplatesPage() {
  const query = useQuery(templatesQuery)

  const table = useDataTable({
    id: 'templates',
    label: 'Templates',
    errorTitle: 'Could not load templates.',
    columns,
    data: query.data,
    phase: query,
    getRowId: (row) => row.id,
    mode: { kind: 'client' },
    empty: { cause: 'No templates registered.' },
  })

  return (
    <Page area="templates">
      <PageBar title="Templates" />
      <DataTable table={table} />
    </Page>
  )
}
