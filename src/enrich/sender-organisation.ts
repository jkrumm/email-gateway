// Who a message is from, at the level topics are grouped by: the registrable
// domain of the other party. At a mail provider for private people the domain
// says nothing, so the whole address is the organisation.
const PERSONAL_MAIL_DOMAINS = new Set([
  'aol.com',
  'fastmail.com',
  'freenet.de',
  'gmail.com',
  'gmx.at',
  'gmx.ch',
  'gmx.de',
  'gmx.net',
  'googlemail.com',
  'hotmail.com',
  'hotmail.de',
  'icloud.com',
  'live.com',
  'live.de',
  'mac.com',
  'me.com',
  'outlook.com',
  'outlook.de',
  'pm.me',
  'posteo.de',
  'proton.me',
  'protonmail.com',
  't-online.de',
  'web.de',
  'yahoo.com',
  'yahoo.de',
])

// Second levels that are not an organisation on their own (example.co.uk).
const SHARED_SECOND_LEVELS = new Set(['ac', 'co', 'com', 'gov', 'net', 'org'])

export function organisationOf(address: string | null | undefined): string | null {
  const normalized = address?.trim().toLowerCase()
  if (!normalized) return null
  const at = normalized.lastIndexOf('@')
  if (at <= 0) return null
  const labels = normalized
    .slice(at + 1)
    .split('.')
    .filter(Boolean)
  if (labels.length === 0) return null

  const country = labels.at(-1)!.length === 2
  const take = country && labels.length > 2 && SHARED_SECOND_LEVELS.has(labels.at(-2)!) ? 3 : 2
  const domain = labels.slice(-take).join('.')
  return PERSONAL_MAIL_DOMAINS.has(domain) ? normalized : domain
}

// The other party of a message: its sender, or the first recipient when the
// mailbox owner wrote it (a synced Sent folder).
export function senderOrganisation({
  fromAddress,
  toAddresses,
  ownAddress,
}: {
  fromAddress: string | null
  toAddresses: string[]
  ownAddress: string
}): string | null {
  const own = ownAddress.toLowerCase()
  const fromOwner = fromAddress?.toLowerCase() === own
  const counterpart = fromOwner
    ? (toAddresses.find((address) => address.toLowerCase() !== own) ?? fromAddress)
    : fromAddress
  return organisationOf(counterpart)
}
