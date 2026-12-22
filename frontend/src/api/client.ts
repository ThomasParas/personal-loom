export type VideoStatus = 'uploading' | 'processing' | 'ready' | 'failed'
export type TranscriptStatus = 'pending' | 'ready' | 'skipped' | 'failed'

export interface Video {
  id: string
  slug: string
  title: string
  status: VideoStatus
  error: string | null
  transcript_status: TranscriptStatus
  transcript_error: string | null
  created_at: string
  duration_sec: number | null
  width: number | null
  height: number | null
  size_bytes: number | null
  view_count: number
  thumbnail_url: string | null
}

export interface UploadTarget {
  method: 'PUT' | 'POST'
  url: string
  headers: Record<string, string>
}

export interface Part {
  text: string
  hit: boolean
}

export interface SearchResult {
  video: Video
  title_parts: Part[]
  matches: { start_sec: number; parts: Part[] }[]
}

export interface Segment {
  start_sec: number
  end_sec: number
  text: string
}

export interface SharedVideo {
  title: string
  status: VideoStatus
  transcript_status: TranscriptStatus
  created_at: string
  duration_sec: number | null
  width: number | null
  height: number | null
  view_count: number
  video_url: string | null
  download_url: string | null
  thumbnail_url: string | null
  segments: Segment[]
}

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message)
  }
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal) {
  let response: Response
  try {
    response = await fetch(`/api${path}`, {
      method,
      signal,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new ApiError('Cannot reach the server', 0)
  }
  const data: unknown = await response.json().catch(() => undefined)
  if (!response.ok) throw new ApiError(errorMessage(data, response.status), response.status)
  return data as T
}

function errorMessage(data: unknown, status: number): string {
  const detail = (data as { detail?: unknown } | undefined)?.detail
  if (typeof detail === 'string') return detail
  // Validation errors arrive as a list with one entry per field.
  const first = Array.isArray(detail) ? (detail[0] as { msg?: string } | undefined)?.msg : undefined
  return first ?? `The server returned an error (${status})`
}

export const api = {
  authStatus: () => request<{ authenticated: boolean }>('GET', '/auth/status'),
  login: (password: string) => request<unknown>('POST', '/auth/login', { password }),
  logout: () => request<unknown>('POST', '/auth/logout'),

  listVideos: () => request<Video[]>('GET', '/videos'),
  search: (query: string, signal?: AbortSignal) =>
    request<SearchResult[]>('GET', `/videos/search?q=${encodeURIComponent(query)}`, undefined, signal),
  createVideo: (title: string, contentType: string) =>
    request<{ video: Video; upload: UploadTarget }>('POST', '/videos', {
      title,
      content_type: contentType,
    }),
  finalize: (id: string, trim: { trim_start_sec: number | null; trim_end_sec: number | null }) =>
    request<Video>('POST', `/videos/${id}/finalize`, trim),
  retry: (id: string) => request<Video>('POST', `/videos/${id}/retry`),
  rename: (id: string, title: string) => request<Video>('PATCH', `/videos/${id}`, { title }),
  regenerateSlug: (id: string) => request<Video>('POST', `/videos/${id}/regenerate-slug`),
  deleteVideo: (id: string) => request<void>('DELETE', `/videos/${id}`),

  shared: (slug: string) => request<SharedVideo>('GET', `/share/${encodeURIComponent(slug)}`),
  countView: (slug: string) =>
    request<{ view_count: number }>('POST', `/share/${encodeURIComponent(slug)}/view`),
}

interface UploadOptions {
  onProgress?: (fraction: number) => void
  signal?: AbortSignal
  retryDelays?: number[]
}

/** Send a recording to its storage target. Network drops and server errors are retried. */
export async function uploadRecording(target: UploadTarget, blob: Blob, options: UploadOptions) {
  const delays = options.retryDelays ?? [1000, 4000]
  for (let attempt = 0; ; attempt++) {
    try {
      return await sendOnce(target, blob, options)
    } catch (error) {
      const temporary = error instanceof ApiError && (error.status === 0 || error.status >= 500)
      const delay = delays[attempt]
      if (!temporary || delay === undefined) throw error
      await new Promise((resolve) => setTimeout(resolve, delay))
      options.signal?.throwIfAborted()
    }
  }
}

function sendOnce(target: UploadTarget, blob: Blob, { onProgress, signal }: UploadOptions) {
  // XMLHttpRequest because fetch still cannot report upload progress.
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open(target.method, target.url)
    for (const [name, value] of Object.entries(target.headers)) xhr.setRequestHeader(name, value)
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded / event.total)
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(1)
        resolve()
      } else {
        reject(new ApiError(`Storage refused the upload (${xhr.status})`, xhr.status))
      }
    }
    xhr.onerror = () => reject(new ApiError('The connection dropped during the upload', 0))
    xhr.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'))
    signal?.addEventListener('abort', () => xhr.abort(), { once: true })

    if (target.method === 'POST') {
      const form = new FormData()
      form.append('file', blob, 'recording')
      xhr.send(form)
    } else {
      xhr.send(blob)
    }
  })
}
