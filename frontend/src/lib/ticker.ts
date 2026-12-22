/**
 * Like setInterval, but keeps its pace while the tab is in the background.
 *
 * People switch to another tab as soon as they start recording. Browsers then stop
 * requestAnimationFrame and slow page timers to one call per second or less, which would freeze
 * the composited video. Timers inside a worker are not slowed down.
 */
export function startTicker(intervalMs: number, onTick: () => void): () => void {
  const source = `setInterval(() => postMessage(0), ${intervalMs})`
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
  const worker = new Worker(url)
  worker.onmessage = onTick
  return () => {
    worker.terminate()
    URL.revokeObjectURL(url)
  }
}
