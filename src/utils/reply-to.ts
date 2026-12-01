// The name is untrusted free text: drop anything that could break out of the
// display-name part of the header. It matters for a queued send: a Reply-To the
// provider rejects fails the job after the caller was already answered.
export function replyToFor(name: string | null, email: string): string {
  const display = name?.replace(/[\r\n<>",;]/g, ' ').trim()
  return display ? `${display} <${email}>` : email
}
