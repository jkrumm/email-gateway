import { useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { notify, useControl } from 'basalt-ui'
import { filterSlot, spec } from 'basalt-ui/controls'
import { Page, PageBar, QueryState } from 'basalt-ui/page'
import { defineControls, field } from 'basalt-ui/router'
import { col, DataTable, useDataTable } from 'basalt-ui/table'
import { Alert } from 'basalt-ui/ui/alert'
import { Button } from 'basalt-ui/ui/button'
import { Dialog, DialogContent } from 'basalt-ui/ui/dialog'
import {
  deleteRule,
  dismissBatch,
  executeBatch,
  keepSender,
  proposeBatch,
  setRuleArchive,
  type Batch,
  type BatchAction,
  type ReportRow,
  type Rule,
  type RuleAction,
  type UnsubscribeOffer,
} from '../../lib/cleanup'
import {
  cleanupBatchQuery,
  cleanupNewQuery,
  cleanupProposalsQuery,
  cleanupReportQuery,
  cleanupRulesQuery,
} from '../../queries/cleanup'

const cleanup = defineControls({
  id: 'cleanup',
  scope: 'page',
  fields: {
    view: field.enum(['ranked', 'new', 'proposals', 'rules'], 'ranked').labels({
      ranked: 'Senders and lists',
      new: 'New this week',
      proposals: 'Proposals',
      rules: 'Rules',
    }),
    kind: field.enum(['sender', 'list'], 'sender').labels({
      sender: 'Senders',
      list: 'Mailing lists',
    }),
    order: field.enum(['count', 'size', 'last'], 'count').labels({
      count: 'Most messages',
      size: 'Largest',
      last: 'Latest mail',
    }),
    account: field.string(''),
  },
})

export const Route = createFileRoute('/_app/cleanup')({
  validateSearch: cleanup.validateSearch,
  search: { middlewares: cleanup.middlewares },
  component: CleanupPage,
})

const ACTION_LABEL: Record<BatchAction, string> = {
  trash: 'Trash all',
  unsubscribe: 'Unsubscribe',
  trash_unsubscribe: 'Unsubscribe and trash',
}

const OFFERS = [
  'one_click',
  'link',
  'mailto',
  'none',
] as const satisfies readonly UnsubscribeOffer[]

const OFFER_LABEL: Record<UnsubscribeOffer, string> = {
  one_click: 'one-click',
  link: 'link only',
  mailto: 'mailto only',
  none: 'none',
}

const DECISIONS = ['none', 'keep', 'trash', 'unsubscribe', 'trash_unsubscribe'] as const

const DECISION_LABEL: Record<(typeof DECISIONS)[number], string> = {
  none: '—',
  keep: 'keep',
  trash: 'trash',
  unsubscribe: 'unsubscribe',
  trash_unsubscribe: 'trash unsubscribe',
}

function decisionOf(rule: { action: RuleAction } | null): (typeof DECISIONS)[number] {
  return rule ? rule.action : 'none'
}

type Mutate = {
  onAction: (row: ReportRow, action: BatchAction) => void
  onKeep: (row: ReportRow) => void
  busy: boolean
}

function CleanupPage() {
  const queryClient = useQueryClient()
  const [view] = useControl(cleanup.field.view)
  const [kind] = useControl(cleanup.field.kind)
  const [order] = useControl(cleanup.field.order)
  const [accountFilter] = useControl(cleanup.field.account)
  const account = accountFilter || null
  const [openBatch, setOpenBatch] = useState<number | null>(null)

  const everything = useQuery(cleanupReportQuery({ account, kind, order }))
  const fresh = useQuery(cleanupNewQuery(account))
  const proposals = useQuery(cleanupProposalsQuery)
  const rules = useQuery(cleanupRulesQuery)

  const accountOptions = [
    { value: '', label: 'All' },
    ...[...new Set(everything.data?.map((row) => row.account) ?? [])].map((address) => ({
      value: address,
      label: address,
    })),
  ]
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['cleanup'] })

  const propose = useMutation({
    mutationFn: proposeBatch,
    onSuccess: (batch) => {
      void refresh()
      setOpenBatch(batch.id)
    },
    onError: (error) => notify('error', { message: error.message }),
  })
  const keep = useMutation({
    mutationFn: keepSender,
    onSuccess: () => void refresh(),
    onError: (error) => notify('error', { message: error.message }),
  })

  const mutate: Mutate = {
    onAction: (row, action) =>
      propose.mutate({ account: row.account, kind: row.kind, key: row.key, action }),
    onKeep: (row) => keep.mutate({ account: row.account, kind: row.kind, key: row.key }),
    busy: propose.isPending || keep.isPending,
  }

  return (
    <Page area="cleanup">
      <PageBar
        title="Cleanup"
        tabs={{
          state: cleanup.field.view,
          label: 'Cleanup view',
          badges: { proposals: { count: proposals.data?.length ?? 0 } },
        }}
        controls={filterSlot([
          spec(cleanup.field.kind, 'Group by'),
          spec(cleanup.field.order, 'Rank by'),
          spec(cleanup.field.account, 'Account', { options: accountOptions, clearable: true }),
        ])}
      />
      <Alert tone="info">
        Nothing runs from here without a preview: every action shows the exact messages first. Trash
        moves to the provider's Trash; nothing is deleted.
      </Alert>

      {view === 'ranked' ? (
        <ReportTable id="ranked" query={everything} empty="Nothing to clean up here." {...mutate} />
      ) : null}
      {view === 'new' ? (
        <ReportTable
          id="new"
          query={fresh}
          empty="No new list-like senders in the last 7 days."
          {...mutate}
        />
      ) : null}
      {view === 'proposals' ? <ProposalsTable query={proposals} onReview={setOpenBatch} /> : null}
      {view === 'rules' ? <RulesTable query={rules} onChange={() => void refresh()} /> : null}

      <BatchDialog
        id={openBatch}
        onClose={() => {
          setOpenBatch(null)
          void refresh()
        }}
      />
    </Page>
  )
}

interface ReportTableRow {
  id: string
  key: string
  subjects: string
  account: string
  messages: number
  megabytes: number
  unreadPercent: number
  firstDate: string | null
  lastDate: string | null
  lastReplyAt: string | null
  offer: UnsubscribeOffer
  decision: (typeof DECISIONS)[number]
  source: ReportRow
}

function toReportRow(row: ReportRow): ReportTableRow {
  return {
    id: row.account + row.kind + row.key,
    key: row.key,
    subjects: row.sampleSubjects.join(' · '),
    account: row.account,
    messages: row.messages,
    megabytes: row.bytes / 1_048_576,
    unreadPercent: Math.round(row.unreadShare * 100),
    firstDate: row.firstDate,
    lastDate: row.lastDate,
    lastReplyAt: row.lastReplyAt,
    offer: row.unsubscribe,
    decision: decisionOf(row.rule),
    source: row,
  }
}

const report = col<ReportTableRow>()

const reportColumns = [
  report.entity('key', {
    header: 'Sender or list',
    width: 'content',
    sub: (row) => row.account + ' · ' + row.subjects,
  }),
  report.number('messages', { header: 'Messages' }),
  report.number('megabytes', { header: 'Size', unit: 'MB', digits: 1 }),
  report.number('unreadPercent', { header: 'Unread', unit: '%', digits: 0 }),
  report.date('firstDate', { header: 'First mail' }),
  report.date('lastDate', { header: 'Last mail' }),
  report.date('lastReplyAt', { header: 'You replied' }),
  report.status('offer', {
    header: 'Unsubscribe',
    options: OFFERS,
    labels: OFFER_LABEL,
    tone: (value) => (value === 'one_click' ? 'good' : 'neutral'),
  }),
  report.status('decision', {
    header: 'Decision',
    options: DECISIONS,
    labels: DECISION_LABEL,
    dot: false,
  }),
]

function ReportTable({
  id,
  query,
  empty,
  onAction,
  onKeep,
  busy,
}: Mutate & {
  id: string
  query: UseQueryResult<ReportRow[]>
  empty: string
}) {
  const oneClick = (row: ReportTableRow) => row.offer === 'one_click'
  const table = useDataTable({
    id: `cleanup-${id}`,
    label: 'Senders and lists',
    errorTitle: 'Could not load the report.',
    columns: [
      ...reportColumns,
      report.actions([
        {
          id: 'trash',
          label: 'Trash',
          destructive: true,
          enabled: () => !busy,
          run: (row) => onAction(row.source, 'trash'),
        },
        {
          id: 'unsubscribe',
          label: 'Unsubscribe',
          enabled: (row) => !busy && oneClick(row),
          run: (row) => onAction(row.source, 'unsubscribe'),
        },
        {
          id: 'both',
          label: 'Unsubscribe and trash',
          destructive: true,
          enabled: (row) => !busy && oneClick(row),
          run: (row) => onAction(row.source, 'trash_unsubscribe'),
        },
        {
          id: 'keep',
          label: 'Keep',
          enabled: () => !busy,
          run: (row) => onKeep(row.source),
        },
      ]),
    ],
    data: query.data?.map(toReportRow),
    phase: query,
    getRowId: (row) => row.id,
    mode: { kind: 'client' },
    variant: 'grid',
    empty: { cause: empty },
  })
  return <DataTable table={table} />
}

interface ProposalRow {
  id: string
  proposedBy: string
  what: string
  key: string
  account: string
  count: number
}

const proposal = col<ProposalRow>()

function ProposalsTable({
  query,
  onReview,
}: {
  query: UseQueryResult<Batch[]>
  onReview: (id: number) => void
}) {
  const table = useDataTable({
    id: 'cleanup-proposals',
    label: 'Proposals',
    errorTitle: 'Could not load the proposals.',
    columns: [
      proposal.text('proposedBy', { header: 'Proposed by' }),
      proposal.text('what', { header: 'What' }),
      proposal.entity('key', { header: 'Who', sub: (row) => row.account }),
      proposal.number('count', { header: 'Messages' }),
      proposal.actions([{ id: 'review', label: 'Review', run: (row) => onReview(Number(row.id)) }]),
    ],
    data: query.data?.map((batch) => ({
      id: String(batch.id),
      proposedBy: batch.proposedBy,
      what: ACTION_LABEL[batch.action],
      key: batch.key,
      account: batch.account,
      count: batch.count,
    })),
    phase: query,
    getRowId: (row) => row.id,
    mode: { kind: 'client' },
    empty: { cause: 'No open proposals.' },
  })
  return <DataTable table={table} />
}

interface RuleRow {
  id: string
  key: string
  account: string
  decision: (typeof DECISIONS)[number]
  noise: boolean
  archive: boolean
  keepRule: boolean
}

const ruleCol = col<RuleRow>()

function RulesTable({ query, onChange }: { query: UseQueryResult<Rule[]>; onChange: () => void }) {
  const archive = useMutation({
    mutationFn: (input: { id: number; archive: boolean }) =>
      setRuleArchive(input.id, input.archive),
    onSuccess: onChange,
    onError: (error) => notify('error', { message: error.message }),
  })
  const remove = useMutation({
    mutationFn: deleteRule,
    onSuccess: onChange,
    onError: (error) => notify('error', { message: error.message }),
  })

  const table = useDataTable({
    id: 'cleanup-rules',
    label: 'Rules',
    errorTitle: 'Could not load the rules.',
    columns: [
      ruleCol.entity('key', { header: 'Sender or list', sub: (row) => row.account }),
      ruleCol.status('decision', {
        header: 'Decision',
        options: DECISIONS,
        labels: DECISION_LABEL,
        dot: false,
      }),
      ruleCol.boolean('noise', { header: 'New mail is noise' }),
      ruleCol.boolean('archive', { header: 'Archive on arrival' }),
      ruleCol.actions([
        {
          id: 'archive-on',
          label: 'Archive on arrival',
          enabled: (row) => !row.keepRule && !row.archive && !archive.isPending,
          run: (row) => archive.mutate({ id: Number(row.id), archive: true }),
        },
        {
          id: 'archive-off',
          label: 'Stop archiving on arrival',
          enabled: (row) => !row.keepRule && row.archive && !archive.isPending,
          run: (row) => archive.mutate({ id: Number(row.id), archive: false }),
        },
        {
          id: 'remove',
          label: 'Remove',
          destructive: true,
          enabled: () => !remove.isPending,
          run: (row) => remove.mutate(Number(row.id)),
        },
      ]),
    ],
    data: query.data?.map((rule) => ({
      id: String(rule.id),
      key: rule.key,
      account: rule.account,
      decision: rule.action,
      noise: rule.action !== 'keep',
      archive: rule.archive,
      keepRule: rule.action === 'keep',
    })),
    phase: query,
    getRowId: (row) => row.id,
    mode: { kind: 'client' },
    empty: { cause: 'No rules yet. Trashing or unsubscribing from a sender creates one.' },
  })
  return <DataTable table={table} />
}

interface SampleRow {
  id: string
  date: string | null
  subject: string
}

const sample = col<SampleRow>()

const sampleColumns = [
  sample.date('date', { header: 'Date' }),
  sample.text('subject', { header: 'Subject' }),
]

function BatchDialog({ id, onClose }: { id: number | null; onClose: () => void }) {
  const queryClient = useQueryClient()
  const batchQuery = useQuery(cleanupBatchQuery(id))
  const run = useMutation({
    mutationFn: () => executeBatch(id as number),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['cleanup'] }),
    onError: (error) => notify('error', { message: error.message }),
  })
  const dismiss = useMutation({
    mutationFn: () => dismissBatch(id as number),
    onSuccess: onClose,
    onError: (error) => notify('error', { message: error.message }),
  })
  const batch: Batch | undefined = batchQuery.data
  const sampleTable = useDataTable({
    id: 'cleanup-batch-sample',
    label: 'Messages in this batch',
    columns: sampleColumns,
    data: batch?.sample.map((message) => ({
      id: String(message.id),
      date: message.date,
      subject: message.subject || '(no subject)',
    })),
    getRowId: (row) => row.id,
    mode: { kind: 'client' },
  })

  return (
    <Dialog open={id !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent title="Preview" size="lg">
        <QueryState phase={batchQuery} label="the batch" tier="section">
          {batch ? (
            <>
              <p>
                <b>{ACTION_LABEL[batch.action]}</b> for{' '}
                {batch.kind === 'list' ? 'the list' : 'the sender'} <b>{batch.key}</b> in{' '}
                {batch.account}: <b>{batch.count}</b> messages.
              </p>
              {batch.action !== 'trash' ? (
                <p className="text-sm text-muted-foreground">
                  Unsubscribe sends one HTTPS request to the sender's own one-click link. No mail is
                  sent.
                </p>
              ) : null}
              <DataTable table={sampleTable} />
              {batch.count > batch.sample.length ? (
                <p className="text-xs text-muted-foreground">
                  and {batch.count - batch.sample.length} more, exactly these messages and no later
                  ones.
                </p>
              ) : null}
              <BatchStatus batch={batch} />
              {batch.status === 'proposed' ? (
                <>
                  <Button loading={dismiss.isPending} onClick={() => dismiss.mutate()}>
                    Dismiss
                  </Button>
                  <Button variant="danger" loading={run.isPending} onClick={() => run.mutate()}>
                    {ACTION_LABEL[batch.action]} ({batch.count})
                  </Button>
                </>
              ) : (
                <Button onClick={onClose}>Close</Button>
              )}
            </>
          ) : null}
        </QueryState>
      </DialogContent>
    </Dialog>
  )
}

function BatchStatus({ batch }: { batch: Batch }) {
  if (batch.status === 'proposed') return null
  if (batch.status === 'running') {
    return <Alert tone="info">Running. This can take a few minutes for a large batch.</Alert>
  }
  if (batch.status === 'dismissed') return <Alert>Dismissed.</Alert>
  const failed = batch.status === 'failed'
  return (
    <Alert tone={failed ? 'bad' : batch.failed > 0 ? 'warn' : 'good'}>
      {batch.trashed} moved to Trash
      {batch.failed > 0 ? ', ' + batch.failed + ' the provider refused' : ''}
      {batch.unsubscribeStatus ? '. Unsubscribe: ' + batch.unsubscribeStatus : ''}
      {batch.error ? '. ' + batch.error : ''}
    </Alert>
  )
}
