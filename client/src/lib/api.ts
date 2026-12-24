import { api } from './eden'
import type { SendLogList, Submission, SubmissionList, TemplateList } from './types'

function toError(error: unknown): Error {
  if (error instanceof Error) return error
  if (typeof error === 'string') return new Error(error)
  return new Error(JSON.stringify(error))
}

export interface SubmissionFilters {
  verdict?: Submission['verdict'] | undefined
  cursor?: string | undefined
}

export async function listSubmissions(filters: SubmissionFilters = {}): Promise<SubmissionList> {
  const { data, error } = await api.api.submissions.get({
    query: { limit: 50, ...filters },
  })
  if (error) throw toError(error)
  return data as unknown as SubmissionList
}

export async function listTemplates(): Promise<TemplateList> {
  const { data, error } = await api.api.templates.get()
  if (error) throw toError(error)
  return data as unknown as TemplateList
}

export async function testSendTemplate(
  id: string,
): Promise<{ enqueued: boolean; sendLogId: string; jobId: string }> {
  const { data, error } = await api.api.templates({ id })['test-send'].post()
  if (error) throw toError(error)
  return data as unknown as {
    enqueued: boolean
    sendLogId: string
    jobId: string
  }
}

export interface SendLogFilters {
  templateId?: string
  cursor?: string
}

export async function listSendLog(filters: SendLogFilters = {}): Promise<SendLogList> {
  const { data, error } = await api.api['send-log'].get({
    query: { limit: 50, ...filters },
  })
  if (error) throw toError(error)
  return data as unknown as SendLogList
}
