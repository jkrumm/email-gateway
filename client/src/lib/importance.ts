import type { Tone } from 'basalt-ui/cards'

// A topic's importance, 0 (hidden) to 4 (top), as the word the pages print and the tone it carries.
export const IMPORTANCE_LEVELS = ['hidden', 'low', 'normal', 'high', 'top'] as const

export type ImportanceLevel = (typeof IMPORTANCE_LEVELS)[number]

export function importanceLevel(importance: number): ImportanceLevel {
  return IMPORTANCE_LEVELS[importance] ?? 'hidden'
}

const TONES: Record<ImportanceLevel, Tone> = {
  hidden: 'neutral',
  low: 'neutral',
  normal: 'info',
  high: 'warn',
  top: 'bad',
}

export function importanceTone(level: ImportanceLevel): Tone {
  return TONES[level]
}
