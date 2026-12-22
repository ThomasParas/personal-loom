import { startTicker } from './ticker'

export type CaptureMode = 'screen' | 'screen-camera' | 'camera'
export type BubbleCorner = 'bottom-left' | 'bottom-right'

export interface CaptureOptions {
  mode: CaptureMode
  /** Owned by the caller, which also uses it for the level meter. Never stopped here. */
  mic: MediaStream | null
  camera: MediaStream | null
  systemAudio: boolean
  corner: BubbleCorner
}

const FPS = 30
const MIME_TYPES = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
  'video/mp4',
]

export function pickMimeType(
  isSupported: (type: string) => boolean = (type) => MediaRecorder.isTypeSupported(type),
): string | undefined {
  return MIME_TYPES.find(isSupported)
}

/** Measures recorded time. Based on the clock, so it stays right in a slowed background tab. */
export class Stopwatch {
  private accumulated = 0
  private startedAt: number | null = null

  constructor(private now: () => number = () => performance.now()) {}

  start() {
    this.startedAt ??= this.now()
  }

  pause() {
    this.accumulated = this.seconds * 1000
    this.startedAt = null
  }

  get seconds(): number {
    const running = this.startedAt === null ? 0 : this.now() - this.startedAt
    return (this.accumulated + running) / 1000
  }
}

export function bubbleRect(width: number, height: number, corner: BubbleCorner) {
  const size = Math.round(Math.min(width, height) * 0.24)
  const margin = Math.round(Math.min(width, height) * 0.03)
  return {
    x: corner === 'bottom-left' ? margin : width - margin - size,
    y: height - margin - size,
    size,
  }
}

export function squareCrop(width: number, height: number) {
  const size = Math.min(width, height)
  return { x: (width - size) / 2, y: (height - size) / 2, size }
}

export function containRect(srcW: number, srcH: number, dstW: number, dstH: number) {
  const scale = Math.min(dstW / srcW, dstH / srcH)
  const width = srcW * scale
  const height = srcH * scale
  return { x: (dstW - width) / 2, y: (dstH - height) / 2, width, height }
}

async function playStream(stream: MediaStream): Promise<HTMLVideoElement> {
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.srcObject = stream
  await video.play()
  return video
}

/** Draws the screen with a round camera bubble onto a canvas and returns it as a video track. */
class Compositor {
  readonly track: MediaStreamTrack
  private stopTicker: () => void

  private constructor(
    private screen: HTMLVideoElement,
    private camera: HTMLVideoElement,
    public corner: BubbleCorner,
  ) {
    const canvas = document.createElement('canvas')
    canvas.width = screen.videoWidth
    canvas.height = screen.videoHeight
    const context = canvas.getContext('2d', { alpha: false })
    if (!context) throw new Error('This browser cannot combine the screen and camera')
    this.draw(context)
    this.track = canvas.captureStream(FPS).getVideoTracks()[0]!
    this.stopTicker = startTicker(1000 / FPS, () => this.draw(context))
  }

  static async create(screen: MediaStream, camera: MediaStream, corner: BubbleCorner) {
    return new Compositor(await playStream(screen), await playStream(camera), corner)
  }

  private draw(context: CanvasRenderingContext2D) {
    const { screen, camera } = this
    const { width, height } = context.canvas
    // The canvas keeps its first size; a window resized later is fitted inside it.
    const fit = containRect(screen.videoWidth || width, screen.videoHeight || height, width, height)
    if (fit.width < width || fit.height < height) context.clearRect(0, 0, width, height)
    context.drawImage(screen, fit.x, fit.y, fit.width, fit.height)

    const bubble = bubbleRect(width, height, this.corner)
    const crop = squareCrop(camera.videoWidth, camera.videoHeight)
    const radius = bubble.size / 2
    context.save()
    context.translate(bubble.x + radius, bubble.y + radius)
    context.beginPath()
    context.arc(0, 0, radius, 0, Math.PI * 2)
    context.save()
    context.clip()
    context.scale(-1, 1) // people expect to see themselves mirrored
    context.drawImage(
      camera,
      ...([crop.x, crop.y, crop.size, crop.size] as const),
      ...([-radius, -radius, bubble.size, bubble.size] as const),
    )
    context.restore()
    context.lineWidth = Math.max(2, bubble.size * 0.02)
    context.strokeStyle = '#fff'
    context.stroke()
    context.restore()
  }

  stop() {
    this.stopTicker()
    this.track.stop()
    this.screen.srcObject = null
    this.camera.srcObject = null
  }
}

function requestScreen(systemAudio: boolean): Promise<MediaStream> {
  // Options newer than TypeScript's DOM types. Browsers ignore the ones they do not know.
  const options: DisplayMediaStreamOptions & Record<string, unknown> = {
    video: { frameRate: { ideal: FPS } },
    audio: systemAudio,
    systemAudio: systemAudio ? 'include' : 'exclude',
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'include',
  }
  // Stay on this page after picking a tab or window, so the countdown is visible.
  const Controller = (globalThis as Record<string, unknown>).CaptureController as
    | (new () => { setFocusBehavior?: (behavior: string) => void })
    | undefined
  if (Controller) {
    const controller = new Controller()
    try {
      controller.setFocusBehavior?.('no-focus-change')
    } catch {
      // Only a convenience.
    }
    options.controller = controller
  }
  return navigator.mediaDevices.getDisplayMedia(options)
}

export class Recorder {
  /** Called when the user ends sharing from the browser's own bar, or a device disconnects. */
  onSourceEnded: (() => void) | null = null
  /** Called about once a second with the next piece of the recording. */
  onChunk: ((chunk: Blob) => void) | null = null

  private recorder: MediaRecorder | null = null
  private chunks: Blob[] = []
  private watch = new Stopwatch()

  private constructor(
    private output: MediaStream,
    private screen: MediaStream | null,
    private compositor: Compositor | null,
    private mixer: AudioContext | null,
    sources: MediaStreamTrack[],
  ) {
    for (const track of sources) {
      track.addEventListener('ended', () => this.onSourceEnded?.())
    }
  }

  /** Must be called from a click: browsers only show the screen picker in response to one. */
  static async open(options: CaptureOptions): Promise<Recorder> {
    const { mode, mic, camera } = options
    if (mode !== 'screen' && !camera) throw new Error('Turn on the camera first')

    let screen: MediaStream | null = null
    let compositor: Compositor | null = null
    let mixer: AudioContext | null = null
    try {
      if (mode !== 'camera') screen = await requestScreen(options.systemAudio)
      if (mode === 'screen-camera') {
        compositor = await Compositor.create(screen!, camera!, options.corner)
      }
      const video = compositor?.track ?? (screen ?? camera)!.getVideoTracks()[0]!

      const audioSources = [mic, screen].filter((s): s is MediaStream => !!s?.getAudioTracks().length)
      let audio = audioSources[0]?.getAudioTracks()[0]
      if (audioSources.length > 1) {
        // MediaRecorder keeps only one audio track, so mix the microphone and system sound.
        mixer = new AudioContext()
        const mix = mixer.createMediaStreamDestination()
        for (const source of audioSources) mixer.createMediaStreamSource(source).connect(mix)
        await mixer.resume()
        audio = mix.stream.getAudioTracks()[0]
      }

      const output = new MediaStream(audio ? [video, audio] : [video])
      const sources = [screen, mode === 'camera' ? camera : null].flatMap(
        (s) => s?.getVideoTracks() ?? [],
      )
      return new Recorder(output, screen, compositor, mixer, sources)
    } catch (error) {
      compositor?.stop()
      void mixer?.close()
      screen?.getTracks().forEach((track) => track.stop())
      throw error
    }
  }

  get seconds(): number {
    return this.watch.seconds
  }

  setCorner(corner: BubbleCorner) {
    if (this.compositor) this.compositor.corner = corner
  }

  start() {
    const mimeType = pickMimeType()
    if (!mimeType) throw new Error('This browser cannot record video')
    this.chunks = []
    this.watch = new Stopwatch()
    const recorder = new MediaRecorder(this.output, { mimeType, videoBitsPerSecond: 6_000_000 })
    recorder.ondataavailable = ({ data }) => {
      if (!data.size) return
      this.chunks.push(data)
      this.onChunk?.(data)
    }
    recorder.onerror = () => this.onSourceEnded?.()
    recorder.start(1000) // hand over data every second instead of holding it all until the end
    this.recorder = recorder
    this.watch.start()
  }

  pause() {
    this.recorder?.pause()
    this.watch.pause()
  }

  resume() {
    this.recorder?.resume()
    this.watch.start()
  }

  stop(): Promise<Blob> {
    const recorder = this.recorder
    if (!recorder) return Promise.reject(new Error('Nothing is being recorded'))
    this.watch.pause()
    this.recorder = null
    // The plain type without codecs is what gets signed and stored.
    const finish = () => new Blob(this.chunks, { type: recorder.mimeType.split(';')[0] })
    if (recorder.state === 'inactive') return Promise.resolve(finish())
    return new Promise((resolve) => {
      recorder.onstop = () => resolve(finish())
      recorder.stop()
    })
  }

  /** Drop what was recorded but keep the screen, ready to start again. */
  discard() {
    const recorder = this.recorder
    this.recorder = null
    if (recorder) {
      recorder.ondataavailable = null
      recorder.onerror = null
      if (recorder.state !== 'inactive') recorder.stop()
    }
    this.chunks = []
    this.watch = new Stopwatch()
  }

  /** Release the screen. The recorder cannot be used afterwards. */
  dispose() {
    this.onSourceEnded = null
    this.discard()
    this.compositor?.stop()
    this.screen?.getTracks().forEach((track) => track.stop())
    void this.mixer?.close()
  }
}
