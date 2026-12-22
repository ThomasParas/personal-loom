import type { Part, Segment } from '../api/client'
import { formatTime } from './format'

/** Index of the segment being spoken at `time`, or -1 before the first one. */
export function activeIndex(segments: Segment[], time: number): number {
  let low = 0
  let high = segments.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (segments[middle]!.start_sec <= time) low = middle + 1
    else high = middle
  }
  return low - 1
}

export function splitMatches(text: string, query: string): Part[] {
  const needle = query.trim()
  if (!needle) return [{ text, hit: false }]
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return text
    .split(new RegExp(`(${escaped})`, 'gi'))
    .map((part, index) => ({ text: part, hit: index % 2 === 1 }))
    .filter((part) => part.text)
}

export function toPlainText(segments: Segment[]): string {
  return segments.map((s) => `[${formatTime(s.start_sec)}] ${s.text}`).join('\n')
}
