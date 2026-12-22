import 'fake-indexeddb/auto'
// jsdom's Blob cannot be stored in the fake database; Node's own can.
// @ts-expect-error The project does not include Node's types.
import { Blob as NodeBlob } from 'node:buffer'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { IDBFactory } from 'fake-indexeddb'
import { MemoryRouter } from 'react-router'
import { beforeEach, expect, test, vi } from 'vitest'
import type { Video } from '../api/client'

vi.mock('../api/client', async (original) => ({
  ...(await original<typeof import('../api/client')>()),
  uploadRecording: vi.fn(async () => {}),
}))

vi.mock('../components/LevelMeter', () => ({ LevelMeter: () => null }))

const track = () => Object.assign(new EventTarget(), { kind: 'video', stop: () => {} })
const stream = () => {
  const tracks = [track()]
  return { getTracks: () => tracks, getVideoTracks: () => tracks, getAudioTracks: () => [] }
}

class FakeMediaRecorder {
  static current: FakeMediaRecorder
  static isTypeSupported = () => true
  state = 'inactive'
  mimeType = 'video/webm;codecs=vp9,opus'
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  constructor() {
    FakeMediaRecorder.current = this
  }
  start() {
    this.state = 'recording'
  }
  emit(text: string) {
    this.ondataavailable?.({ data: new Blob([text], { type: this.mimeType }) })
  }
  stop() {
    this.state = 'inactive'
    this.emit('end')
    this.onstop?.()
  }
}

/** Web Locks as another tab sees them. `crash` is what the browser does when a tab dies. */
class FakeLocks {
  held = new Set<string>()
  async request(name: string, options: LockOptions, work: (lock: unknown) => Promise<unknown>) {
    if (options.ifAvailable && this.held.has(name)) return work(null)
    this.held.add(name)
    await work({ name })
    this.held.delete(name)
  }
  query = async () => ({ held: [...this.held].map((name) => ({ name })) })
  crash = () => this.held.clear()
}

let locks: FakeLocks
let RecordPage: typeof import('./RecordPage').RecordPage
let LibraryPage: typeof import('./LibraryPage').LibraryPage

beforeEach(async () => {
  locks = new FakeLocks()
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('Blob', NodeBlob)
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder)
  vi.stubGlobal('MediaStream', class {})
  Object.defineProperty(navigator, 'locks', { value: locks, configurable: true })
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      getUserMedia: async () => stream(),
      getDisplayMedia: async () => stream(),
      enumerateDevices: async () => [],
    }),
  })
  URL.createObjectURL = () => 'blob:preview'
  URL.revokeObjectURL = () => {}
  vi.resetModules() // the pages look at the browser's abilities when they load
  ;({ RecordPage } = await import('./RecordPage'))
  ;({ LibraryPage } = await import('./LibraryPage'))
})

const openRecordPage = () => render(<RecordPage />)
const offer = () => screen.queryByRole('button', { name: /recover/i })
const settle = () => new Promise((resolve) => setTimeout(resolve, 60))

async function record(...chunks: string[]) {
  await userEvent.selectOptions(screen.getByLabelText('Microphone'), 'off')
  const real = setTimeout
  vi.stubGlobal('setTimeout', (work: () => void, ms: number) => real(work, ms === 1000 ? 0 : ms))
  fireEvent.click(screen.getByRole('button', { name: 'Start recording' }))
  while (!screen.queryByRole('button', { name: 'Stop' })) {
    await act(() => new Promise((resolve) => real(resolve, 5))) // counts down 3, 2, 1
  }
  vi.stubGlobal('setTimeout', real)
  for (const chunk of chunks) FakeMediaRecorder.current.emit(chunk)
  await settle()
}

/** The tab is gone: nothing gets to clean up, and the browser drops its locks. */
function crashTab() {
  FakeMediaRecorder.current.ondataavailable = null
  cleanup()
  locks.crash()
}

test('a recording cut short by a crash can be recovered and uploaded, then is forgotten', async () => {
  openRecordPage()
  await record('one,', 'two,', 'three')
  crashTab()

  openRecordPage()
  await userEvent.click(await screen.findByRole('button', { name: /recover/i }))
  await screen.findByRole('textbox', { name: 'Title' })

  const video = { id: 'v1', slug: 's1' } as Video
  const upload = { method: 'POST', url: '/u', headers: {} } as const
  const client = await import('../api/client')
  vi.spyOn(client.api, 'createVideo').mockResolvedValue({ video, upload })
  vi.spyOn(client.api, 'finalize').mockResolvedValue(video)
  await userEvent.click(screen.getByRole('button', { name: /upload & copy/i }))
  await screen.findByRole('heading', { name: /uploaded/i })

  const sent = vi.mocked(client.uploadRecording).mock.calls.at(-1)![1]
  expect(await sent.text()).toBe('one,two,three')
  expect(sent.type).toBe('video/webm')

  await settle()
  crashTab()
  openRecordPage()
  await settle()
  expect(offer()).toBeNull()
}, 15_000)

test('the library points to a recording that was cut short', async () => {
  openRecordPage()
  await record('one')
  crashTab()

  const client = await import('../api/client')
  vi.spyOn(client.api, 'listVideos').mockResolvedValue([])
  render(
    <MemoryRouter>
      <LibraryPage />
    </MemoryRouter>,
  )
  const link = await screen.findByRole('link', { name: /recover/i })
  expect(link.getAttribute('href')).toBe('/record')
}, 15_000)

test('a recording still being made in another tab is not offered', async () => {
  openRecordPage()
  await record('one')
  cleanup() // the other tab lives on, so its lock stays
  openRecordPage()
  await settle()
  expect(offer()).toBeNull()

  locks.crash()
  cleanup()
  openRecordPage()
  await waitFor(() => expect(offer()).not.toBeNull())
}, 15_000)

test.each(['Cancel', 'Restart', 'Discard'])('%s forgets the recording', async (action) => {
  openRecordPage()
  await record('one', 'two')
  if (action === 'Discard') {
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Discard' }))
    await userEvent.click(screen.getByRole('button', { name: 'Discard recording' }))
  } else {
    await userEvent.click(screen.getByRole('button', { name: action }))
  }
  await settle()
  crashTab()
  openRecordPage()
  await settle()
  expect(offer()).toBeNull()
}, 15_000)

test('recording goes on when the browser refuses to save a backup', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubGlobal('indexedDB', { open: () => { throw new Error('storage is disabled') } })
  openRecordPage()
  await record('one,', 'two,')
  await userEvent.click(screen.getByRole('button', { name: 'Stop' }))
  await screen.findByRole('textbox', { name: 'Title' })
}, 15_000)
