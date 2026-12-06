import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { StatCard } from 'basalt-ui/cards'
import { CardGrid, Page, PageBar, Section } from 'basalt-ui/page'
import { col, DataTable, useDataTable } from 'basalt-ui/table'
import { accountsQuery, statsQuery } from '../../queries/mail'

export const Route = createFileRoute('/_app/accounts')({ component: AccountsPage })

interface AccountRow {
  id: string
  provider: string
  address: string
  lastSuccessAt: string | null
  health: 'ok' | 'failing'
  lastError: string | null
}

const c = col<AccountRow>()

const columns = [
  c.text('provider', { header: 'Provider' }),
  c.entity('address', { header: 'Address' }),
  c.date('lastSuccessAt', { header: 'Last success' }),
  c.status('health', {
    header: 'Last error',
    options: ['ok', 'failing'],
    labels: { ok: 'none', failing: 'failing' },
    tone: (value) => (value === 'failing' ? 'bad' : 'neutral'),
    sub: (row) => row.lastError,
  }),
]

function AccountsPage() {
  const accounts = useQuery(accountsQuery)
  const stats = useQuery(statsQuery)

  const rows: AccountRow[] = (accounts.data ?? []).map((account) => {
    const stored = stats.data?.accounts.find((entry) => entry.id === account.id)
    return {
      id: account.id,
      provider: account.provider,
      address: account.address,
      lastSuccessAt: stored?.lastSuccessAt ?? null,
      health: stored?.lastError ? 'failing' : 'ok',
      lastError: stored?.lastError ?? null,
    }
  })

  const table = useDataTable({
    id: 'accounts',
    label: 'Configured accounts',
    columns,
    data: rows,
    phase: accounts,
    getRowId: (row) => row.id,
    mode: { kind: 'client' },
    empty: { cause: 'No accounts are configured.' },
  })

  return (
    <Page area="accounts">
      <PageBar title="Accounts & health" />
      <CardGrid min="regular">
        <StatCard
          title="Messages (30d)"
          phase={stats}
          value={stats.data?.messages.total ?? null}
          sub={`${stats.data?.messages.inbound ?? 0} in / ${stats.data?.messages.outbound ?? 0} out`}
        />
        <StatCard
          title="Jobs pending"
          phase={stats}
          value={stats.data?.jobs.pending ?? null}
          status={
            stats.data && stats.data.jobs.failed > 0
              ? { tone: 'bad', label: `${stats.data.jobs.failed} failed` }
              : { tone: 'good', label: 'none failed' }
          }
        />
        <StatCard
          title="Accounts"
          phase={accounts}
          value={accounts.data?.length ?? null}
          sub="configured"
        />
      </CardGrid>
      <Section title="Configured accounts">
        <DataTable table={table} />
      </Section>
    </Page>
  )
}
