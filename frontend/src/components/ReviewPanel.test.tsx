import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, test, vi } from 'vitest'
import { api, ApiError, uploadRecording, type Video } from '../api/client'
import { ReviewPanel } from './ReviewPanel'

vi.mock('../api/client', async (original) => ({
  ...(await original<typeof import('../api/client')>()),
  uploadRecording: vi.fn(),
}))

const upload = { method: 'PUT', url: '/u', headers: {} } as const

beforeEach(() => {
  URL.createObjectURL = () => 'blob:preview'
  let made = 0
  vi.spyOn(api, 'createVideo').mockImplementation(async () => {
    made += 1
    return { video: { id: `v${made}`, slug: `slug${made}` } as Video, upload }
  })
  vi.spyOn(api, 'finalize').mockImplementation(async (id) => ({ id, slug: id.replace('v', 'slug') }) as Video)
  render(<ReviewPanel blob={new Blob(['x'])} duration={5} onDiscard={() => {}} onSaved={() => {}} />)
})

const press = () => userEvent.click(screen.getByRole('button', { name: /upload & copy/i }))

test.each([
  [404, 'the server removed the unfinished upload'],
  [403, 'the storage link expired'],
])('after a %i (%s), trying again starts a fresh upload', async (status) => {
  vi.mocked(uploadRecording).mockRejectedValueOnce(new ApiError('Gone', status)).mockResolvedValueOnce()
  await press()
  await screen.findByRole('alert')
  await press()
  await screen.findByRole('heading', { name: /uploaded/i })
  expect(api.finalize).toHaveBeenCalledExactlyOnceWith('v2', expect.anything())
})

test('after a dropped connection, trying again keeps the share link', async () => {
  vi.mocked(uploadRecording).mockRejectedValueOnce(new ApiError('Dropped', 0)).mockResolvedValueOnce()
  await press()
  await screen.findByRole('alert')
  await press()
  await screen.findByRole('heading', { name: /uploaded/i })
  expect(api.createVideo).toHaveBeenCalledOnce()
  expect(api.finalize).toHaveBeenCalledExactlyOnceWith('v1', expect.anything())
})
