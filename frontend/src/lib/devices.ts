import { useEffect, useState } from 'react'

const problems: Record<string, string> = {
  NotAllowedError: 'is blocked. Allow it in the site settings next to the address bar.',
  NotFoundError: 'was not found. Connect one and try again.',
  NotReadableError: 'is being used by another app.',
}

/** Keeps a microphone or camera open while `enabled`, and releases it afterwards. */
export function useInput(kind: 'audio' | 'video', deviceId: string, enabled: boolean) {
  const [stream, setStream] = useState<MediaStream | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    let opened: MediaStream | null = null
    const device = deviceId ? { deviceId: { exact: deviceId } } : {}
    const constraints: MediaStreamConstraints =
      kind === 'audio'
        ? { audio: { ...device, echoCancellation: true, noiseSuppression: true } }
        : { video: { ...device, width: { ideal: 1280 }, height: { ideal: 720 } } }

    Promise.resolve()
      .then(() => navigator.mediaDevices.getUserMedia(constraints))
      .then(
        (result) => {
          if (cancelled) return result.getTracks().forEach((track) => track.stop())
          opened = result
          setStream(result)
          setError('')
        },
        (e: Error) => {
          if (cancelled) return
          const name = kind === 'audio' ? 'The microphone' : 'The camera'
          setError(`${name} ${problems[e.name] ?? 'could not be started.'}`)
        },
      )
    return () => {
      cancelled = true
      opened?.getTracks().forEach((track) => track.stop())
      setStream(null)
      setError('')
    }
  }, [kind, deviceId, enabled])

  return { stream, error }
}

/** Connected devices. Browsers only reveal names once access is granted, hence `refresh`. */
export function useDevices(refresh: unknown) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  useEffect(() => {
    const media = navigator.mediaDevices
    if (!media) return
    const update = () => media.enumerateDevices().then(setDevices, () => {})
    void update()
    media.addEventListener('devicechange', update)
    return () => media.removeEventListener('devicechange', update)
  }, [refresh])
  return devices
}
