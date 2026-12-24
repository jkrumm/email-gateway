import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query'
import { listSendLog, listSubmissions, listTemplates } from '../lib/api'
import { fetchSession } from '../lib/session'
import type { Submission } from '../lib/types'

export const sessionQuery = queryOptions({
  queryKey: ['session'],
  queryFn: fetchSession,
  staleTime: 30_000,
})

export const templatesQuery = queryOptions({ queryKey: ['templates'], queryFn: listTemplates })

// Both lists page by the server's cursor; the empty string is the first page.
export const submissionsQuery = (verdict: Submission['verdict'] | 'all') =>
  infiniteQueryOptions({
    queryKey: ['submissions', verdict],
    queryFn: ({ pageParam }) =>
      listSubmissions({
        verdict: verdict === 'all' ? undefined : verdict,
        cursor: pageParam || undefined,
      }),
    initialPageParam: '',
    getNextPageParam: (page) => page.nextCursor,
  })

export const sendLogQuery = (templateId: string) =>
  infiniteQueryOptions({
    queryKey: ['send-log', templateId],
    queryFn: ({ pageParam }) => listSendLog({ templateId, cursor: pageParam || undefined }),
    initialPageParam: '',
    getNextPageParam: (page) => page.nextCursor,
  })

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
