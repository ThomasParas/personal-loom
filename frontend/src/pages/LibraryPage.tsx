import { Link2, LogOut, Pencil, RefreshCw, Search, Trash2, X } from 'lucide-react'
import { type FormEvent, useCallback, useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { api, ApiError, type SearchResult, type Video } from '../api/client'
import {
  Button,
  buttonClass,
  CopyButton,
  ErrorNote,
  IconButton,
  Marked,
  Modal,
  Wordmark,
} from '../components/ui'
import { lostRecordings } from '../lib/drafts'
import { formatBytes, formatDate, formatTime, shareUrl } from '../lib/format'

const POLL_MS = 2500
const SEARCH_DELAY_MS = 200

const isBusy = (video: Video) =>
  video.status === 'processing' || (video.status === 'ready' && video.transcript_status === 'pending')

type Dialog = { kind: 'rename' | 'relink' | 'delete'; video: Video }

export function LibraryPage() {
  const navigate = useNavigate()
  const [videos, setVideos] = useState<Video[] | null>(null)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SearchResult[] | null>(null)
  const [dialog, setDialog] = useState<Dialog | null>(null)
  const [lost, setLost] = useState(0)

  useEffect(() => {
    void lostRecordings().then((recordings) => setLost(recordings.length))
  }, [])

  const fail = useCallback(
    (e: unknown) => {
      if (e instanceof ApiError && e.status === 401) void navigate('/login')
      else setError((e as Error).message)
    },
    [navigate],
  )

  const load = useCallback(
    () =>
      api.listVideos().then((list) => {
        setVideos(list)
        setError('')
      }, fail),
    [fail],
  )

  useEffect(() => {
    void load()
  }, [load])

  const busy = videos?.some(isBusy) ?? false
  useEffect(() => {
    if (!busy) return
    const timer = setInterval(() => void load(), POLL_MS)
    return () => clearInterval(timer)
  }, [busy, load])

  useEffect(() => {
    if (!query.trim()) {
      setResults(null)
      return
    }
    // Aborting the previous request keeps slow, older answers from replacing newer ones.
    const controller = new AbortController()
    const timer = setTimeout(() => {
      api.search(query, controller.signal).then(setResults, (e: unknown) => {
        if (!controller.signal.aborted) fail(e)
      })
    }, SEARCH_DELAY_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [query, fail])

  const replace = (video: Video) =>
    setVideos((list) => list?.map((v) => (v.id === video.id ? video : v)) ?? null)

  return (
    <div className="mx-auto max-w-6xl px-5 pb-20 sm:px-8">
      <header className="flex items-center justify-between py-5">
        <Wordmark />
        <div className="flex items-center gap-2">
          {/* A full page load, so that leaving /record always triggers the unsaved warning. */}
          <Link to="/record" reloadDocument className={buttonClass('record')}>
            <span className="size-2.5 rounded-full bg-white" aria-hidden />
            Record
          </Link>
          <IconButton label="Sign out" onClick={() => api.logout().then(() => navigate('/login'), fail)}>
            <LogOut size={18} />
          </IconButton>
        </div>
      </header>

      <div className="relative mt-4 mb-10">
        <Search size={22} className="absolute top-1/2 left-4 -translate-y-1/2 text-muted" aria-hidden />
        <input
          type="search"
          aria-label="Search titles and everything said in your recordings"
          placeholder="Search titles and spoken words"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="h-16 w-full rounded-md border border-line bg-paper pr-14 pl-13 text-base placeholder:text-muted sm:text-xl [&::-webkit-search-cancel-button]:hidden"
        />
        {query && (
          <div className="absolute top-1/2 right-3 -translate-y-1/2">
            <IconButton label="Clear search" onClick={() => setQuery('')}>
              <X size={18} />
            </IconButton>
          </div>
        )}
      </div>

      {error && (
        <div className="mb-6">
          <ErrorNote>{error}</ErrorNote>
        </div>
      )}

      {lost > 0 && (
        <p className="mb-8 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-line border-l-4 border-l-thread bg-paper px-5 py-3">
          <span className="mr-auto">
            {lost === 1 ? 'A recording was' : `${lost} recordings were`} never uploaded.
          </span>
          <Link to="/record" reloadDocument className={buttonClass()}>
            Recover {lost === 1 ? 'it' : 'them'}
          </Link>
        </p>
      )}

      <main>
        {results ? (
          <Results results={results} query={query} />
        ) : videos?.length === 0 ? (
          <div className="twill rounded-md px-6 py-20 text-center text-paper">
            <h1 className="mb-6 text-2xl font-bold">Your library is empty</h1>
            <Link to="/record" reloadDocument className={buttonClass('record')}>
              Record your first video
            </Link>
          </div>
        ) : (
          <div className="grid gap-x-6 gap-y-9 sm:grid-cols-2 lg:grid-cols-3">
            {videos?.map((video) => (
              <Card
                key={video.id}
                video={video}
                onAction={(kind) => setDialog({ kind, video })}
                onRetry={() => api.retry(video.id).then(replace, fail)}
              />
            ))}
          </div>
        )}
      </main>

      {dialog && (
        <CardDialog
          {...dialog}
          onClose={() => setDialog(null)}
          onChanged={(video) => {
            if (video) replace(video)
            else setVideos((list) => list?.filter((v) => v.id !== dialog.video.id) ?? null)
            setDialog(null)
          }}
        />
      )}
    </div>
  )
}

function Results({ results, query }: { results: SearchResult[]; query: string }) {
  if (!results.length) {
    return <p className="text-lg text-muted">No recording mentions “{query.trim()}”.</p>
  }
  return (
    <ul className="space-y-8">
      {results.map(({ video, title_parts, matches }) => (
        <li key={video.id} className="grid gap-4 sm:grid-cols-[12rem_1fr] sm:gap-6">
          <Link to={`/v/${video.slug}`} tabIndex={-1} aria-hidden>
            <Thumbnail video={video} />
          </Link>
          <div className="min-w-0">
            <h2 className="mb-2 text-lg leading-snug font-bold">
              <Link to={`/v/${video.slug}`} className="hover:text-warp">
                <Marked parts={title_parts} />
              </Link>
            </h2>
            {matches.map((match) => (
              <Link
                key={match.start_sec}
                to={`/v/${video.slug}?t=${Math.floor(match.start_sec)}`}
                className="-mx-2 flex items-baseline gap-4 rounded px-2 py-1.5 hover:bg-paper"
              >
                <span className="font-mono text-xs text-warp">{formatTime(match.start_sec)}</span>
                <span>
                  <Marked parts={match.parts} />
                </span>
              </Link>
            ))}
          </div>
        </li>
      ))}
    </ul>
  )
}

function Thumbnail({ video }: { video: Video }) {
  return (
    <div
      className={`twill relative aspect-video overflow-hidden rounded-md ${video.status === 'processing' ? 'twill-moving' : ''}`}
    >
      {video.thumbnail_url && (
        <img src={video.thumbnail_url} alt="" loading="lazy" className="size-full object-contain" />
      )}
      {video.duration_sec !== null && (
        <span className="absolute right-2 bottom-2 rounded-sm bg-indigo/90 px-1.5 py-0.5 font-mono text-xs text-paper">
          {formatTime(video.duration_sec)}
        </span>
      )}
      <StatusPill video={video} />
    </div>
  )
}

function StatusPill({ video }: { video: Video }) {
  const label = {
    uploading: 'Upload not finished',
    processing: 'Processing',
    failed: 'Failed',
    ready: { pending: 'Transcribing', failed: 'No transcript', ready: '', skipped: '' }[
      video.transcript_status
    ],
  }[video.status]
  if (!label) return null
  return (
    <span className="absolute top-2 left-2 rounded-sm bg-paper px-2 py-0.5 text-sm font-semibold">
      {label}
    </span>
  )
}

function Card({
  video,
  onAction,
  onRetry,
}: {
  video: Video
  onAction: (kind: Dialog['kind']) => void
  onRetry: () => void
}) {
  const problem = video.status === 'failed' ? video.error : video.transcript_error
  const canRetry =
    video.status === 'failed' || (video.status === 'ready' && video.transcript_status === 'failed')
  return (
    <article aria-label={video.title} className="flex flex-col">
      <Link to={`/v/${video.slug}`} tabIndex={-1} aria-hidden>
        <Thumbnail video={video} />
      </Link>
      <h2 className="mt-3 text-lg leading-snug font-bold break-words">
        <Link to={`/v/${video.slug}`} className="hover:text-warp">
          {video.title}
        </Link>
      </h2>
      <p className="mt-0.5 flex flex-wrap gap-x-3 text-sm text-muted">
        <span>{formatDate(video.created_at)}</span>
        <span>{video.view_count === 1 ? '1 view' : `${video.view_count} views`}</span>
        {video.size_bytes !== null && <span>{formatBytes(video.size_bytes)}</span>}
      </p>
      {canRetry && (
        <div className="mt-2 space-y-2">
          <ErrorNote>{problem}</ErrorNote>
          <Button onClick={onRetry}>
            <RefreshCw size={16} aria-hidden /> Try again
          </Button>
        </div>
      )}
      <div className="mt-2 flex items-center">
        <CopyButton text={() => shareUrl(video.slug)} className="mr-auto">
          Copy link
        </CopyButton>
        <IconButton label="Rename" onClick={() => onAction('rename')}>
          <Pencil size={17} />
        </IconButton>
        <IconButton label="Replace link" onClick={() => onAction('relink')}>
          <Link2 size={18} />
        </IconButton>
        <IconButton label="Delete" onClick={() => onAction('delete')}>
          <Trash2 size={17} />
        </IconButton>
      </div>
    </article>
  )
}

const dialogText = {
  rename: { title: 'Rename video', confirm: 'Save name' },
  relink: { title: 'Replace the share link?', confirm: 'Replace link' },
  delete: { title: 'Delete this video?', confirm: 'Delete video' },
}

function CardDialog({
  kind,
  video,
  onClose,
  onChanged,
}: Dialog & { onClose: () => void; onChanged: (video: Video | null) => void }) {
  const [title, setTitle] = useState(video.title)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    try {
      if (kind === 'rename') onChanged(await api.rename(video.id, title))
      else if (kind === 'relink') onChanged(await api.regenerateSlug(video.id))
      else {
        await api.deleteVideo(video.id)
        onChanged(null)
      }
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }

  return (
    <Modal title={dialogText[kind].title} onClose={onClose}>
      <form onSubmit={submit} className="space-y-5">
        {kind === 'rename' && (
          <input
            aria-label="Title"
            autoFocus
            required
            maxLength={200}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            className="h-11 w-full rounded border border-line bg-white px-3"
          />
        )}
        {kind === 'relink' && (
          <p>
            “{video.title}” gets a new link. The current one stops working for everyone who has it.
          </p>
        )}
        {kind === 'delete' && (
          <p>“{video.title}”, its transcript and its files are removed. This cannot be undone.</p>
        )}
        {error && <ErrorNote>{error}</ErrorNote>}
        <div className="flex justify-end gap-2">
          <Button look="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" look={kind === 'delete' ? 'record' : 'primary'} disabled={busy}>
            {dialogText[kind].confirm}
          </Button>
        </div>
      </form>
    </Modal>
  )
}
