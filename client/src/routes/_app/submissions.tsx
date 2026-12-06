import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { Page, PageBar } from 'basalt-ui/page'
import { col, DataTable, useDataTable } from 'basalt-ui/table'
import { submissionsQuery } from '../../queries/mail'
import type { Submission } from '../../lib/types'

export const Route = createFileRoute('/_app/submissions')({
  component: SubmissionsPage,
})

interface SubmissionRow {
  id: string
  receivedAt: string
  source: string
  verdict: Submission['verdict']
  confidence: number
  delivered: boolean
  jev: 'agrees' | 'differs' | 'pending'
  jevVerdict: string | null
  message: string
}

function messageOf(submission: Submission): string {
  const value = submission.submission.message
  return typeof value === 'string' ? value : ''
}

function jevOf(submission: Submission): SubmissionRow['jev'] {
  if (!submission.jev?.verdict) return 'pending'
  return submission.jev.verdict === submission.verdict ? 'agrees' : 'differs'
}

const c = col<SubmissionRow>()

const columns = [
  c.date('receivedAt', { header: 'Received' }),
  c.text('source', { header: 'Source' }),
  c.status('verdict', {
    header: 'Verdict',
    options: ['legit', 'spam', 'marketing'],
    tone: (value) => (value === 'legit' ? 'good' : value === 'spam' ? 'bad' : 'warn'),
  }),
  c.number('confidence', { header: 'Confidence', unit: '%', digits: 0 }),
  c.boolean('delivered', { header: 'Delivered' }),
  c.status('jev', {
    header: 'Jev',
    options: ['agrees', 'differs', 'pending'],
    labels: { agrees: 'agrees', differs: 'differs', pending: 'not yet judged' },
    tone: (value) => (value === 'agrees' ? 'good' : value === 'differs' ? 'bad' : 'neutral'),
    sub: (row) => row.jevVerdict,
  }),
  c.text('message', { header: 'Message', quiet: true }),
]

function SubmissionsPage() {
  const query = useQuery(submissionsQuery)

  const rows: SubmissionRow[] = (query.data?.data ?? []).map((submission) => ({
    id: submission.id,
    receivedAt: submission.receivedAt,
    source: submission.source,
    verdict: submission.verdict,
    confidence: Math.round(submission.confidence * 100),
    delivered: submission.delivered,
    jev: jevOf(submission),
    jevVerdict: submission.jev?.verdict ?? null,
    message: messageOf(submission) || submission.reason,
  }))

  const table = useDataTable({
    id: 'submissions',
    label: 'Spam filter',
    errorTitle: 'Could not load submissions.',
    columns,
    data: rows,
    phase: query,
    getRowId: (row) => row.id,
    mode: { kind: 'client' },
    empty: { cause: 'No submissions recorded.' },
  })

  return (
    <Page area="submissions">
      <PageBar title="Spam filter" />
      <DataTable table={table} />
    </Page>
  )
}
