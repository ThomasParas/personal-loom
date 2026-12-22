import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { expect, test, vi } from 'vitest'
import { api, type Video } from '../api/client'
import { LibraryPage } from './LibraryPage'

const video: Video = {
  id: 'id1',
  slug: 'slug1',
  title: 'Launch demo',
  status: 'ready',
  error: null,
  transcript_status: 'ready',
  transcript_error: null,
  created_at: '2026-01-02T03:04:05Z',
  duration_sec: 65,
  width: 1280,
  height: 720,
  size_bytes: 1000,
  view_count: 1,
  thumbnail_url: '/t.jpg',
}

function open(videos: Video[]) {
  vi.spyOn(api, 'listVideos').mockResolvedValue(videos)
  render(
    <MemoryRouter>
      <LibraryPage />
    </MemoryRouter>,
  )
}

test('shows each video with its length and views', async () => {
  open([video])
  const card = await screen.findByRole('article', { name: 'Launch demo' })
  expect(within(card).getByText('01:05')).toBeTruthy()
  expect(within(card).getByText(/1 view$/)).toBeTruthy()
})

test('search results link to the moment the words were spoken', async () => {
  open([video])
  vi.spyOn(api, 'search').mockResolvedValue([
    {
      video,
      title_parts: [{ text: 'Launch demo', hit: false }],
      matches: [
        { start_sec: 42.7, parts: [{ text: 'the ', hit: false }, { text: 'invoice', hit: true }] },
      ],
    },
  ])
  await userEvent.type(await screen.findByRole('searchbox'), 'invoice')
  const link = await screen.findByRole('link', { name: /00:42.*invoice/ })
  expect(link.getAttribute('href')).toBe('/v/slug1?t=42')
  expect(within(link).getByText('invoice').tagName).toBe('MARK')
})

test('search without results says so', async () => {
  open([video])
  vi.spyOn(api, 'search').mockResolvedValue([])
  await userEvent.type(await screen.findByRole('searchbox'), 'zebra')
  expect(await screen.findByText(/no recording mentions/i)).toBeTruthy()
})

test('delete asks first, then removes the card', async () => {
  open([video])
  const remove = vi.spyOn(api, 'deleteVideo').mockResolvedValue()
  const card = await screen.findByRole('article', { name: 'Launch demo' })
  await userEvent.click(within(card).getByRole('button', { name: 'Delete' }))
  expect(remove).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Delete video' }))
  await waitFor(() => expect(screen.queryByRole('article')).toBeNull())
  expect(remove).toHaveBeenCalledWith('id1')
})

test('a failed video shows why and can be retried', async () => {
  open([{ ...video, status: 'failed', error: 'ffmpeg failed', thumbnail_url: null }])
  const retry = vi.spyOn(api, 'retry').mockResolvedValue({ ...video, status: 'processing' })
  expect(await screen.findByText('ffmpeg failed')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(retry).toHaveBeenCalledWith('id1')
  expect(await screen.findByText('Processing')).toBeTruthy()
})

test('an empty library points to recording', async () => {
  open([])
  expect(await screen.findByRole('link', { name: /record your first video/i })).toBeTruthy()
})
