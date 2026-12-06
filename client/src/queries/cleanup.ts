import { queryOptions } from '@tanstack/react-query'
import { liveQuery } from 'basalt-ui/data'
import {
  getBatch,
  getNewSenders,
  getReport,
  listBatches,
  listRules,
  type Batch,
  type Kind,
} from '../lib/cleanup'

export const cleanupReportQuery = (params: { account: string | null; kind: Kind; order: string }) =>
  queryOptions({
    queryKey: ['cleanup', 'report', params],
    queryFn: () =>
      getReport({
        account: params.account ?? undefined,
        kind: params.kind,
        order: params.order,
        limit: 50,
      }),
  })

export const cleanupNewQuery = (account: string | null) =>
  queryOptions({
    queryKey: ['cleanup', 'new', { account }],
    queryFn: () => getNewSenders({ account: account ?? undefined, days: 7 }),
  })

export const cleanupProposalsQuery = queryOptions({
  queryKey: ['cleanup', 'batches', 'proposed'],
  queryFn: () => listBatches('proposed'),
})

export const cleanupRulesQuery = queryOptions({
  queryKey: ['cleanup', 'rules'],
  queryFn: listRules,
})

// A running batch is polled every second; any other state is idle.
export const cleanupBatchQuery = (id: number | null) =>
  liveQuery(
    queryOptions({
      queryKey: ['cleanup', 'batch', id],
      queryFn: () => getBatch(id as number),
      enabled: id !== null,
    }),
    {
      class: 'ticker',
      every: (query) =>
        (query.state.data as Batch | undefined)?.status === 'running' ? 1000 : false,
    },
  )
