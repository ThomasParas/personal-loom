import { Camera, Monitor, Pause, Play, RotateCcw, Square, UserRound, X } from 'lucide-react'
import { type PointerEvent, useCallback, useEffect, useRef, useState } from 'react'
import { LevelMeter } from '../components/LevelMeter'
import { ReviewPanel } from '../components/ReviewPanel'
import { Button, buttonClass, ErrorNote, Wordmark } from '../components/ui'
import { useDevices, useInput } from '../lib/devices'
import { Draft, lostRecordings, type SavedRecording } from '../lib/drafts'
import { formatTime } from '../lib/format'
import { type BubbleCorner, type CaptureMode, Recorder } from '../lib/recorder'

const MODES = [
  { mode: 'screen', label: 'Screen', Icon: Monitor },
  { mode: 'screen-camera', label: 'Screen and camera', Icon: UserRound },
  { mode: 'camera', label: 'Camera', Icon: Camera },
] as const

const canRecord =
  typeof MediaRecorder !== 'undefined' && !!navigator.mediaDevices?.getUserMedia
const canShareScreen = canRecord && 'getDisplayMedia' in navigator.mediaDevices

type Phase = 'setup' | 'countdown' | 'recording' | 'paused' | 'review'

export function RecordPage() {
  const [phase, setPhase] = useState<Phase>('setup')
  const [mode, setMode] = useState<CaptureMode>(canShareScreen ? 'screen' : 'camera')
  const [corner, setCorner] = useState<BubbleCorner>('bottom-left')
  const [micOn, setMicOn] = useState(true)
  const [micId, setMicId] = useState('')
  const [cameraId, setCameraId] = useState('')
  const [systemAudio, setSystemAudio] = useState(false)
  const [count, setCount] = useState(3)
  const [elapsed, setElapsed] = useState(0)
  const [error, setError] = useState('')
  const [take, setTake] = useState<{ blob: Blob; duration: number } | null>(null)
  const [unsaved, setUnsaved] = useState(false)
  const [lost, setLost] = useState<SavedRecording[]>([])
  const recorder = useRef<Recorder | null>(null)
  const draft = useRef<Draft | null>(null)

  const inputsOn = canRecord && phase !== 'review'
  const mic = useInput('audio', micId, inputsOn && micOn)
  const camera = useInput('video', cameraId, inputsOn && mode !== 'screen')
  const devices = useDevices(mic.stream ?? camera.stream)

  const forgetDraft = useCallback(() => {
    void draft.current?.remove()
    draft.current = null
  }, [])

  const reset = useCallback(() => {
    forgetDraft()
    recorder.current?.dispose()
    recorder.current = null
    setTake(null)
    setUnsaved(false)
    setElapsed(0)
    setPhase('setup')
  }, [forgetDraft])

  // Leaving the page keeps the draft on purpose: it is offered again next time.
  useEffect(() => () => recorder.current?.dispose(), [])

  useEffect(() => {
    if (phase === 'setup') void lostRecordings().then(setLost)
  }, [phase])

  async function recover(saved: SavedRecording) {
    setError('')
    try {
      const recovered = await Draft.recover(saved)
      if (!recovered) return setLost(await lostRecordings()) // open in another tab by now
      draft.current = recovered.draft
      setTake({ blob: recovered.blob, duration: saved.seconds })
      setUnsaved(true)
      setPhase('review')
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const finish = useCallback(async () => {
    const current = recorder.current
    if (!current) return
    recorder.current = null
    const duration = current.seconds
    const blob = await current.stop()
    current.dispose()
    if (!blob.size) {
      setError('Nothing was recorded. Try again.')
      return reset()
    }
    setTake({ blob, duration })
    setPhase('review')
  }, [reset])

  async function begin() {
    setError('')
    try {
      const opened = await Recorder.open({
        mode,
        mic: mic.stream,
        camera: camera.stream,
        systemAudio,
        corner,
      })
      recorder.current = opened
      opened.onSourceEnded = reset // sharing was stopped before the countdown finished
      setUnsaved(true)
      setCount(3)
      setPhase('countdown')
    } catch (e) {
      const { name, message } = e as Error
      if (/by system/i.test(message)) {
        setError(
          'Your computer is blocking screen recording for this browser. On a Mac, allow it in System Settings, Privacy & Security, Screen Recording, then restart the browser.',
        )
      } else if (name !== 'NotAllowedError') {
        setError(message)
      } // Otherwise the picker was closed, which is a normal choice and not an error.
    }
  }

  useEffect(() => {
    if (phase !== 'countdown') return
    if (count > 0) {
      const timer = setTimeout(() => setCount(count - 1), 1000)
      return () => clearTimeout(timer)
    }
    const current = recorder.current
    if (!current) return
    try {
      current.onSourceEnded = () => void finish()
      const saving = Draft.start()
      draft.current = saving
      current.onChunk = (chunk) => saving.append(chunk, current.seconds)
      current.start()
      setElapsed(0)
      setPhase('recording')
    } catch (e) {
      setError((e as Error).message)
      reset()
    }
  }, [phase, count, finish, reset])

  useEffect(() => {
    if (phase !== 'recording') return
    const timer = setInterval(() => setElapsed(recorder.current?.seconds ?? 0), 250)
    return () => clearInterval(timer)
  }, [phase])

  // The tab title is the one thing still visible after switching to another tab.
  useEffect(() => {
    document.title =
      phase === 'recording'
        ? `● ${formatTime(elapsed)} Recording`
        : phase === 'paused'
          ? `Paused ${formatTime(elapsed)}`
          : 'Record · Personal Loom'
  }, [phase, elapsed])

  useEffect(() => {
    if (!unsaved) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    addEventListener('beforeunload', warn)
    return () => removeEventListener('beforeunload', warn)
  }, [unsaved])

  function pickCorner(next: BubbleCorner) {
    setCorner(next)
    recorder.current?.setCorner(next)
  }

  function restart() {
    forgetDraft()
    recorder.current?.discard()
    if (recorder.current) recorder.current.onSourceEnded = reset
    setElapsed(0)
    setCount(3)
    setPhase('countdown')
  }

  if (phase === 'review' && take) {
    return (
      <Frame>
        <ReviewPanel
          blob={take.blob}
          duration={take.duration}
          onDiscard={reset}
          onSaved={() => {
            setUnsaved(false)
            forgetDraft()
          }}
        />
      </Frame>
    )
  }

  const needsCamera = mode !== 'screen'
  const waiting = (micOn && !mic.stream) || (needsCamera && !camera.stream)
  const live = phase === 'recording' || phase === 'paused'

  return (
    <Frame showLibrary={phase === 'setup'}>
      <h1 className="sr-only">Record a video</h1>
      {phase === 'setup' && lost.length > 0 && (
        <section
          aria-labelledby="lost"
          className="mb-8 rounded-md border border-line border-l-4 border-l-thread bg-paper px-5 py-4"
        >
          <h2 id="lost" className="text-lg font-bold">
            {lost.length === 1 ? 'A recording was' : `${lost.length} recordings were`} never uploaded
          </h2>
          <ul>
            {lost.map((saved) => (
              <li key={saved.id} className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
                <span className="mr-auto">
                  {new Date(saved.startedAt).toLocaleString(undefined, {
                    dateStyle: 'medium',
                    timeStyle: 'short',
                  })}
                  <span className="ml-3 font-mono text-xs">{formatTime(saved.seconds)}</span>
                </span>
                <Button onClick={() => void recover(saved)}>
                  <RotateCcw size={16} aria-hidden /> Recover
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <Stage
          mode={mode}
          camera={camera.stream}
          corner={corner}
          onCorner={pickCorner}
        >
          {phase === 'countdown' && (
            <p
              key={count}
              role="timer"
              aria-live="assertive"
              className="text-[9rem] leading-none font-bold text-paper [animation:count_.35s_ease-out]"
            >
              {count || ''}
            </p>
          )}
          {live && (
            <p className="flex items-center gap-4 rounded bg-indigo px-5 py-3 font-mono text-4xl text-paper">
              <span
                className={`size-4 rounded-full ${phase === 'recording' ? 'animate-pulse bg-thread' : 'bg-weft'}`}
                aria-hidden
              />
              <span role="timer">{formatTime(elapsed)}</span>
              {phase === 'paused' && <span className="font-sans text-xl">Paused</span>}
            </p>
          )}
          {phase === 'setup' && mode !== 'camera' && (
            <p className="rounded bg-indigo px-4 py-2 text-lg text-weft">
              You choose the screen, window or tab after pressing record
            </p>
          )}
        </Stage>

        <div className="space-y-6">
          {!canRecord && (
            <ErrorNote>
              This browser cannot record here. Recording needs Chrome, Edge, Firefox or Safari, and
              an https:// address or localhost.
            </ErrorNote>
          )}
          {error && <ErrorNote>{error}</ErrorNote>}

          {phase === 'setup' ? (
            <>
              <fieldset>
                <legend className="mb-2 font-semibold">What to record</legend>
                <div className="grid gap-1.5">
                  {MODES.map(({ mode: value, label, Icon }) => (
                    <label
                      key={value}
                      className="flex min-h-11 cursor-pointer items-center gap-3 rounded border border-line bg-paper px-3 has-checked:border-indigo has-checked:bg-indigo has-checked:text-paper has-disabled:opacity-50 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-warp"
                    >
                      <input
                        type="radio"
                        name="mode"
                        className="sr-only"
                        disabled={value !== 'camera' && !canShareScreen}
                        checked={mode === value}
                        onChange={() => setMode(value)}
                      />
                      <Icon size={18} aria-hidden />
                      {label}
                    </label>
                  ))}
                </div>
              </fieldset>

              <div className="space-y-2.5">
                <DeviceSelect
                  label="Microphone"
                  devices={devices.filter((d) => d.kind === 'audioinput')}
                  value={micOn ? micId : 'off'}
                  offLabel="No microphone"
                  onChange={(value) => {
                    setMicOn(value !== 'off')
                    if (value !== 'off') setMicId(value)
                  }}
                />
                {micOn && !mic.error && <LevelMeter stream={mic.stream} />}
                {mic.error && <ErrorNote>{mic.error}</ErrorNote>}
              </div>

              {needsCamera && (
                <div className="space-y-2.5">
                  <DeviceSelect
                    label="Camera"
                    devices={devices.filter((d) => d.kind === 'videoinput')}
                    value={cameraId}
                    onChange={setCameraId}
                  />
                  {camera.error && <ErrorNote>{camera.error}</ErrorNote>}
                </div>
              )}

              {mode !== 'camera' && (
                <label className="flex cursor-pointer items-start gap-3">
                  <input
                    type="checkbox"
                    checked={systemAudio}
                    onChange={(event) => setSystemAudio(event.target.checked)}
                    className="mt-1 size-4 accent-indigo"
                  />
                  <span>
                    Include computer sound
                    <span className="block text-sm text-muted">
                      Chrome and Edge only. Also tick the audio option when you pick what to share.
                    </span>
                  </span>
                </label>
              )}

              <Button
                look="record"
                className="min-h-13 w-full text-lg"
                disabled={!canRecord || waiting}
                onClick={begin}
              >
                <span className="size-3 rounded-full bg-white" aria-hidden />
                Start recording
              </Button>
            </>
          ) : (
            <div className="grid gap-2">
              {live && (
                <>
                  <Button look="record" className="min-h-13 text-lg" onClick={() => void finish()}>
                    <Square size={16} fill="currentColor" aria-hidden /> Stop
                  </Button>
                  {phase === 'recording' ? (
                    <Button
                      onClick={() => {
                        recorder.current?.pause()
                        setElapsed(recorder.current?.seconds ?? 0)
                        setPhase('paused')
                      }}
                    >
                      <Pause size={16} aria-hidden /> Pause
                    </Button>
                  ) : (
                    <Button
                      onClick={() => {
                        recorder.current?.resume()
                        setPhase('recording')
                      }}
                    >
                      <Play size={16} aria-hidden /> Resume
                    </Button>
                  )}
                  <Button onClick={restart}>
                    <RotateCcw size={16} aria-hidden /> Restart
                  </Button>
                </>
              )}
              <Button look="quiet" onClick={reset}>
                <X size={16} aria-hidden /> Cancel
              </Button>
            </div>
          )}
        </div>
      </div>
    </Frame>
  )
}

function Frame({
  children,
  showLibrary = false,
}: {
  children: React.ReactNode
  showLibrary?: boolean
}) {
  return (
    <div className="mx-auto max-w-6xl px-5 pb-16 sm:px-8">
      <header className="mb-4 flex min-h-20 items-center justify-between">
        <Wordmark />
        {showLibrary && (
          <a href="/" className={buttonClass('quiet')}>
            Library
          </a>
        )}
      </header>
      <main>{children}</main>
    </div>
  )
}

function DeviceSelect({
  label,
  devices,
  value,
  offLabel,
  onChange,
}: {
  label: string
  devices: MediaDeviceInfo[]
  value: string
  offLabel?: string
  onChange: (value: string) => void
}) {
  // Before permission is granted the list holds nameless placeholders.
  const named = devices.filter((d) => d.deviceId && d.deviceId !== 'default')
  return (
    <label className="block font-semibold">
      {label}
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="mt-1.5 h-11 w-full rounded border border-line bg-paper px-2.5 font-normal"
      >
        <option value="">System default</option>
        {named.map((device) => (
          <option key={device.deviceId} value={device.deviceId}>
            {device.label || label}
          </option>
        ))}
        {offLabel && <option value="off">{offLabel}</option>}
      </select>
    </label>
  )
}

/** The picture area. In camera-bubble mode the bubble can be dragged to either bottom corner. */
function Stage({
  mode,
  camera,
  corner,
  onCorner,
  children,
}: {
  mode: CaptureMode
  camera: MediaStream | null
  corner: BubbleCorner
  onCorner: (corner: BubbleCorner) => void
  children: React.ReactNode
}) {
  const stage = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<{ startX: number; startY: number; x: number; y: number } | null>(null)
  const video = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    if (video.current) video.current.srcObject = camera
  }, [camera, mode])

  function drop(event: PointerEvent) {
    setDrag(null)
    const box = stage.current?.getBoundingClientRect()
    if (!box || !drag) return
    const moved = Math.abs(event.clientX - drag.startX) > 4
    if (moved) onCorner(event.clientX < box.left + box.width / 2 ? 'bottom-left' : 'bottom-right')
  }

  return (
    <div>
      <div
        ref={stage}
        className="twill relative grid aspect-video place-items-center overflow-hidden rounded-md"
      >
        {mode === 'camera' && (
          <video
            ref={video}
            autoPlay
            muted
            playsInline
            className="absolute inset-0 size-full object-cover"
          />
        )}
        {mode === 'screen-camera' && (
          <div
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId)
              setDrag({ startX: event.clientX, startY: event.clientY, x: 0, y: 0 })
            }}
            onPointerMove={(event) => {
              if (drag) {
                setDrag({ ...drag, x: event.clientX - drag.startX, y: event.clientY - drag.startY })
              }
            }}
            onPointerUp={drop}
            onPointerCancel={() => setDrag(null)}
            className="absolute bottom-[3%] aspect-square h-[24%] cursor-grab touch-none overflow-hidden rounded-full border-2 border-white bg-warp active:cursor-grabbing"
            style={{
              [corner === 'bottom-left' ? 'left' : 'right']: '1.7%',
              transform: drag ? `translate(${drag.x}px, ${drag.y}px)` : undefined,
            }}
          >
            <video
              ref={video}
              autoPlay
              muted
              playsInline
              className="pointer-events-none size-full -scale-x-100 object-cover"
            />
          </div>
        )}
        <div className="relative">{children}</div>
      </div>
      {mode === 'screen-camera' && (
        <div role="group" aria-label="Camera position" className="mt-3 flex items-center gap-2">
          <span className="mr-1 text-muted">Drag the bubble, or place it</span>
          {(['bottom-left', 'bottom-right'] as const).map((value) => (
            <Button
              key={value}
              look={corner === value ? 'primary' : 'plain'}
              aria-pressed={corner === value}
              onClick={() => onCorner(value)}
            >
              {value === 'bottom-left' ? 'Left' : 'Right'}
            </Button>
          ))}
        </div>
      )}
    </div>
  )
}
