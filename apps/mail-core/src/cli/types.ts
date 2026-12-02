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

export type Topic = {
  readonly id: number
  readonly title: string
  readonly summary: string | null
  readonly state: string
  readonly importance: number
  readonly firstDate: string | null
  readonly lastDate: string | null
  readonly messages: number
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
