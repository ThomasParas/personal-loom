import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api, ApiError, uploadRecording } from './client'

type Outcome = { status: number } | 'network-error'

let outcomes: Outcome[]
let sent: { method: string; url: string; headers: Record<string, string>; body: unknown }[]

class FakeXhr {
  upload: { onprogress: ((event: object) => void) | null } = { onprogress: null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  status = 0
  responseText = ''
  private request = { method: '', url: '', headers: {} as Record<string, string> }
  open(method: string, url: string) {
    this.request = { method, url, headers: {} }
  }
  setRequestHeader(name: string, value: string) {
    this.request.headers[name] = value
  }
  abort() {
    this.onabort?.()
  }
  send(body: unknown) {
    sent.push({ ...this.request, body })
    const outcome = outcomes.shift()
    if (outcome === undefined) return // never settles
    queueMicrotask(() => {
      this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 })
      if (outcome === 'network-error') return this.onerror?.()
      this.status = outcome.status
      this.onload?.()
    })
  }
}

beforeEach(() => {
  outcomes = []
  sent = []
  vi.stubGlobal('XMLHttpRequest', FakeXhr)
})
afterEach(() => vi.unstubAllGlobals())

const blob = new Blob(['x'], { type: 'video/webm' })
const put = { method: 'PUT' as const, url: 'https://r2.test/k', headers: { 'Content-Type': 'video/webm' } }
const noDelay = [0, 0]

test('PUT targets receive the raw blob with the signed headers', async () => {
  outcomes = [{ status: 200 }]
  const progress = vi.fn()
  await uploadRecording(put, blob, { onProgress: progress })
  expect(sent[0]).toEqual({ ...put, body: blob })
  expect(progress).toHaveBeenLastCalledWith(1)
})

test('POST targets receive multipart form data', async () => {
  outcomes = [{ status: 204 }]
  await uploadRecording({ method: 'POST', url: '/up', headers: {} }, blob, {})
  expect((sent[0]!.body as FormData).get('file')).toBeInstanceOf(Blob)
})

test('network failures and server errors are retried', async () => {
  outcomes = ['network-error', { status: 503 }, { status: 200 }]
  await uploadRecording(put, blob, { retryDelays: noDelay })
  expect(sent).toHaveLength(3)
})

test('gives up once the retries are used', async () => {
  outcomes = ['network-error', 'network-error', 'network-error']
  await expect(uploadRecording(put, blob, { retryDelays: noDelay })).rejects.toThrow(/connection/i)
})

test('a refused upload is not retried', async () => {
  outcomes = [{ status: 403 }]
  await expect(uploadRecording(put, blob, { retryDelays: noDelay })).rejects.toThrow(/403/)
  expect(sent).toHaveLength(1)
})

test('an upload can be cancelled', async () => {
  const controller = new AbortController()
  const upload = uploadRecording(put, blob, { signal: controller.signal })
  controller.abort()
  await expect(upload).rejects.toMatchObject({ name: 'AbortError' })
})

test('API errors carry the server message and status', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ detail: 'Wrong password' }), { status: 401 })),
  )
  const error = await api.login('x').catch((e: unknown) => e)
  expect(error).toBeInstanceOf(ApiError)
  expect(error).toMatchObject({ status: 401, message: 'Wrong password' })
})
