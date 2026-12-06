import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query'
import {
  getMessage,
  getStats,
  getTopic,
  listAccounts,
  listMessages,
  listSendLog,
  listSubmissions,
  listTemplates,
  listTopics,
  type MessageFilters,
  type TopicFilters,
} from '../lib/api'
import { fetchSession } from '../lib/session'

export const sessionQuery = queryOptions({
  queryKey: ['session'],
  queryFn: fetchSession,
  staleTime: 30_000,
})

export const accountsQuery = queryOptions({ queryKey: ['accounts'], queryFn: listAccounts })

export const statsQuery = queryOptions({ queryKey: ['stats'], queryFn: getStats })

export const templatesQuery = queryOptions({ queryKey: ['templates'], queryFn: listTemplates })

export const submissionsQuery = queryOptions({
  queryKey: ['submissions'],
  queryFn: () => listSubmissions(),
})

export const messagesQuery = (filters: MessageFilters) =>
  queryOptions({
    queryKey: ['messages', filters],
    queryFn: () => listMessages(filters),
  })

export const messageQuery = (key: string) =>
  queryOptions({ queryKey: ['message', key], queryFn: () => getMessage(key) })

export const topicsQuery = (filters: TopicFilters) =>
  infiniteQueryOptions({
    queryKey: ['topics', filters],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => listTopics({ ...filters, cursor: pageParam }),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  })

export const topicQuery = (id: string) =>
  queryOptions({ queryKey: ['topic', id], queryFn: () => getTopic(id) })

export const sendLogQuery = (templateId: string) =>
  queryOptions({ queryKey: ['send-log', templateId], queryFn: () => listSendLog({ templateId }) })

// Raw HTML text from a same-origin preview route, not an Eden JSON call. Fetched client-side
// (not a direct iframe src) so the HTML renders through srcDoc with sandbox="": the preview
// endpoint gets no more privilege than the untrusted-mail body iframe has.
export const templatePreviewQuery = (id: string, width: string) =>
  queryOptions({
    queryKey: ['template-preview', id, width],
    queryFn: async () => {
      const path = `/api/templates/${encodeURIComponent(id)}/preview?width=${encodeURIComponent(width)}`
      const response = await fetch(path, { credentials: 'same-origin' })
      if (!response.ok) throw new Error(`preview failed: ${response.status}`)
      return response.text()
    },
  })
