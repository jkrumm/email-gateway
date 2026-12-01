import { createFileRoute, Link } from '@tanstack/react-router'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Alert, Badge, Button, Group, Loader, Stack, Table, Text } from '@mantine/core'
import { PageBar } from 'basalt-ui'
import { FilterSet, SelectFilter, ToggleFilter } from 'basalt-ui/controls'
import { createLocalStore, field } from 'basalt-ui/state'
import { CATEGORIES } from '../../../src/enrich/categories'
import { listAccounts, listTopics } from '../lib/api'
import { formatDate } from '../lib/format'
import { DataTable } from '../components/DataTable'
import { ImportanceBadge } from '../components/ImportanceBadge'

export const Route = createFileRoute('/topics/')({ component: TopicsPage })

const CATEGORY_OPTIONS = ['all', ...CATEGORIES] as const

const topicsStore = createLocalStore({
  key: 'email-gateway:topics',
  fields: {
    needsMe: field.boolean(false),
    showHidden: field.boolean(false),
    openOnly: field.boolean(false),
    category: field.enum(CATEGORY_OPTIONS, 'all'),
    account: field.string(),
  },
}).labels({ category: { all: 'All' } })

function TopicsPage() {
  const [needsMe] = topicsStore.field.needsMe.use()
  const [showHidden] = topicsStore.field.showHidden.use()
  const [openOnly] = topicsStore.field.openOnly.use()
  const [category] = topicsStore.field.category.use()
  const [account] = topicsStore.field.account.use()

  const accountsQuery = useQuery({ queryKey: ['accounts'], queryFn: listAccounts })

  const topicsQuery = useInfiniteQuery({
    queryKey: ['topics', { needsMe, showHidden, openOnly, category, account }],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      listTopics({
        needs_me: needsMe ? '1' : undefined,
        min_importance: showHidden ? 0 : undefined,
        state: openOnly ? 'open' : undefined,
        category: category === 'all' ? undefined : category,
        account: account || undefined,
        cursor: pageParam,
      }),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  })
  const rows = topicsQuery.data?.pages.flatMap((page) => page.rows) ?? []

  const accountOptions = [
    { value: '', label: 'All' },
    ...(accountsQuery.data?.map((entry) => ({
      value: entry.id,
      label: `${entry.provider} · ${entry.address}`,
    })) ?? []),
  ]

  return (
    <Stack>
      <PageBar
        title="Topics"
        filters={
          <FilterSet>
            <ToggleFilter field={topicsStore.field.needsMe} label="Needs me" />
            <ToggleFilter field={topicsStore.field.openOnly} label="Open only" />
            <ToggleFilter field={topicsStore.field.showHidden} label="Show hidden" />
            <SelectFilter field={topicsStore.field.category} label="Category" clearable />
            <SelectFilter
              field={topicsStore.field.account}
              label="Account"
              options={accountOptions}
              clearable
            />
          </FilterSet>
        }
      />

      {topicsQuery.isError ? (
        <Alert color="red">Could not load topics.</Alert>
      ) : topicsQuery.isLoading ? (
        <Loader />
      ) : (
        <DataTable
          isEmpty={rows.length === 0}
          emptyText="No topics match these filters."
          headers={['Importance', 'Topic', 'From', 'Mails', 'Last mail']}
        >
          {rows.map((topic) => (
            <Table.Tr key={topic.id}>
              <Table.Td>
                <ImportanceBadge importance={topic.importance} />
              </Table.Td>
              <Table.Td maw={520}>
                <Group gap="xs">
                  <Link to="/topics/$id" params={{ id: topic.id }} style={{ fontWeight: 500 }}>
                    {topic.title}
                  </Link>
                  {topic.needsMe ? (
                    <Badge size="xs" color="orange">
                      needs me
                    </Badge>
                  ) : null}
                  {topic.state === 'closed' ? (
                    <Badge size="xs" color="gray" variant="outline">
                      closed
                    </Badge>
                  ) : null}
                </Group>
                <Text size="sm" c="dimmed" lineClamp={2}>
                  {topic.summary}
                </Text>
              </Table.Td>
              <Table.Td>
                <Text size="sm">{topic.organisation ?? '—'}</Text>
              </Table.Td>
              <Table.Td>
                <Text size="sm">{topic.messageCount}</Text>
              </Table.Td>
              <Table.Td>
                <Text size="sm">{formatDate(topic.lastAt)}</Text>
              </Table.Td>
            </Table.Tr>
          ))}
        </DataTable>
      )}

      {topicsQuery.hasNextPage ? (
        <Button
          variant="default"
          loading={topicsQuery.isFetchingNextPage}
          onClick={() => void topicsQuery.fetchNextPage()}
        >
          Load more
        </Button>
      ) : null}
    </Stack>
  )
}
