import { Check, Copy } from 'lucide-react'
import {
  type ButtonHTMLAttributes,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import type { Part } from '../api/client'
import { copyText } from '../lib/clipboard'

const styles = {
  primary: 'bg-indigo text-paper hover:bg-warp',
  record: 'bg-thread text-white hover:bg-thread-dark',
  plain: 'border border-line bg-paper hover:border-warp',
  quiet: 'text-muted hover:bg-indigo/8 hover:text-indigo',
}

export function buttonClass(look: keyof typeof styles = 'plain', extra = '') {
  return `inline-flex min-h-10 items-center justify-center gap-2 rounded px-4 font-semibold transition-colors disabled:opacity-50 ${styles[look]} ${extra}`
}

export function Button({
  look,
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { look?: keyof typeof styles }) {
  return <button type="button" {...props} className={buttonClass(look, className)} />
}

export function IconButton({
  label,
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      {...props}
      className="inline-flex size-10 items-center justify-center rounded text-muted transition-colors hover:bg-indigo/8 hover:text-indigo"
    >
      {children}
    </button>
  )
}

/** Copies on click and confirms in place. `text` is a function so it is read at click time. */
export function CopyButton({
  text,
  children,
  look = 'plain',
  className,
}: {
  text: () => string
  children: ReactNode
  look?: keyof typeof styles
  className?: string
}) {
  const [result, setResult] = useState<'copied' | 'failed' | null>(null)
  useEffect(() => {
    if (!result) return
    const timer = setTimeout(() => setResult(null), 1800)
    return () => clearTimeout(timer)
  }, [result])

  return (
    <Button
      look={look}
      className={className}
      onClick={() =>
        copyText(text()).then(
          () => setResult('copied'),
          () => setResult('failed'),
        )
      }
    >
      {result === 'copied' ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}
      <span aria-live="polite">
        {result === 'copied' ? 'Copied' : result === 'failed' ? 'Copying was blocked' : children}
      </span>
    </Button>
  )
}

export function Marked({ parts }: { parts: Part[] }) {
  return parts.map((part, index) =>
    part.hit ? <mark key={index}>{part.text}</mark> : <span key={index}>{part.text}</span>,
  )
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="border-l-2 border-thread bg-paper px-3 py-2 text-sm">
      {children}
    </p>
  )
}

export function Modal({
  title,
  onClose,
  children,
}: {
  title: string
  onClose: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      className="w-[min(28rem,calc(100vw-2rem))] rounded-md bg-paper p-6 text-indigo"
    >
      <h2 id={titleId} className="mb-3 text-xl font-bold">
        {title}
      </h2>
      {children}
    </dialog>
  )
}

export function Wordmark() {
  return (
    <span className="flex items-center gap-2.5 text-lg font-bold tracking-tight">
      <img src="/favicon.svg" alt="" className="size-7" />
      Personal Loom
    </span>
  )
}
