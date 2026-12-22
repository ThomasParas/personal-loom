import { Check, Download } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { api, ApiError, uploadRecording, type UploadTarget, type Video } from '../api/client'
import { copyText } from '../lib/clipboard'
import { formatBytes, formatTime, shareUrl } from '../lib/format'
import { Button, buttonClass, CopyButton, ErrorNote, Modal } from './ui'

const MIN_LENGTH_SEC = 0.5

type Stage = 'editing' | 'uploading' | 'done'

export function ReviewPanel({
  blob,
  duration,
  onDiscard,
  onSaved,
}: {
  blob: Blob
  duration: number
  onDiscard: () => void
  onSaved: () => void
}) {
  const url = useMemo(() => URL.createObjectURL(blob), [blob])
  const [title, setTitle] = useState(
    () =>
      `Recording ${new Date().toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`,
  )
  const [trim, setTrim] = useState({ start: 0, end: duration })
  const [stage, setStage] = useState<Stage>('editing')
  const [progress, setProgress] = useState(0)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const [confirming, setConfirming] = useState(false)
  // Survives most failed attempts, so trying again keeps the same share link.
  const slot = useRef<{ video: Video; upload: UploadTarget; sent: boolean } | null>(null)
  const [saved, setSaved] = useState<Video | null>(null)
  const abort = useRef<AbortController | null>(null)
  const player = useRef<HTMLVideoElement>(null)
  const seekable = useRef(false)

  function discard() {
    URL.revokeObjectURL(url) // otherwise the browser keeps the whole recording in memory
    onDiscard()
  }

  async function prepare() {
    slot.current ??= { ...(await api.createVideo(title, blob.type)), sent: false }
    return slot.current
  }

  async function upload() {
    setStage('uploading')
    setError('')
    abort.current = new AbortController()
    const prepared = prepare()
    // Started before anything is awaited: browsers only allow copying as part of the click.
    copyText(prepared.then(({ video }) => shareUrl(video.slug))).then(
      () => setCopied(true),
      () => setCopied(false),
    )
    try {
      const current = await prepared
      if (!current.sent) {
        await uploadRecording(current.upload, blob, {
          onProgress: setProgress,
          signal: abort.current.signal,
        })
        current.sent = true
      }
      const video = await api.finalize(current.video.id, {
        trim_start_sec: trim.start > 0 ? trim.start : null,
        trim_end_sec: trim.end < duration ? trim.end : null,
      })
      setSaved(video)
      setStage('done')
      onSaved()
    } catch (e) {
      if ((e as Error).name === 'AbortError') {
        const cancelled = slot.current
        slot.current = null
        if (cancelled) void api.deleteVideo(cancelled.video.id).catch(() => {})
      } else {
        // The upload link expired, or the server cleaned up this unfinished upload. Start afresh.
        if (e instanceof ApiError && [403, 404].includes(e.status)) slot.current = null
        setError(`${(e as Error).message}. Your recording is still here; try again or save a copy.`)
      }
      setProgress(0)
      setStage('editing')
    }
  }

  function moveTrim(edge: 'start' | 'end', value: number) {
    const next =
      edge === 'start'
        ? { ...trim, start: Math.max(0, Math.min(value, trim.end - MIN_LENGTH_SEC)) }
        : { ...trim, end: Math.min(duration, Math.max(value, trim.start + MIN_LENGTH_SEC)) }
    setTrim(next)
    if (player.current) player.current.currentTime = next[edge]
  }

  if (stage === 'done' && saved) {
    return (
      <section className="mx-auto max-w-xl pt-10">
        <h1 className="flex items-center gap-3 text-3xl font-bold tracking-tight">
          <Check className="text-thread" size={30} aria-hidden />
          {copied ? 'Uploaded, link copied' : 'Uploaded'}
        </h1>
        <p className="mt-2 text-lg text-muted">
          The link works now. The video appears there as soon as it is processed.
        </p>
        <p className="mt-6 rounded border border-line bg-paper px-4 py-3 font-mono text-sm break-all select-all">
          {shareUrl(saved.slug)}
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          <CopyButton look="primary" text={() => shareUrl(saved.slug)}>
            Copy link
          </CopyButton>
          <a href={`/v/${saved.slug}`} className={buttonClass()}>
            Open video
          </a>
          <a href="/" className={buttonClass()}>
            Go to library
          </a>
          <Button look="quiet" onClick={discard}>
            Record another
          </Button>
        </div>
      </section>
    )
  }

  const uploading = stage === 'uploading'
  const percent = (seconds: number) => `${(seconds / duration) * 100}%`
  return (
    <section className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_20rem]">
      <div>
        <video
          ref={player}
          src={url}
          controls
          playsInline
          onLoadedMetadata={(event) => {
            // Browser recordings have no length in their header. Seeking far past the end makes
            // the browser find the real one, after which the seek bar and trimming work.
            if (Number.isFinite(event.currentTarget.duration)) seekable.current = true
            else event.currentTarget.currentTime = Number.MAX_SAFE_INTEGER
          }}
          onDurationChange={(event) => {
            if (seekable.current || !Number.isFinite(event.currentTarget.duration)) return
            seekable.current = true
            event.currentTarget.currentTime = 0
          }}
          onTimeUpdate={(event) => {
            const video = event.currentTarget
            if (seekable.current && !video.paused && video.currentTime >= trim.end) video.pause()
          }}
          onPlay={(event) => {
            const video = event.currentTarget
            const outside = video.currentTime < trim.start || video.currentTime >= trim.end - 0.1
            if (outside) video.currentTime = trim.start
          }}
          className="aspect-video w-full rounded-md bg-indigo"
        />

        <fieldset disabled={uploading} className="mt-5">
          <legend className="mb-2 font-semibold">
            Trim <span className="font-normal text-muted">(optional)</span>
          </legend>
          <div className="trim twill relative h-8 rounded">
            <div
              className="absolute inset-y-0 border-y-2 border-thread bg-paper/25"
              style={{ left: percent(trim.start), right: `calc(100% - ${percent(trim.end)})` }}
            />
            {(['start', 'end'] as const).map((edge) => (
              <input
                key={edge}
                type="range"
                aria-label={edge === 'start' ? 'Start at' : 'End at'}
                aria-valuetext={formatTime(trim[edge])}
                min={0}
                max={duration}
                step={0.1}
                value={trim[edge]}
                onChange={(event) => moveTrim(edge, event.target.valueAsNumber)}
              />
            ))}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
            <span className="mr-auto font-mono text-xs">
              {formatTime(trim.start)} to {formatTime(trim.end)}
            </span>
            <Button onClick={() => moveTrim('start', player.current?.currentTime ?? 0)}>
              Start here
            </Button>
            <Button onClick={() => moveTrim('end', player.current?.currentTime ?? duration)}>
              End here
            </Button>
          </div>
        </fieldset>
      </div>

      <div className="space-y-5">
        <label className="block font-semibold">
          Title
          <input
            value={title}
            maxLength={200}
            disabled={uploading || slot.current !== null}
            onChange={(event) => setTitle(event.target.value)}
            className="mt-1.5 h-11 w-full rounded border border-line bg-paper px-3 font-normal disabled:text-muted"
          />
        </label>

        {error && <ErrorNote>{error}</ErrorNote>}

        {uploading ? (
          <div>
            <div
              role="progressbar"
              aria-label="Upload"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(progress * 100)}
              className="h-3 overflow-hidden rounded-sm bg-line"
            >
              <div className="twill h-full" style={{ width: `${progress * 100}%` }} />
            </div>
            <div className="mt-2 flex items-center justify-between">
              <span className="font-mono text-xs">
                {Math.round(progress * 100)}% of {formatBytes(blob.size)}
              </span>
              <Button look="quiet" onClick={() => abort.current?.abort()}>
                Cancel upload
              </Button>
            </div>
          </div>
        ) : (
          <Button look="record" className="min-h-12 w-full" disabled={!title.trim()} onClick={upload}>
            Upload & Copy Share Link
          </Button>
        )}

        <div className="flex flex-wrap gap-2">
          <a
            href={url}
            download={`${title.trim() || 'recording'}.${blob.type.includes('mp4') ? 'mp4' : 'webm'}`}
            className={buttonClass()}
          >
            <Download size={16} aria-hidden /> Save a copy
          </a>
          <Button look="quiet" disabled={uploading} onClick={() => setConfirming(true)}>
            Discard
          </Button>
        </div>
      </div>

      {confirming && (
        <Modal title="Discard this recording?" onClose={() => setConfirming(false)}>
          <p className="mb-5">It has not been uploaded, so it will be gone for good.</p>
          <div className="flex justify-end gap-2">
            <Button look="quiet" onClick={() => setConfirming(false)}>
              Keep it
            </Button>
            <Button
              look="record"
              onClick={() => {
                if (slot.current) void api.deleteVideo(slot.current.video.id).catch(() => {})
                discard()
              }}
            >
              Discard recording
            </Button>
          </div>
        </Modal>
      )}
    </section>
  )
}
