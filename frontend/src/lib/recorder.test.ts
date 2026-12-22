import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { bubbleRect, containRect, pickMimeType, Recorder, squareCrop, Stopwatch } from './recorder'

describe('pickMimeType', () => {
  test('prefers VP9 and falls back to MP4 for Safari', () => {
    expect(pickMimeType(() => true)).toBe('video/webm;codecs=vp9,opus')
    expect(pickMimeType((type) => type.startsWith('video/mp4'))).toBe('video/mp4')
    expect(pickMimeType(() => false)).toBeUndefined()
  })
})

describe('Stopwatch', () => {
  test('leaves out paused time', () => {
    let now = 1000
    const watch = new Stopwatch(() => now)
    expect(watch.seconds).toBe(0)
    watch.start()
    now += 5000
    watch.pause()
    now += 60_000
    expect(watch.seconds).toBe(5)
    watch.start()
    now += 2000
    expect(watch.seconds).toBe(7)
  })
})

describe('compositor geometry', () => {
  test('the bubble sits inside the chosen corner', () => {
    const left = bubbleRect(1920, 1080, 'bottom-left')
    const right = bubbleRect(1920, 1080, 'bottom-right')
    expect(left.x).toBeGreaterThan(0)
    expect(left.y + left.size).toBeLessThan(1080)
    expect(right.x + right.size).toBe(1920 - left.x)
    expect(right.y).toBe(left.y)
  })

  test('squareCrop takes the center of the camera frame', () => {
    expect(squareCrop(1280, 720)).toEqual({ x: 280, y: 0, size: 720 })
    expect(squareCrop(480, 640)).toEqual({ x: 0, y: 80, size: 480 })
  })

  test('containRect fits a resized window without stretching it', () => {
    expect(containRect(1000, 1000, 1920, 1080)).toEqual({ x: 420, y: 0, width: 1080, height: 1080 })
  })
})

class FakeTrack extends EventTarget {
  readyState = 'live'
  constructor(public kind: string) {
    super()
  }
  stop() {
    this.readyState = 'ended'
  }
}

class FakeStream {
  constructor(public tracks: FakeTrack[] = []) {}
  getTracks = () => this.tracks
  getVideoTracks = () => this.tracks.filter((t) => t.kind === 'video')
  getAudioTracks = () => this.tracks.filter((t) => t.kind === 'audio')
}

class FakeMediaRecorder {
  static isTypeSupported = () => true
  state = 'inactive'
  mimeType: string
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor(
    public stream: FakeStream,
    options: { mimeType: string },
  ) {
    this.mimeType = options.mimeType
  }
  start() {
    this.state = 'recording'
  }
  pause() {
    this.state = 'paused'
  }
  resume() {
    this.state = 'recording'
  }
  stop() {
    this.state = 'inactive'
    this.ondataavailable?.({ data: new Blob(['chunk']) })
    this.onstop?.()
  }
}

describe('Recorder', () => {
  let screen: FakeStream
  let mic: FakeStream

  beforeEach(() => {
    screen = new FakeStream([new FakeTrack('video')])
    mic = new FakeStream([new FakeTrack('audio')])
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder)
    vi.stubGlobal('MediaStream', FakeStream)
    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: vi.fn(async () => screen) } })
  })
  afterEach(() => vi.unstubAllGlobals())

  const open = () =>
    Recorder.open({
      mode: 'screen',
      mic: mic as unknown as MediaStream,
      camera: null,
      systemAudio: false,
      corner: 'bottom-left',
    })

  test('records the screen and microphone into one blob', async () => {
    const recorder = await open()
    recorder.start()
    const blob = await recorder.stop()
    expect(blob.type).toBe('video/webm')
    expect(blob.size).toBeGreaterThan(0)
  })

  test('dispose releases the screen but leaves the page its microphone', async () => {
    const recorder = await open()
    recorder.start()
    recorder.dispose()
    expect(screen.tracks[0]!.readyState).toBe('ended')
    expect(mic.tracks[0]!.readyState).toBe('live')
  })

  test('reports when sharing is stopped from the browser bar', async () => {
    const recorder = await open()
    const onEnded = vi.fn()
    recorder.onSourceEnded = onEnded
    recorder.start()
    screen.tracks[0]!.dispatchEvent(new Event('ended'))
    expect(onEnded).toHaveBeenCalledOnce()
  })

  test('restart throws away what was recorded so far', async () => {
    const recorder = await open()
    recorder.start()
    recorder.discard()
    expect(recorder.seconds).toBe(0)
    recorder.start()
    const blob = await recorder.stop()
    expect(await blob.text()).toBe('chunk')
  })
})
