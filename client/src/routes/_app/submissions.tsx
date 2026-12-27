import { createFileRoute } from '@tanstack/react-router'
import { useInfiniteQuery } from '@tanstack/react-query'
import { useControl } from 'basalt-ui'
import { filter, filters } from 'basalt-ui/controls'
import { Page, PageBar } from 'basalt-ui/page'
import { defineControls, field } from 'basalt-ui/router'
import { col, DataTable, useDataTable } from 'basalt-ui/table'
import { submissionsQuery } from '../../queries/mail'
import type { Submission } from '../../lib/types'

const controls = defineControls({
  id: 'submissions',
  scope: 'page',
  fields: {
    verdict: field.enum(['all', 'legit', 'spam', 'marketing'], 'all'),
  },
})

export const Route = createFileRoute('/_app/submissions')({
  validateSearch: controls.validateSearch,
  search: { middlewares: controls.middlewares },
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

function toRow(submission: Submission): SubmissionRow {
  return {
    id: submission.id,
    receivedAt: submission.receivedAt,
    source: submission.source,
    verdict: submission.verdict,
    confidence: Math.round(submission.confidence * 100),
    delivered: submission.delivered,
    jev: jevOf(submission),
    jevVerdict: submission.jev?.verdict ?? null,
    message: messageOf(submission) || submission.reason,
  }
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
  const [verdict] = useControl(controls.field.verdict)
  const reset = controls.useReset()
  const query = useInfiniteQuery(submissionsQuery(verdict))

  const rows = query.data?.pages.flatMap((page) => page.data).map(toRow)

  const table = useDataTable({
    id: 'submissions',
    label: 'Spam filter',
    errorTitle: 'Could not load submissions.',
    columns,
    data: rows,
    phase: query,
    getRowId: (row) => row.id,
    mode: {
      kind: 'server',
      cursor: { hasNext: query.hasNextPage, fetchNext: () => void query.fetchNextPage() },
    },
    empty:
      verdict === 'all'
        ? { cause: 'No submissions recorded.' }
        : { cause: `No submissions with verdict ${verdict}.`, filtered: { reset } },
  })

  return (
    <Page area="submissions">
      <PageBar
        title="Spam filter"
        controls={filters([filter(controls.field.verdict, 'Verdict')])}
      />
      <DataTable table={table} />
    </Page>
  )
}
