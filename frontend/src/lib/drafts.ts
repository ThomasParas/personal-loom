/**
 * Keeps each recording in the browser's database while it is being made, so that a crash does not
 * lose it. Everything here is a backup: when it fails, recording and uploading carry on without it.
 */

export interface SavedRecording {
  id: string
  startedAt: number
  /** Length when the last piece was saved. */
  seconds: number
  type: string
}

// A tab holds this lock for as long as it is using a recording. The browser releases it when the
// tab closes or crashes, which is how another tab can tell a lost recording from a live one.
const lockName = (id: string) => `recording ${id}`

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function transact<T>(
  mode: IDBTransactionMode,
  work: (recordings: IDBObjectStore, chunks: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const opening = indexedDB.open('personal-loom', 1)
  opening.onupgradeneeded = () => {
    opening.result.createObjectStore('recordings', { keyPath: 'id' })
    opening.result.createObjectStore('chunks') // keyed by [recording id, position]
  }
  const db = await result(opening)
  try {
    const transaction = db.transaction(['recordings', 'chunks'], mode)
    const finished = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onabort = () => reject(transaction.error) // for example when the disk is full
    })
    const request = work(transaction.objectStore('recordings'), transaction.objectStore('chunks'))
    await finished
    return request.result
  } finally {
    db.close()
  }
}

const chunksOf = (id: string) => IDBKeyRange.bound([id, 0], [id, Infinity])

export class Draft {
  private queue: Promise<unknown> = Promise.resolve()
  private count = 0
  private startedAt = Date.now()
  private stopped = false
  private release = () => {}

  private constructor(readonly id: string) {}

  static start(): Draft {
    const draft = new Draft(crypto.randomUUID())
    void draft.lock()
    return draft
  }

  /** Resolves to false when another tab is using this recording. */
  private lock(): Promise<boolean> {
    const held = new Promise<void>((resolve) => (this.release = resolve))
    return new Promise((resolve) => {
      if (!navigator.locks) return resolve(true)
      navigator.locks
        .request(lockName(this.id), { ifAvailable: true }, (lock) => {
          resolve(lock !== null)
          return lock ? held : undefined
        })
        .catch(() => resolve(false))
    })
  }

  append(chunk: Blob, seconds: number) {
    if (this.stopped) return
    const position = this.count++
    const { id, startedAt } = this
    const type = chunk.type.split(';')[0]
    this.queue = this.queue
      .then(() =>
        transact('readwrite', (recordings, chunks) => {
          chunks.put(chunk, [id, position])
          return recordings.put({ id, startedAt, seconds, type } satisfies Record<keyof SavedRecording, unknown>)
        }),
      )
      .catch((error: unknown) => {
        // What was saved so far is still a playable start. Adding later pieces would leave a hole.
        if (!this.stopped) console.warn('This recording is no longer being backed up:', error)
        this.stopped = true
      })
  }

  /** Forget the recording, once it is uploaded or no longer wanted. */
  async remove() {
    this.stopped = true
    await this.queue
    await transact('readwrite', (recordings, chunks) => {
      chunks.delete(chunksOf(this.id))
      return recordings.delete(this.id)
    }).catch(() => {})
    this.release()
  }

  /** Take over a recording that was cut short. Null when another tab was faster. */
  static async recover(saved: SavedRecording): Promise<{ draft: Draft; blob: Blob } | null> {
    const draft = new Draft(saved.id)
    draft.stopped = true // it is complete; there is nothing more to append
    if (!(await draft.lock())) return null
    try {
      const chunks = await transact<Blob[]>('readonly', (_, store) => store.getAll(chunksOf(saved.id)))
      if (!chunks.length) throw new Error('This recording is no longer there')
      return { draft, blob: new Blob(chunks, { type: saved.type }) }
    } catch (error) {
      draft.release()
      throw error
    }
  }
}

/** Recordings that were never uploaded and that no open tab is using, newest first. */
export async function lostRecordings(): Promise<SavedRecording[]> {
  try {
    const saved = await transact<SavedRecording[]>('readonly', (recordings) => recordings.getAll())
    const locks = await navigator.locks?.query()
    const inUse = new Set(locks?.held?.map((lock) => lock.name))
    return saved
      .filter(({ id }) => !inUse.has(lockName(id)))
      .sort((a, b) => b.startedAt - a.startedAt)
  } catch {
    return [] // no storage, for example in some private windows
  }
}
