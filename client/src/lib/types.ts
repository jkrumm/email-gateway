import type { SubmissionSource } from '../../../src/db/mail-submissions'

export interface Submission {
  id: string
  receivedAt: string
  source: SubmissionSource
  verdict: 'legit' | 'spam' | 'marketing'
  confidence: number
  reason: string
  model: string | null
  delivered: boolean
  submission: Record<string, unknown>
  llmLatencyMs: number | null
  jev: {
    verdict: string | null
    confidence: number | null
    probabilities: Record<string, number> | null
    latencyMs: number | null
    model: string | null
    error: string | null
  }
}

export interface SubmissionList {
  data: Submission[]
  nextCursor: string | null
}

export interface Template {
  id: string
  name: string
  previewProps: Record<string, unknown> | null
  lastTestSendAt: string | null
  createdAt: string
}

export type TemplateList = Template[]

export interface SendLogEntry {
  id: string
  templateId: string | null
  recipients: string[]
  provider: string
  providerMessageId: string | null
  status: string | null
  lastEvent: string | null
  requestedBy: string
  createdAt: string
  updatedAt: string
}

export interface SendLogList {
  data: SendLogEntry[]
  nextCursor: string | null
}
