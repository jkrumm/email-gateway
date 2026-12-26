import type { SendMessage, SendProvider } from '../providers/send-port'

// An in-memory SendProvider for tests of the send path (the send
// job). Like SES it never dedupes: every successful call records a send.
export interface FakeSendProviderOptions {
  id?: string
  // Message id for each send; a fresh sequential one when omitted.
  providerMessageId?: string
  // Make send() throw this message.
  sendError?: string
}

export interface FakeSendProvider extends SendProvider {
  readonly sent: SendMessage[]
}

export function createFakeSendProvider({
  id = 'fake',
  providerMessageId,
  sendError,
}: FakeSendProviderOptions = {}): FakeSendProvider {
  const sent: SendMessage[] = []

  return {
    id,
    sent,
    async send(message) {
      if (sendError) throw new Error(sendError)

      const messageId = providerMessageId ?? `${id}_msg_${sent.length + 1}`
      sent.push(message)
      return { providerMessageId: messageId }
    },
  }
}
