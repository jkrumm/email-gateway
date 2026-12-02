/** The API's JSON, as far as the text views read it. Mail-derived fields are untrusted text. */
export type MessageSummary = {
  readonly id: number
  readonly account: string
  readonly subject: string
  readonly from: string
  readonly fromName: string | null
  readonly to: readonly string[]
  readonly date: string | null
  readonly labels: readonly string[]
  readonly hasAttachments: boolean
  readonly threadId: number | null
  readonly topicId: number | null
  readonly tier: string | null
  readonly category: string | null
  readonly snippet: string | null
}

export type AttachmentInfo = {
  readonly ordinal: number
  readonly filename: string | null
  readonly contentType: string
  readonly size: number | null
  readonly inline: boolean
  readonly sha256: string | null
  readonly textStatus: string
  readonly exportStatus: string | null
}

export type TopicDocument = {
  readonly messageId: number
  readonly ordinal: number
  readonly filename: string | null
  readonly sha256: string
  readonly name: string | null
  readonly status: string
  readonly date: string | null
}

export type AttachmentText = {
  readonly untrusted: true
  readonly status: string
  readonly pages: number | null
  readonly text: string | null
}

export type ExportResult = {
  readonly status: 'exported' | 'duplicate'
  readonly sha256: string
  readonly name: string | null
}

export type MessageBody = {
  readonly untrusted: true
  readonly fetched: boolean
  readonly text: string | null
  readonly html: string | null
}

export type Message = MessageSummary & {
  readonly cc: readonly string[]
  readonly body: MessageBody
  readonly attachments: readonly AttachmentInfo[]
}

export type SearchResult = { readonly total: number; readonly messages: readonly MessageSummary[] }

export type Thread = {
  readonly id: number
  readonly account: string
  readonly messages: readonly MessageSummary[]
}

export type { Digest } from '../triage/digest.ts'
export type { TriageStatus } from '../triage/report.ts'
export type BackfillResult = { readonly queued: number; readonly dryRun: boolean }

export type Topic = {
  readonly id: number
  readonly title: string
  readonly summary: string | null
  readonly state: string
  readonly importance: number
  readonly firstDate: string | null
  readonly lastDate: string | null
  readonly messages: number
  readonly accounts: readonly string[]
}

export type TopicDetail = Omit<Topic, 'messages'> & {
  readonly messages: number
  readonly items: readonly MessageSummary[]
  readonly documents: readonly TopicDocument[]
}

export type Mailbox = {
  readonly path: string
  readonly providerCount: number | null
  readonly stored: number
  readonly pendingHeaders: number
  readonly lastSyncedAt: string | null
}

export type Account = {
  readonly id: string
  readonly provider: string
  readonly address: string
  readonly status: string
  readonly transport: string
  readonly backlog: number
  readonly lastError: string | null
  readonly lastSyncAt: string | null
  readonly lastSuccessAt: string | null
  readonly messages: number
  readonly storedBytes: number
  readonly bodiesPending: number
  readonly mailboxes: readonly Mailbox[]
}

export type ReportRow = {
  readonly account: string
  readonly kind: string
  readonly key: string
  readonly messages: number
  readonly bytes: number
  readonly firstDate: string | null
  readonly lastDate: string | null
  readonly unread: number
  readonly unreadShare: number
  readonly lastReplyAt: string | null
  readonly unsubscribe: string
  readonly sampleSubjects: readonly string[]
  readonly rule: { readonly action: string; readonly archive: boolean } | null
}

export type CleanupBatch = {
  readonly id: number
  readonly account: string
  readonly kind: string
  readonly key: string
  readonly action: string
  readonly status: string
  readonly count: number
  readonly sample: readonly {
    readonly id: number
    readonly subject: string
    readonly date: string | null
  }[]
  readonly unsubscribe: string
  readonly proposedBy: string
  readonly trashed: number
  readonly failed: number
  readonly error: string | null
}

export type Draft = {
  readonly id: number
  readonly account: string
  readonly createdBy: string
  readonly state: string
  readonly version: number
  readonly replyTo: number | null
  readonly createdAt: string
  readonly updatedAt: string
}

export type DraftChange = { readonly draft: Draft; readonly previousRemains: boolean }

export type DraftList = { readonly drafts: readonly Draft[] }

export type LabelChange = {
  readonly added: readonly string[]
  readonly removed: readonly string[]
  readonly absent: readonly string[]
}

export type CalendarEvent = {
  readonly id: string
  readonly calendarId: string
  readonly calendarName: string
  readonly title: string
  readonly description: string | null
  readonly location: string | null
  readonly start: string
  readonly end: string
  readonly allDay: boolean
  readonly status: string
  readonly recurring: boolean
  readonly htmlLink: string | null
}

export type EventChange = { readonly event: CalendarEvent }

/** Event titles and calendar names are other people's text. */
export type EventList = { readonly untrusted: true; readonly events: readonly CalendarEvent[] }

export type Ok = { readonly ok: true }
