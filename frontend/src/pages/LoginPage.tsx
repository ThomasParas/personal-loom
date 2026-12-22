import { type FormEvent, useState } from 'react'
import { useSearchParams } from 'react-router'
import { api } from '../api/client'
import { Button, ErrorNote, Wordmark } from '../components/ui'

export function LoginPage() {
  const [params] = useSearchParams()
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      await api.login(password)
      // Only our own pages, so a crafted link cannot send the owner elsewhere after signing in.
      location.assign(params.get('next') === '/record' ? '/record' : '/')
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }

  return (
    <main className="grid min-h-dvh md:grid-cols-[1fr_1.2fr]">
      <form onSubmit={submit} className="flex flex-col justify-center gap-5 p-8 md:p-16">
        <Wordmark />
        <h1 className="text-3xl font-bold tracking-tight">Sign in to your library</h1>
        <label className="block max-w-sm font-semibold">
          Password
          <input
            type="password"
            autoComplete="current-password"
            autoFocus
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            className="mt-1.5 block h-11 w-full rounded border border-line bg-paper px-3 font-normal"
          />
        </label>
        {error && (
          <div className="max-w-sm">
            <ErrorNote>{error}</ErrorNote>
          </div>
        )}
        <Button type="submit" look="primary" disabled={busy} className="self-start">
          Sign in
        </Button>
      </form>
      <div className="twill hidden md:block" aria-hidden />
    </main>
  )
}
