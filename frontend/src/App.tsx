import { type ReactNode, useEffect, useState } from 'react'
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router'
import { api } from './api/client'
import { ErrorNote } from './components/ui'
import { LibraryPage } from './pages/LibraryPage'
import { LoginPage } from './pages/LoginPage'
import { RecordPage } from './pages/RecordPage'
import { WatchPage } from './pages/WatchPage'

function OwnerOnly({ children }: { children: ReactNode }) {
  const [access, setAccess] = useState<'checking' | 'yes' | 'no' | 'unreachable'>('checking')
  const { pathname } = useLocation()

  useEffect(() => {
    api.authStatus().then(
      ({ authenticated }) => setAccess(authenticated ? 'yes' : 'no'),
      () => setAccess('unreachable'),
    )
  }, [])

  if (access === 'checking') return null
  if (access === 'no') return <Navigate to={`/login?next=${pathname}`} replace />
  if (access === 'unreachable') {
    return (
      <main className="mx-auto max-w-md p-8">
        <ErrorNote>Cannot reach the server. Check that the backend is running, then reload.</ErrorNote>
      </main>
    )
  }
  return children
}

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/v/:slug" element={<WatchPage />} />
        <Route
          path="/record"
          element={
            <OwnerOnly>
              <RecordPage />
            </OwnerOnly>
          }
        />
        <Route
          path="/"
          element={
            <OwnerOnly>
              <LibraryPage />
            </OwnerOnly>
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  )
}
