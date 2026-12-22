const pad = (n: number) => String(n).padStart(2, '0')

/** Seconds as MM:SS, or H:MM:SS from one hour up. */
export function formatTime(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0
  const hours = Math.floor(total / 3600)
  const rest = `${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`
  return hours ? `${hours}:${rest}` : rest
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${Number(value.toFixed(1))} ${units[unit]}`
}

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
}

/** The `?t=` parameter of a share link, in seconds. */
export function parseStartTime(param: string | null): number {
  const seconds = Number(param)
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0
}

export function shareUrl(slug: string, seconds?: number): string {
  const time = seconds === undefined ? '' : `?t=${Math.floor(seconds)}`
  return `${location.origin}/v/${slug}${time}`
}
