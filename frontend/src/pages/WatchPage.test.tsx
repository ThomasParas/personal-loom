import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, expect, test, vi } from 'vitest'
import { api, ApiError, type SharedVideo } from '../api/client'
import { WatchPage } from './WatchPage'

const ready: SharedVideo = {
  title: 'Launch demo',
  status: 'ready',
  transcript_status: 'ready',
  created_at: '2026-01-02T03:04:05Z',
  duration_sec: 90,
  width: 1280,
  height: 720,
  view_count: 3,
  video_url: '/api/media/v.mp4',
  download_url: '/api/media/v.mp4?download=1',
  thumbnail_url: '/api/media/t.jpg',
  segments: [
    { start_sec: 0, end_sec: 5, text: 'Hello and welcome' },
    { start_sec: 5, end_sec: 12, text: 'Here is the invoice page' },
    { start_sec: 40, end_sec: 50, text: 'Thanks for watching' },
  ],
}

beforeEach(() => {
  vi.spyOn(api, 'countView').mockResolvedValue({ view_count: 4 })
})

async function open(path = '/v/abc', shared: SharedVideo = ready) {
  vi.spyOn(api, 'shared').mockResolvedValue(shared)
  const view = render(
    <StrictMode>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/v/:slug" element={<WatchPage />} />
        </Routes>
      </MemoryRouter>
    </StrictMode>,
  )
  await screen.findByRole('heading', { name: shared.title })
  return view.container.querySelector('video')
}

test('counts one view per page load', async () => {
  await open()
  expect(api.countView).toHaveBeenCalledOnce()
  expect(await screen.findByText(/4 views/)).toBeTruthy()
})

test('?t= starts playback at that second', async () => {
  const video = await open('/v/abc?t=42')
  fireEvent.loadedMetadata(video!)
  expect(video!.currentTime).toBe(42)
})

test('clicking a transcript line jumps to it and marks it active', async () => {
  const video = await open()
  await userEvent.click(screen.getByRole('button', { name: /invoice page/ }))
  expect(video!.currentTime).toBe(5)
  fireEvent.timeUpdate(video!)
  expect(screen.getByRole('button', { name: /invoice page/ }).getAttribute('aria-current')).toBe('true')
})

test('J and L skip ten seconds', async () => {
  const video = await open()
  video!.currentTime = 30
  fireEvent.keyDown(document.body, { key: 'l' })
  expect(video!.currentTime).toBe(40)
  fireEvent.keyDown(document.body, { key: 'j' })
  expect(video!.currentTime).toBe(30)
})

test('Space toggles playback and M toggles mute', async () => {
  const video = await open()
  const play = vi.spyOn(video!, 'play').mockResolvedValue()
  fireEvent.keyDown(document.body, { key: ' ' })
  expect(play).toHaveBeenCalledOnce()
  fireEvent.keyDown(document.body, { key: 'm' })
  expect(video!.muted).toBe(true)
})

test('Space is left to the player when it has focus, so it does not toggle twice', async () => {
  const video = await open()
  const play = vi.spyOn(video!, 'play').mockResolvedValue()
  fireEvent.keyDown(video!, { key: ' ' })
  expect(play).not.toHaveBeenCalled()
})

test('shortcuts stay out of the way while typing and with modifier keys', async () => {
  const video = await open()
  video!.currentTime = 30
  await userEvent.type(screen.getByRole('searchbox'), 'l')
  fireEvent.keyDown(document.body, { key: 'l', metaKey: true })
  expect(video!.currentTime).toBe(30)
})

test('playback speed can be changed', async () => {
  const video = await open()
  await userEvent.click(screen.getByRole('button', { name: '1.5x' }))
  expect(video!.playbackRate).toBe(1.5)
})

test('transcript search keeps matching lines and highlights them', async () => {
  await open()
  await userEvent.type(screen.getByRole('searchbox'), 'invoice')
  expect(screen.getByText('invoice').tagName).toBe('MARK')
  expect(screen.queryByText('Thanks for watching')).toBeNull()
})

test('a video still being processed says so and has no player', async () => {
  const video = await open('/v/abc', { ...ready, status: 'processing', video_url: null, segments: [] })
  expect(video).toBeNull()
  expect(screen.getByText(/being prepared/i)).toBeTruthy()
})

test('polling for the transcript does not swap the video source mid-playback', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  const video = await open('/v/abc', { ...ready, transcript_status: 'pending', segments: [] })
  vi.mocked(api.shared).mockResolvedValue({ ...ready, video_url: '/api/media/v.mp4?exp=later' })
  await vi.advanceTimersByTimeAsync(5000)
  await screen.findByText('Hello and welcome')
  expect(video!.getAttribute('src')).toBe('/api/media/v.mp4')
  vi.useRealTimers()
})

test('a dead link explains itself', async () => {
  vi.spyOn(api, 'shared').mockRejectedValue(new ApiError('This link does not work.', 404))
  render(
    <MemoryRouter initialEntries={['/v/nope']}>
      <Routes>
        <Route path="/v/:slug" element={<WatchPage />} />
      </Routes>
    </MemoryRouter>,
  )
  await waitFor(() => expect(screen.getByText('This link does not work.')).toBeTruthy())
  expect(api.countView).not.toHaveBeenCalled()
})
