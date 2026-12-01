import { createFileRoute, Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { Alert, Badge, Card, Group, Loader, Stack, Text, Title } from '@mantine/core'
import { PageBar } from 'basalt-ui'
import { getTopic } from '../lib/api'
import { formatDate } from '../lib/format'
import { ImportanceBadge } from '../components/ImportanceBadge'

export const Route = createFileRoute('/topics/$id')({ component: TopicPage })

function TopicPage() {
  const { id } = Route.useParams()
  const query = useQuery({ queryKey: ['topic', id], queryFn: () => getTopic(id) })

  if (query.isError) return <Alert color="red">Could not load this topic.</Alert>
  if (!query.data) return <Loader />
  const { topic, messages } = query.data

  return (
    <Stack>
      <PageBar title={topic.title} />
      <Title order={2}>{topic.title}</Title>

      <Group gap="xs">
        <Link to="/topics">All topics</Link>
        <ImportanceBadge importance={topic.importance} />
        {topic.needsMe ? <Badge color="orange">needs me</Badge> : null}
        <Badge variant="outline" color="gray">
          {topic.state}
        </Badge>
        <Text size="sm" c="dimmed">
          {topic.messageCount} mail{topic.messageCount === 1 ? '' : 's'} ·{' '}
          {formatDate(topic.firstAt)} – {formatDate(topic.lastAt)}
        </Text>
      </Group>

      <Text>{topic.summary}</Text>

      {messages.map((message) => (
        <Card key={message.key}>
          <Group justify="space-between" gap="xs">
            <Link to="/messages/$key" params={{ key: message.key }} style={{ fontWeight: 500 }}>
              {message.subject ?? '(no subject)'}
            </Link>
            <Text size="sm" c="dimmed">
              {formatDate(message.date)}
            </Text>
          </Group>
          <Group gap="xs">
            <Text size="sm" c="dimmed">
              {message.fromAddress ?? '—'}
            </Text>
            {message.category ? (
              <Badge size="xs" variant="light">
                {message.category}
              </Badge>
            ) : null}
            {message.actionRequired ? (
              <Badge size="xs" color="orange">
                action
              </Badge>
            ) : null}
          </Group>
          <Text size="sm" mt={4}>
            {message.summary ?? 'Not classified yet.'}
          </Text>
        </Card>
      ))}
    </Stack>
  )
}
