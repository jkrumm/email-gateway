import { Badge } from '@mantine/core'

const LEVELS = [
  { label: 'hidden', color: 'gray' },
  { label: 'low', color: 'gray' },
  { label: 'normal', color: 'blue' },
  { label: 'high', color: 'orange' },
  { label: 'top', color: 'red' },
]

export function ImportanceBadge({ importance }: { importance: number }) {
  const level = LEVELS[importance] ?? LEVELS[0]!
  return (
    <Badge variant="light" color={level.color}>
      {level.label}
    </Badge>
  )
}
