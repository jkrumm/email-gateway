import { useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Alert,
  Badge,
  Button,
  Group,
  Loader,
  Modal,
  Stack,
  Switch,
  Table,
  Tabs,
  Text,
} from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { PageBar } from 'basalt-ui'
import { FilterSet, SelectFilter } from 'basalt-ui/controls'
import { createLocalStore, field } from 'basalt-ui/state'
import {
  deleteRule,
  dismissBatch,
  executeBatch,
  getBatch,
  getNewSenders,
  getReport,
  keepSender,
  listBatches,
  listRules,
  proposeBatch,
  setRuleArchive,
  type Batch,
  type BatchAction,
  type ReportRow,
} from '../lib/cleanup'
import { formatDate } from '../lib/format'
import { DataTable } from '../components/DataTable'

export const Route = createFileRoute('/cleanup')({ component: CleanupPage })

const ACTION_LABEL: Record<BatchAction, string> = {
  trash: 'Trash all',
  unsubscribe: 'Unsubscribe',
  trash_unsubscribe: 'Unsubscribe and trash',
}

const OFFER_LABEL = {
  one_click: 'one-click',
  link: 'link only',
  mailto: 'mailto only',
  none: 'none',
} as const

const cleanupStore = createLocalStore({
  key: 'email-gateway:cleanup',
  fields: {
    kind: field.enum(['sender', 'list'] as const, 'sender'),
    order: field.enum(['count', 'size', 'last'] as const, 'count'),
    account: field.string(),
  },
}).labels({
  kind: { sender: 'Senders', list: 'Mailing lists' },
  order: { count: 'Most messages', size: 'Largest', last: 'Latest mail' },
})

const megabytes = (bytes: number) => (bytes / 1_048_576).toFixed(1) + ' MB'

function CleanupPage() {
  const queryClient = useQueryClient()
  const [kind] = cleanupStore.field.kind.use()
  const [order] = cleanupStore.field.order.use()
  const [accountFilter] = cleanupStore.field.account.use()
  const account = accountFilter || null
  const [openBatch, setOpenBatch] = useState<number | null>(null)

  const everything = useQuery({
    queryKey: ['cleanup', 'report', { kind, order, account }],
    queryFn: () => getReport({ account: account ?? undefined, kind, order, limit: 50 }),
  })
  const fresh = useQuery({
    queryKey: ['cleanup', 'new', { account }],
    queryFn: () => getNewSenders({ account: account ?? undefined, days: 7 }),
  })
  const proposals = useQuery({
    queryKey: ['cleanup', 'batches', 'proposed'],
    queryFn: () => listBatches('proposed'),
  })
  const rules = useQuery({ queryKey: ['cleanup', 'rules'], queryFn: listRules })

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
    onError: (error) => notifications.show({ color: 'red', message: error.message }),
  })
  const keep = useMutation({
    mutationFn: keepSender,
    onSuccess: () => void refresh(),
    onError: (error) => notifications.show({ color: 'red', message: error.message }),
  })

  const act = (row: ReportRow, action: BatchAction) =>
    propose.mutate({ account: row.account, kind: row.kind, key: row.key, action })

  return (
    <Stack>
      <PageBar
        title="Cleanup"
        filters={
          <FilterSet>
            <SelectFilter field={cleanupStore.field.kind} label="Group by" />
            <SelectFilter field={cleanupStore.field.order} label="Rank by" />
            <SelectFilter
              field={cleanupStore.field.account}
              label="Account"
              options={accountOptions}
              clearable
            />
          </FilterSet>
        }
      />
      <Text size="sm" c="dimmed">
        Nothing runs from here without a preview: every action shows the exact messages first. Trash
        moves to the provider's Trash; nothing is deleted.
      </Text>

      <Tabs defaultValue="ranked" keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="ranked">Senders and lists</Tabs.Tab>
          <Tabs.Tab value="new">New this week</Tabs.Tab>
          <Tabs.Tab value="proposals" rightSection={<Count n={proposals.data?.length} />}>
            Proposals
          </Tabs.Tab>
          <Tabs.Tab value="rules">Rules</Tabs.Tab>
        </Tabs.List>

        <Tabs.Panel value="ranked" pt="md">
          <Stack>
            <ReportTable
              query={everything}
              empty="Nothing to clean up here."
              onAction={act}
              onKeep={(row) => keep.mutate({ account: row.account, kind: row.kind, key: row.key })}
              busy={propose.isPending || keep.isPending}
            />
          </Stack>
        </Tabs.Panel>

        <Tabs.Panel value="new" pt="md">
          <ReportTable
            query={fresh}
            empty="No new list-like senders in the last 7 days."
            onAction={act}
            onKeep={(row) => keep.mutate({ account: row.account, kind: row.kind, key: row.key })}
            busy={propose.isPending || keep.isPending}
          />
        </Tabs.Panel>

        <Tabs.Panel value="proposals" pt="md">
          {proposals.isLoading ? (
            <Loader />
          ) : (
            <DataTable
              isEmpty={(proposals.data ?? []).length === 0}
              emptyText="No open proposals."
              headers={['Proposed by', 'What', 'Who', 'Messages', '']}
            >
              {(proposals.data ?? []).map((batch) => (
                <Table.Tr key={batch.id}>
                  <Table.Td>{batch.proposedBy}</Table.Td>
                  <Table.Td>{ACTION_LABEL[batch.action]}</Table.Td>
                  <Table.Td maw={320}>
                    <Text size="sm" truncate>
                      {batch.key}
                    </Text>
                    <Text size="xs" c="dimmed">
                      {batch.account}
                    </Text>
                  </Table.Td>
                  <Table.Td>{batch.count}</Table.Td>
                  <Table.Td>
                    <Button size="xs" variant="default" onClick={() => setOpenBatch(batch.id)}>
                      Review
                    </Button>
                  </Table.Td>
                </Table.Tr>
              ))}
            </DataTable>
          )}
        </Tabs.Panel>

        <Tabs.Panel value="rules" pt="md">
          <RulesTable
            rules={rules.data ?? []}
            loading={rules.isLoading}
            onChange={() => void refresh()}
          />
        </Tabs.Panel>
      </Tabs>

      <BatchModal
        id={openBatch}
        onClose={() => {
          setOpenBatch(null)
          void refresh()
        }}
      />
    </Stack>
  )
}

function Count({ n }: { n: number | undefined }) {
  return n ? (
    <Badge size="xs" circle>
      {n}
    </Badge>
  ) : null
}

function ReportTable({
  query,
  empty,
  onAction,
  onKeep,
  busy,
}: {
  query: { isLoading: boolean; isError: boolean; data: ReportRow[] | undefined }
  empty: string
  onAction: (row: ReportRow, action: BatchAction) => void
  onKeep: (row: ReportRow) => void
  busy: boolean
}) {
  if (query.isError) return <Alert color="red">Could not load the report.</Alert>
  if (query.isLoading) return <Loader />
  const rows = query.data ?? []
  return (
    <DataTable
      isEmpty={rows.length === 0}
      emptyText={empty}
      headers={[
        'Sender or list',
        'Messages',
        'Size',
        'Unread',
        'First to last',
        'You replied',
        'Unsubscribe',
        'Decision',
        '',
      ]}
    >
      {rows.map((row) => (
        <Table.Tr key={row.account + row.kind + row.key}>
          <Table.Td maw={340}>
            <Text size="sm" fw={500} truncate>
              {row.key}
            </Text>
            <Text size="xs" c="dimmed" lineClamp={1}>
              {row.sampleSubjects.join(' · ')}
            </Text>
            <Text size="xs" c="dimmed">
              {row.account}
            </Text>
          </Table.Td>
          <Table.Td>{row.messages}</Table.Td>
          <Table.Td>{megabytes(row.bytes)}</Table.Td>
          <Table.Td>{Math.round(row.unreadShare * 100)}%</Table.Td>
          <Table.Td>
            <Text size="xs">
              {formatDate(row.firstDate)} to {formatDate(row.lastDate)}
            </Text>
          </Table.Td>
          <Table.Td>{row.lastReplyAt ? formatDate(row.lastReplyAt) : 'never'}</Table.Td>
          <Table.Td>
            <Badge variant="light" color={row.unsubscribe === 'one_click' ? 'green' : 'gray'}>
              {OFFER_LABEL[row.unsubscribe]}
            </Badge>
          </Table.Td>
          <Table.Td>
            {row.rule ? <Badge variant="outline">{row.rule.action.replace('_', ' ')}</Badge> : null}
          </Table.Td>
          <Table.Td>
            <Group gap="xs" wrap="nowrap">
              <Button
                size="xs"
                variant="default"
                disabled={busy}
                onClick={() => onAction(row, 'trash')}
              >
                Trash
              </Button>
              <Button
                size="xs"
                variant="default"
                disabled={busy || row.unsubscribe !== 'one_click'}
                onClick={() => onAction(row, 'unsubscribe')}
              >
                Unsubscribe
              </Button>
              <Button
                size="xs"
                variant="default"
                disabled={busy || row.unsubscribe !== 'one_click'}
                onClick={() => onAction(row, 'trash_unsubscribe')}
              >
                Both
              </Button>
              <Button size="xs" variant="subtle" disabled={busy} onClick={() => onKeep(row)}>
                Keep
              </Button>
            </Group>
          </Table.Td>
        </Table.Tr>
      ))}
    </DataTable>
  )
}

function BatchModal({ id, onClose }: { id: number | null; onClose: () => void }) {
  const queryClient = useQueryClient()
  const batchQuery = useQuery({
    queryKey: ['cleanup', 'batch', id],
    queryFn: () => getBatch(id as number),
    enabled: id !== null,
    refetchInterval: (query) => (query.state.data?.status === 'running' ? 1000 : false),
  })
  const run = useMutation({
    mutationFn: () => executeBatch(id as number),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['cleanup'] }),
    onError: (error) => notifications.show({ color: 'red', message: error.message }),
  })
  const dismiss = useMutation({
    mutationFn: () => dismissBatch(id as number),
    onSuccess: onClose,
    onError: (error) => notifications.show({ color: 'red', message: error.message }),
  })
  const batch: Batch | undefined = batchQuery.data

  return (
    <Modal opened={id !== null} onClose={onClose} title="Preview" size="lg">
      {batchQuery.isLoading || !batch ? (
        <Loader />
      ) : (
        <Stack>
          <Text>
            <b>{ACTION_LABEL[batch.action]}</b> for{' '}
            {batch.kind === 'list' ? 'the list' : 'the sender'} <b>{batch.key}</b> in{' '}
            {batch.account}: <b>{batch.count}</b> messages.
          </Text>
          {batch.action !== 'trash' ? (
            <Text size="sm" c="dimmed">
              Unsubscribe sends one HTTPS request to the sender's own one-click link. No mail is
              sent.
            </Text>
          ) : null}
          <Table>
            <Table.Tbody>
              {batch.sample.map((message) => (
                <Table.Tr key={message.id}>
                  <Table.Td>{formatDate(message.date)}</Table.Td>
                  <Table.Td>{message.subject || '(no subject)'}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
          {batch.count > batch.sample.length ? (
            <Text size="xs" c="dimmed">
              and {batch.count - batch.sample.length} more, exactly these messages and no later
              ones.
            </Text>
          ) : null}
          <BatchStatus batch={batch} />
          <Group justify="flex-end">
            {batch.status === 'proposed' ? (
              <>
                <Button
                  variant="default"
                  loading={dismiss.isPending}
                  onClick={() => dismiss.mutate()}
                >
                  Dismiss
                </Button>
                <Button color="red" loading={run.isPending} onClick={() => run.mutate()}>
                  {ACTION_LABEL[batch.action]} ({batch.count})
                </Button>
              </>
            ) : (
              <Button variant="default" onClick={onClose}>
                Close
              </Button>
            )}
          </Group>
        </Stack>
      )}
    </Modal>
  )
}

function BatchStatus({ batch }: { batch: Batch }) {
  if (batch.status === 'proposed') return null
  if (batch.status === 'running')
    return <Alert>Running. This can take a few minutes for a large batch.</Alert>
  if (batch.status === 'dismissed') return <Alert color="gray">Dismissed.</Alert>
  const failed = batch.status === 'failed'
  return (
    <Alert color={failed ? 'red' : batch.failed > 0 ? 'yellow' : 'green'}>
      {batch.trashed} moved to Trash
      {batch.failed > 0 ? ', ' + batch.failed + ' the provider refused' : ''}
      {batch.unsubscribeStatus ? '. Unsubscribe: ' + batch.unsubscribeStatus : ''}
      {batch.error ? '. ' + batch.error : ''}
    </Alert>
  )
}

function RulesTable({
  rules,
  loading,
  onChange,
}: {
  rules: Awaited<ReturnType<typeof listRules>>
  loading: boolean
  onChange: () => void
}) {
  const archive = useMutation({
    mutationFn: (input: { id: number; archive: boolean }) =>
      setRuleArchive(input.id, input.archive),
    onSuccess: onChange,
    onError: (error) => notifications.show({ color: 'red', message: error.message }),
  })
  const remove = useMutation({
    mutationFn: deleteRule,
    onSuccess: onChange,
    onError: (error) => notifications.show({ color: 'red', message: error.message }),
  })
  if (loading) return <Loader />
  return (
    <DataTable
      isEmpty={rules.length === 0}
      emptyText="No rules yet. Trashing or unsubscribing from a sender creates one."
      headers={['Sender or list', 'Decision', 'New mail is noise', 'Archive on arrival', '']}
    >
      {rules.map((rule) => (
        <Table.Tr key={rule.id}>
          <Table.Td maw={340}>
            <Text size="sm" truncate>
              {rule.key}
            </Text>
            <Text size="xs" c="dimmed">
              {rule.account}
            </Text>
          </Table.Td>
          <Table.Td>
            <Badge variant="outline">{rule.action.replace('_', ' ')}</Badge>
          </Table.Td>
          <Table.Td>{rule.action === 'keep' ? 'no' : 'yes'}</Table.Td>
          <Table.Td>
            <Switch
              aria-label={'Archive mail from ' + rule.key + ' on arrival'}
              checked={rule.archive}
              disabled={rule.action === 'keep' || archive.isPending}
              onChange={(event) =>
                archive.mutate({ id: rule.id, archive: event.currentTarget.checked })
              }
            />
          </Table.Td>
          <Table.Td>
            <Button
              size="xs"
              variant="subtle"
              color="red"
              loading={remove.isPending}
              onClick={() => remove.mutate(rule.id)}
            >
              Remove
            </Button>
          </Table.Td>
        </Table.Tr>
      ))}
    </DataTable>
  )
}
