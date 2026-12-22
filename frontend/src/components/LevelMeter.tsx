import { useEffect, useRef } from 'react'

const BARS = 24

/** Shows live microphone input, so a muted or wrong microphone is noticed before recording. */
export function LevelMeter({ stream }: { stream: MediaStream | null }) {
  const root = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!stream) return
    const context = new AudioContext()
    const analyser = context.createAnalyser()
    analyser.fftSize = 1024
    context.createMediaStreamSource(stream).connect(analyser)
    void context.resume()
    const samples = new Float32Array(analyser.fftSize)
    let shown = 0
    let frame = 0

    // Written straight to the DOM: re-rendering React sixty times a second would be wasteful.
    const draw = () => {
      analyser.getFloatTimeDomainData(samples)
      const rms = Math.sqrt(samples.reduce((sum, s) => sum + s * s, 0) / samples.length)
      const decibels = 20 * Math.log10(rms || 1e-6)
      const level = Math.min(1, Math.max(0, (decibels + 60) / 50)) // -60 dB silent, -10 dB full
      shown = Math.max(level, shown * 0.9)
      const lit = Math.round(shown * BARS)
      const meter = root.current
      if (meter) {
        meter.setAttribute('aria-valuenow', String(Math.round(shown * 100)))
        Array.from(meter.children).forEach((bar, index) => {
          ;(bar as HTMLElement).style.opacity = index < lit ? '1' : '0.18'
        })
      }
      frame = requestAnimationFrame(draw)
    }
    draw()
    return () => {
      cancelAnimationFrame(frame)
      void context.close()
    }
  }, [stream])

  return (
    <div
      ref={root}
      role="meter"
      aria-label="Microphone level"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={0}
      className="flex h-5 gap-[3px]"
    >
      {Array.from({ length: BARS }, (_, index) => (
        <span
          key={index}
          className={`flex-1 rounded-[1px] ${index >= BARS - 3 ? 'bg-thread' : 'bg-warp'}`}
          style={{ opacity: 0.18 }}
        />
      ))}
    </div>
  )
}
