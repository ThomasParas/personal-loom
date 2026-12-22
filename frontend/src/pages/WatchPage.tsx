import { Download } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useParams, useSearchParams } from 'react-router'
import { api, type Segment, type SharedVideo } from '../api/client'
import { buttonClass, CopyButton, Marked } from '../components/ui'
import { formatDate, formatTime, parseStartTime, shareUrl } from '../lib/format'
import { activeIndex, splitMatches, toPlainText } from '../lib/transcript'

const SPEEDS = [1, 1.25, 1.5, 2]
const SKIP_SEC = 10
const POLL_MS = 3000

export function WatchPage() {
  const slug = useParams().slug!
  const [params] = useSearchParams()
  const [shared, setShared] = useState<SharedVideo | null>(null)
  const [error, setError] = useState('')
  const [views, setViews] = useState<number | null>(null)
  // Kept apart from `shared`: media links change as they are renewed, and swapping the source
  // during a status poll would restart playback.
  const [source, setSource] = useState<string | null>(null)
  const [time, setTime] = useState(0)
  const [speed, setSpeed] = useState(1)
  const video = useRef<HTMLVideoElement>(null)
  const counted = useRef(false)
  const resumeAt = useRef(parseStartTime(params.get('t')))
  const renewed = useRef(false)

  const load = useCallback(
    () =>
      api.shared(slug).then(
        (next) => {
          setShared(next)
          setSource((current) => current ?? next.video_url)
          return next
        },
        (e: Error) => setError(e.message),
      ),
    [slug],
  )

  useEffect(() => {
    void load().then((found) => {
      if (!found || counted.current) return
      counted.current = true
      api.countView(slug).then(
        ({ view_count }) => setViews(view_count),
        () => {}, // a missed count is not worth bothering the viewer with
      )
    })
  }, [load, slug])

  const pending =
    shared?.status === 'uploading' ||
    shared?.status === 'processing' ||
    (shared?.status === 'ready' && shared.transcript_status === 'pending')
  useEffect(() => {
    if (!pending) return
    const timer = setInterval(() => void load(), POLL_MS)
    return () => clearInterval(timer)
  }, [pending, load])

  useEffect(() => {
    if (shared) document.title = shared.title
  }, [shared])

  const seek = useCallback((seconds: number) => {
    if (video.current) video.current.currentTime = Math.max(0, seconds)
  }, [])

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const player = video.current
      const target = event.target as HTMLElement
      if (!player || event.metaKey || event.ctrlKey || event.altKey) return
      if (target.closest('input, textarea, select')) return
      switch (event.key.toLowerCase()) {
        case ' ':
          // A focused control handles Space itself. That includes the player, whose built-in
          // toggle runs even after preventDefault and would undo ours.
          if (target.closest('button, a, video')) return
          if (player.paused) void player.play()
          else player.pause()
          break
        case 'j':
          seek(player.currentTime - SKIP_SEC)
          break
        case 'l':
          seek(player.currentTime + SKIP_SEC)
          break
        case 'm':
          player.muted = !player.muted
          break
        case 'f':
          if (document.fullscreenElement) void document.exitFullscreen()
          else void player.requestFullscreen?.()
          break
        default:
          return
      }
      event.preventDefault()
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [seek])

  /** Media links expire. If a tab was left open that long, get a fresh one and carry on. */
  function renewSource() {
    if (renewed.current) return
    renewed.current = true
    resumeAt.current = video.current?.currentTime ?? 0
    void api.shared(slug).then(
      (next) => setSource(next.video_url),
      () => {},
    )
  }

  if (error) {
    return (
      <Notice title="Video unavailable">
        <p>{error}</p>
      </Notice>
    )
  }
  if (!shared) return null

  const viewCount = views ?? shared.view_count
  return (
    <div className="mx-auto max-w-[96rem] px-4 py-6 sm:px-8 lg:grid lg:h-dvh lg:grid-cols-[minmax(0,1fr)_24rem] lg:gap-8">
      <main className="min-w-0 lg:overflow-y-auto">
        {source ? (
          <video
            ref={video}
            src={source}
            poster={shared.thumbnail_url ?? undefined}
            controls
            playsInline
            preload="metadata"
            onLoadedMetadata={(event) => {
              if (resumeAt.current) event.currentTarget.currentTime = resumeAt.current
              event.currentTarget.playbackRate = speed
            }}
            onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)}
            onSeeked={(event) => setTime(event.currentTarget.currentTime)}
            onError={renewSource}
            className="max-h-[72dvh] w-full rounded-md bg-indigo"
            style={{ aspectRatio: `${shared.width ?? 16} / ${shared.height ?? 9}` }}
          />
        ) : (
          <div
            className={`twill grid aspect-video place-items-center rounded-md p-6 text-center text-lg text-paper ${pending ? 'twill-moving' : ''}`}
          >
            <p role="status" className="rounded bg-indigo px-4 py-2">
              {shared.status === 'failed'
                ? 'This video could not be processed.'
                : shared.status === 'uploading'
                  ? 'This video is still uploading. It will appear here when it is ready.'
                  : 'This video is being prepared. It will appear here when it is ready.'}
            </p>
          </div>
        )}

        <h1 className="mt-5 text-2xl leading-tight font-bold tracking-tight break-words sm:text-3xl">
          {shared.title}
        </h1>
        <p className="mt-1 flex gap-4 text-muted">
          <span>{formatDate(shared.created_at)}</span>
          <span>{viewCount === 1 ? '1 view' : `${viewCount} views`}</span>
        </p>

        {source && (
          <div className="mt-5 flex flex-wrap items-center gap-2">
            <div role="group" aria-label="Playback speed" className="mr-2 flex rounded border border-line bg-paper">
              {SPEEDS.map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={speed === value}
                  onClick={() => {
                    setSpeed(value)
                    if (video.current) video.current.playbackRate = value
                  }}
                  className="min-h-10 px-3 font-mono text-xs transition-colors first:rounded-l last:rounded-r hover:bg-indigo/8 aria-pressed:bg-indigo aria-pressed:text-paper"
                >
                  {value}x
                </button>
              ))}
            </div>
            <CopyButton text={() => shareUrl(slug, video.current?.currentTime ?? 0)}>
              Copy link at current time
            </CopyButton>
            {shared.download_url && (
              <a href={shared.download_url} download className={buttonClass()}>
                <Download size={16} aria-hidden /> Download MP4
              </a>
            )}
          </div>
        )}
        {source && (
          <p className="mt-4 hidden text-sm text-muted lg:block">
            Space plays and pauses, J and L skip 10 seconds, M mutes, F goes full screen.
          </p>
        )}
      </main>

      {source && <Transcript shared={shared} time={time} onSeek={seek} />}
    </div>
  )
}

function Transcript({
  shared,
  time,
  onSeek,
}: {
  shared: SharedVideo
  time: number
  onSeek: (seconds: number) => void
}) {
  const { segments, transcript_status: status } = shared
  const [query, setQuery] = useState('')
  const list = useRef<HTMLOListElement>(null)
  const lastScroll = useRef(0)
  const active = activeIndex(segments, time)

  const lines = useMemo(() => {
    const all = segments.map((segment, index) => ({
      segment,
      index,
      parts: splitMatches(segment.text, query),
    }))
    return query.trim() ? all.filter((line) => line.parts.some((part) => part.hit)) : all
  }, [segments, query])

  // Follow playback, unless the viewer has just been reading somewhere else.
  useEffect(() => {
    const container = list.current
    const line = container?.querySelector<HTMLElement>('[aria-current]')
    if (!container || !line || Date.now() - lastScroll.current < 4000) return
    container.scrollTo({
      top: line.offsetTop - container.clientHeight / 3,
      behavior: 'smooth',
    })
  }, [active])
  const noteScroll = () => {
    lastScroll.current = Date.now()
  }

  return (
    <aside
      aria-label="Transcript"
      className="mt-8 flex max-h-[80dvh] min-h-0 flex-col rounded-md border border-line bg-paper lg:mt-0 lg:max-h-none"
    >
      <div className="flex items-center justify-between gap-2 border-b border-line py-2 pr-2 pl-5">
        <h2 className="text-lg font-bold">Transcript</h2>
        {segments.length > 0 && (
          <CopyButton look="quiet" text={() => toPlainText(segments)}>
            Copy full transcript
          </CopyButton>
        )}
      </div>
      {segments.length === 0 ? (
        <p className="p-5 text-muted" role="status">
          {status === 'pending'
            ? 'Transcribing. The text will appear here shortly.'
            : status === 'ready'
              ? 'No speech was found in this video.'
              : 'This video has no transcript.'}
        </p>
      ) : (
        <>
          <input
            type="search"
            aria-label="Search this transcript"
            placeholder="Search this transcript"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="m-3 h-10 rounded border border-line bg-white px-3 placeholder:text-muted"
          />
          {lines.length === 0 && <p className="px-5 pb-5 text-muted">No line contains that.</p>}
          <ol
            ref={list}
            onWheel={noteScroll}
            onTouchMove={noteScroll}
            className="relative min-h-0 flex-1 overflow-y-auto px-5 pb-6"
          >
            {lines.map(({ segment, index, parts }) => (
              <Line
                key={index}
                segment={segment}
                state={index === active ? 'active' : index < active ? 'past' : 'ahead'}
                onSeek={onSeek}
              >
                <Marked parts={parts} />
              </Line>
            ))}
          </ol>
        </>
      )}
    </aside>
  )
}

/** One spoken line. The thread on its left turns red as playback passes, with a knot at "now". */
function Line({
  segment,
  state,
  onSeek,
  children,
}: {
  segment: Segment
  state: 'active' | 'past' | 'ahead'
  onSeek: (seconds: number) => void
  children: ReactNode
}) {
  return (
    <li className={`border-l-2 ${state === 'ahead' ? 'border-line' : 'border-thread'}`}>
      <button
        type="button"
        aria-current={state === 'active' || undefined}
        onClick={() => onSeek(segment.start_sec)}
        className={`relative grid w-full grid-cols-[3.75rem_1fr] items-baseline rounded-r py-2 pr-2 pl-4 text-left leading-snug transition-colors hover:bg-indigo/6 ${state === 'active' ? 'bg-indigo/6 font-semibold' : ''}`}
      >
        {state === 'active' && (
          <span className="absolute top-3 -left-[7px] size-3 rounded-full bg-thread" aria-hidden />
        )}
        <span className="font-mono text-xs font-normal text-warp">{formatTime(segment.start_sec)}</span>
        <span>{children}</span>
      </button>
    </li>
  )
}

function Notice({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="twill grid min-h-dvh place-items-center p-6">
      <div className="max-w-md rounded-md bg-paper p-8">
        <h1 className="mb-2 text-2xl font-bold">{title}</h1>
        {children}
      </div>
    </main>
  )
}
