import {
  MessageGoneError,
  type MailProvider,
  type Message,
  type MessageRef,
} from '../providers/port'

// Reads a message from the first of its locations that still holds it. A
// location whose uid has left its mailbox (MessageGoneError) is skipped, not
// retried; any other failure propagates so the job's retry budget applies.
// Null when every location is gone — the message no longer exists anywhere
// the store knows of, and no later attempt can read it.
export async function readFromAnyLocation({
  provider,
  locations,
}: {
  provider: MailProvider
  locations: { providerRef: unknown }[]
}): Promise<Message | null> {
  for (const location of locations) {
    try {
      return await provider.read(location.providerRef as MessageRef)
    } catch (error) {
      if (!(error instanceof MessageGoneError)) throw error
    }
  }
  return null
}
