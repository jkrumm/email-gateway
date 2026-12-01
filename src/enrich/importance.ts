// How much a message deserves the owner's attention, from the classification
// the `classify` job already stored: no model call of its own. 0 is noise and
// hidden by default; 4 is the top.
export interface RankInput {
  category: string | null
  priority: string | null
  actionRequired: boolean | null
}

export const HIDDEN_IMPORTANCE = 0
export const DEFAULT_MIN_IMPORTANCE = 1
export const MAX_IMPORTANCE = 4

// Never surfaced, whatever they claim: "act now" is what marketing says. Noise
// and the rest never share a topic by assignment (src/db/topics.ts).
export const NOISE_CATEGORIES = ['newsletter', 'marketing', 'spam'] as const

export function isNoise(category: string | null): boolean {
  return NOISE_CATEGORIES.some((noise) => noise === category)
}

const BASE: Record<string, number> = {
  personal: 3,
  customer: 3,
  inquiry: 3,
  invoice: 2,
  support: 2,
  feedback: 2,
  notification: 2,
  other: 1,
}

export function rankMessage({ category, priority, actionRequired }: RankInput): number {
  // Not classified yet: show it rather than hide what is unknown.
  if (category === null) return DEFAULT_MIN_IMPORTANCE
  if (isNoise(category)) return HIDDEN_IMPORTANCE
  // An automated mail only counts when it asks for something or is urgent.
  if (category === 'notification' && !actionRequired && priority !== 'high') {
    return HIDDEN_IMPORTANCE
  }

  const adjust = (priority === 'high' ? 1 : priority === 'low' ? -1 : 0) + (actionRequired ? 1 : 0)
  const score = (BASE[category] ?? 1) + adjust
  return Math.min(Math.max(score, DEFAULT_MIN_IMPORTANCE), MAX_IMPORTANCE)
}
