/** Reading a provider's JSON without trusting its shape. */
export type Json = Record<string, unknown>

export const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const asJson = (value: unknown): Json => (isRecord(value) ? value : {})
export const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)
export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
export const strings = (value: unknown): string[] =>
  list(value).filter((item): item is string => typeof item === 'string')
