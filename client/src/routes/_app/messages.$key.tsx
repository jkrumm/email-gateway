import { createFileRoute, linkOptions } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { notify } from 'basalt-ui'
import { EmptyState, Facts, Page, PageBar, QueryState, Section } from 'basalt-ui/page'
import { navTarget } from 'basalt-ui/router'
import { Badge } from 'basalt-ui/ui/badge'
import { Archive, Mail, MailOpen, OctagonAlert, Star, StarOff, Trash2 } from 'lucide-react'
import { moveMessage, setFlags } from '../../lib/api'
import { useDateTime } from '../../lib/format'
import type { Classification, MessageDetail } from '../../lib/types'
import { messageQuery } from '../../queries/mail'

export const Route = createFileRoute('/_app/messages/$key')({
  component: MessagePage,
})

type FlagChange = { add?: string[]; remove?: string[] }

function classificationRow(
  label: string,
  value: string | null | undefined,
): { label: string; value: string }[] {
  return value ? [{ label, value }] : []
}

function classificationRows(
  classification: Classification | null,
): { label: string; value: string }[] {
  if (!classification) return []
  return [
    ...classificationRow('Category', classification.category),
    ...classificationRow('Priority', classification.priority),
    {
      label: 'Action required',
      value: classification.actionRequired ? 'yes' : 'no',
    },
    ...classificationRow('Summary', classification.summary),
    ...classificationRow('Suggested action', classification.suggestedAction),
    ...classificationRow('Language', classification.language),
  ]
}

function MessageBody({ body }: { body: MessageDetail['body'] }) {
  const { html, text } = body ?? { html: null, text: null }
  if (html) {
    // Untrusted mail HTML: sandbox="" disables scripts, forms and
    // same-origin access so the iframe cannot reach the session cookie.
    return <iframe title="message body" sandbox="" srcDoc={html} className="h-160 w-full" />
  }
  if (text) {
    return <pre className="font-mono text-sm break-words whitespace-pre-wrap">{text}</pre>
  }
  return (
    <EmptyState tier="section" cause="No body cached yet. Reading a message fills the cache." />
  )
}

function MessagePage() {
  const { key } = Route.useParams()
  const queryClient = useQueryClient()
  const formatDate = useDateTime()
  const query = useQuery(messageQuery(key))

  const invalidate = async () => {
    await queryClient.invalidateQueries({ queryKey: messageQuery(key).queryKey })
    await queryClient.invalidateQueries({ queryKey: ['messages'] })
  }

  const mailboxOf = (): string => {
    const mailbox = query.data?.locations[0]?.mailbox
    if (!mailbox) throw new Error('no mailbox location')
    return mailbox
  }

  const flagMutation = useMutation({
    mutationFn: (change: FlagChange) => setFlags(key, mailboxOf(), change),
    onSuccess: invalidate,
    onError: (error) => notify('error', { message: error.message }),
  })

  const moveMutation = useMutation({
    mutationFn: (toMailbox: string) => moveMessage(key, mailboxOf(), toMailbox),
    onSuccess: invalidate,
    onError: (error) => notify('error', { message: error.message }),
  })

  const message = query.data
  const busy = flagMutation.isPending || moveMutation.isPending
  const isSeen = message?.flags.includes('\\Seen') ?? false
  const isStarred = message?.flags.includes('\\Flagged') ?? false
  const classification = classificationRows(message?.classification ?? null)

  const flag = (change: FlagChange) => {
    if (!busy) flagMutation.mutate(change)
  }
  const move = (toMailbox: string) => {
    if (!busy) moveMutation.mutate(toMailbox)
  }

  return (
    <Page area="inbox">
      <PageBar
        title={message ? (message.subject ?? '(no subject)') : 'Message'}
        parent={{ label: 'Inbox', href: navTarget(linkOptions({ to: '/inbox' })) }}
        actions={
          message
            ? [
                {
                  id: 'seen',
                  label: isSeen ? 'Mark unread' : 'Mark read',
                  icon: isSeen ? Mail : MailOpen,
                  onClick: () => flag(isSeen ? { remove: ['\\Seen'] } : { add: ['\\Seen'] }),
                },
                {
                  id: 'star',
                  label: isStarred ? 'Unstar' : 'Star',
                  icon: isStarred ? StarOff : Star,
                  onClick: () =>
                    flag(isStarred ? { remove: ['\\Flagged'] } : { add: ['\\Flagged'] }),
                },
                { id: 'archive', label: 'Archive', icon: Archive, onClick: () => move('Archive') },
                { id: 'spam', label: 'Spam', icon: OctagonAlert, onClick: () => move('Spam') },
                { id: 'trash', label: 'Trash', icon: Trash2, onClick: () => move('Trash') },
              ]
            : undefined
        }
      />
      <QueryState phase={query} label="this message">
        {message ? (
          <div className="flex flex-col gap-6">
            <Facts
              rows={[
                { label: 'From', value: message.fromAddress ?? '—' },
                { label: 'Date', value: formatDate(message.date) },
                { label: 'To', value: message.toAddresses.join(', ') || '—' },
                {
                  label: 'Mailboxes',
                  value: message.locations.map((location) => (
                    <Badge key={location.mailbox}>{location.mailbox}</Badge>
                  )),
                },
              ]}
            />
            <Section title="Classification">
              {classification.length === 0 ? (
                <EmptyState tier="section" cause="Not classified yet." />
              ) : (
                <Facts rows={classification} />
              )}
            </Section>
            <Section title="Message">
              <MessageBody body={message.body} />
            </Section>
          </div>
        ) : null}
      </QueryState>
    </Page>
  )
}
