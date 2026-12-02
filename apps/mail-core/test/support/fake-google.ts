/** An in-memory Google: the token endpoint, the Gmail REST endpoints the sync reads, messages.batchModify and the Calendar reads. */
import type { FetchLike } from '../../src/google/auth.ts'

export type FakeMail = {
  id: string
  threadId: string
  labelIds: string[]
  raw: string
  internalDate: number
}

type HistoryEvent = {
  id: number
  messagesAdded?: string[]
  messagesDeleted?: string[]
  labelsAdded?: string[]
}

export const hex = (decimal: string) => BigInt(decimal).toString(16)

export function rawMail(input: {
  subject: string
  messageId: string
  body?: string
  from?: string
  attachment?: { filename: string; content: string }
}): string {
  const lines = [
    `From: Sender <${input.from ?? 'sender@example.com'}>`,
    'To: owner@example.org',
    `Subject: ${input.subject}`,
    `Message-ID: <${input.messageId}>`,
    'Date: Mon, 30 Nov 2026 10:00:00 +0000',
    'MIME-Version: 1.0',
  ]
  if (!input.attachment) {
    return [
      ...lines,
      'Content-Type: text/plain; charset=utf-8',
      '',
      input.body ?? 'Plain body.',
      '',
    ].join('\r\n')
  }
  return [
    ...lines,
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset=utf-8',
    '',
    input.body ?? 'Plain body.',
    '--b1',
    'Content-Type: application/pdf; name="' + input.attachment.filename + '"',
    'Content-Disposition: attachment; filename="' + input.attachment.filename + '"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(input.attachment.content).toString('base64'),
    '--b1--',
    '',
  ].join('\r\n')
}

const wrap = (ids?: string[]) => ids?.map((id) => ({ message: { id } }))

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

export class FakeGoogle {
  readonly mails = new Map<string, FakeMail>()
  readonly calls: string[] = []
  readonly gmailRequests: { method: string; path: string }[] = []
  /** The bodies messages.batchModify received, in order. */
  readonly modifications: { ids: string[]; addLabelIds: string[]; removeLabelIds: string[] }[] = []
  /** An HTTP status that messages.batchModify answers instead of applying the change, or null. */
  failModify: number | null = null
  historyId = 1000
  events: HistoryEvent[] = []
  pageSize = 500
  /** 'invalid_grant' makes the refresh grant fail; 'ok' lets it through. */
  refresh: 'ok' | 'invalid_grant' = 'ok'
  historyExpired = false
  /** An HTTP status that messages.get answers instead of the message, or null. */
  failMessages: number | null = null
  /** messages.get rejects like a dropped socket. */
  dropMessages = false
  /** The e-mail the next authorization-code exchange reports. */
  codeEmail = 'owner@example.org'
  userLabels = [{ id: 'Label_1', name: 'Bank', type: 'user' }]
  calendars: unknown[] = [
    {
      id: 'owner@example.org',
      summary: 'Owner',
      primary: true,
      selected: true,
      accessRole: 'owner',
      timeZone: 'Europe/Berlin',
    },
    { id: 'holidays', summary: 'Holidays', selected: true, accessRole: 'reader' },
    { id: 'hidden', summary: 'Hidden', accessRole: 'reader' },
  ]
  calendarEvents = new Map<string, unknown[]>()
  readonly eventQueries: URLSearchParams[] = []

  add(mail: FakeMail, event: 'added' | 'silent' = 'added') {
    this.mails.set(mail.id, mail)
    if (event === 'added') this.events.push({ id: ++this.historyId, messagesAdded: [mail.id] })
  }

  relabel(id: string, labelIds: string[]) {
    const mail = this.mails.get(id)
    if (mail) mail.labelIds = labelIds
    this.events.push({ id: ++this.historyId, labelsAdded: [id] })
  }

  remove(id: string) {
    this.mails.delete(id)
    this.events.push({ id: ++this.historyId, messagesDeleted: [id] })
  }

  idToken(email: string) {
    const payload = Buffer.from(JSON.stringify({ email, email_verified: true })).toString(
      'base64url',
    )
    return `e30.${payload}.sig`
  }

  readonly fetch: FetchLike = async (input, init) => {
    const url = new URL(input)
    this.calls.push(`${init?.method ?? 'GET'} ${url.host}${url.pathname}`)
    if (url.host === 'oauth2.googleapis.com')
      return this.token(init?.body instanceof URLSearchParams ? init.body.toString() : '')
    if (url.host === 'gmail.googleapis.com')
      return this.gmail(url, init?.method ?? 'GET', init?.body)
    if (url.host === 'www.googleapis.com') return this.calendar(url)
    return json({}, 404)
  }

  private token(body: string) {
    const form = new URLSearchParams(body)
    if (form.get('grant_type') === 'refresh_token') {
      if (this.refresh === 'invalid_grant') {
        return json(
          { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' },
          400,
        )
      }
      return json({ access_token: 'access-refreshed', expires_in: 3600, token_type: 'Bearer' })
    }
    return json({
      access_token: 'access-first',
      expires_in: 3600,
      refresh_token: 'refresh-secret-value',
      scope: 'openid email',
      id_token: this.idToken(this.codeEmail),
    })
  }

  private batchModify(body: unknown) {
    if (this.failModify !== null) return json({ error: { code: this.failModify } }, this.failModify)
    const request = (typeof body === 'string' ? JSON.parse(body) : {}) as {
      ids?: string[]
      addLabelIds?: string[]
      removeLabelIds?: string[]
    }
    const ids = request.ids ?? []
    if (ids.length === 0 || ids.length > 1000) return json({ error: { code: 400 } }, 400)
    const add = request.addLabelIds ?? []
    const remove = request.removeLabelIds ?? []
    this.modifications.push({ ids, addLabelIds: add, removeLabelIds: remove })
    for (const id of ids) {
      const mail = this.mails.get(id)
      if (!mail) continue
      mail.labelIds = [
        ...new Set([...mail.labelIds.filter((label) => !remove.includes(label)), ...add]),
      ]
      this.events.push({ id: ++this.historyId, labelsAdded: [id] })
    }
    return new Response(null, { status: 204 })
  }

  private gmail(url: URL, method: string, body: unknown) {
    const path = url.pathname.replace('/gmail/v1/users/me', '')
    this.gmailRequests.push({ method, path })
    if (method === 'POST' && path === '/messages/batchModify') return this.batchModify(body)
    if (path === '/profile') return json({ historyId: String(this.historyId) })
    if (path === '/labels')
      return json({ labels: [...this.userLabels, { id: 'INBOX', name: 'INBOX', type: 'system' }] })
    if (path === '/messages') {
      const ids = [...this.mails.keys()].toReversed()
      const start = Number(url.searchParams.get('pageToken') ?? 0)
      const page = ids.slice(start, start + this.pageSize)
      return json({
        messages: page.map((id) => ({ id, threadId: this.mails.get(id)?.threadId })),
        ...(start + this.pageSize < ids.length
          ? { nextPageToken: String(start + this.pageSize) }
          : {}),
      })
    }
    if (path === '/history') {
      if (this.historyExpired) return json({ error: { code: 404 } }, 404)
      const since = Number(url.searchParams.get('startHistoryId'))
      const fresh = this.events.filter((event) => event.id > since)
      return json({
        history: fresh.map((event) => ({
          id: String(event.id),
          messagesAdded: wrap(event.messagesAdded),
          messagesDeleted: wrap(event.messagesDeleted),
          labelsAdded: wrap(event.labelsAdded),
        })),
        historyId: String(this.historyId),
      })
    }
    if (this.dropMessages && path.startsWith('/messages/')) throw new TypeError('fetch failed')
    if (this.failMessages !== null && path.startsWith('/messages/')) {
      return json({ error: { code: this.failMessages } }, this.failMessages)
    }
    const single = /^\/messages\/([0-9a-f]+)$/.exec(path)
    if (single) {
      const mail = this.mails.get(single[1]!)
      if (!mail) return json({ error: { code: 404 } }, 404)
      const base = { id: mail.id, threadId: mail.threadId, labelIds: mail.labelIds }
      if (url.searchParams.get('format') === 'raw') {
        return json({
          ...base,
          raw: Buffer.from(mail.raw).toString('base64url'),
          internalDate: String(mail.internalDate),
          sizeEstimate: mail.raw.length,
        })
      }
      return json(base)
    }
    return json({ error: { code: 404 } }, 404)
  }

  private calendar(url: URL) {
    if (url.pathname === '/calendar/v3/users/me/calendarList')
      return json({ items: this.calendars })
    const events = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(url.pathname)
    if (events) {
      this.eventQueries.push(url.searchParams)
      return json({ items: this.calendarEvents.get(decodeURIComponent(events[1]!)) ?? [] })
    }
    return json({}, 404)
  }
}
