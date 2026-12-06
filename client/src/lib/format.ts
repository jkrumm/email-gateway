import { useFormat } from 'basalt-ui'

export function accountProvider(account: string): string {
  const [provider] = account.split(':')
  return provider ?? account
}

/** Prints an ISO timestamp as the provider's locale writes a date and time; `—` for none or an invalid one. */
export function useDateTime(): (value: string | Date | null | undefined) => string {
  const f = useFormat()
  return (value) => {
    if (!value) return '—'
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? '—' : f.dateTime(date, 'short')
  }
}
