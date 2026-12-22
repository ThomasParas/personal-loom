# Personal Self-Hosted Loom with Transcript Search: Build Spec

## 1. Goal
Build a fast, self-hosted **Personal Loom** web app for recording screen, mic, and optional webcam picture-in-picture straight from the browser, uploading recordings directly to **Cloudflare R2 / S3-compatible object storage** (with local filesystem fallback for zero-cloud local dev), generating thumbnails and web-ready MP4s via **FFmpeg**, auto-transcribing with **Whisper** (local `faster-whisper` or OpenAI/Groq Whisper API), and sharing clean video links with clickable timestamped transcripts.

No subscription, no per-seat fees, single-owner admin auth (simple password/API token), and public unlisted share links (`https://yourdomain.com/v/<slug>`) that anyone with the link can watch without logging in.

---

## 2. Tech Stack & Architecture

- **Backend:** Python 3.12, FastAPI, SQLite (SQLAlchemy 2.0 + WAL mode), Pydantic v2, `boto3` (for S3/R2 presigned URLs), `ffmpeg` / `ffprobe` (subprocess worker), pluggable transcription (`faster-whisper` local, OpenAI Whisper API, or disabled/mock for tests)
- **Frontend:** React 19, TypeScript (strict), Vite, Tailwind CSS v4, lucide-react, Vitest
- **Background Processing:** Lightweight in-process async job queue (or SQLite-backed worker thread) so uploads return immediately while FFmpeg transcoding, thumbnail generation, and Whisper transcription run asynchronously with live status polling (`uploading` -> `processing` -> `ready` | `failed`)
- **Infra:** `docker-compose.yml` (includes `ffmpeg` in backend image) + `.env.example`

### Directory Structure
```text
personal-loom/
├── backend/
│   ├── app/
│   │   ├── main.py                  # FastAPI entrypoint, static/media serving in local mode
│   │   ├── config.py                # Storage mode (local | s3), auth token, Whisper settings
│   │   ├── auth.py                  # Owner cookie/bearer auth (public watch links bypass auth)
│   │   ├── db.py                    # SQLite setup + FTS5 virtual table for full-text transcript search
│   │   ├── models.py                # Video, TranscriptSegment, Chapter, ProcessingJob
│   │   ├── storage/
│   │   │   ├── base.py              # StorageBackend protocol
│   │   │   ├── local.py             # Local disk storage under ./storage/ for zero-config dev
│   │   │   └── s3.py                # Cloudflare R2 / AWS S3 presigned PUT/GET URLs
│   │   ├── worker/
│   │   │   ├── pipeline.py          # Orchestrates FFmpeg -> thumbnail -> Whisper -> DB update
│   │   │   ├── media.py             # FFmpeg WebM->MP4 faststart remux/transcode + JPEG thumbnail + ffprobe duration
│   │   │   └── transcribe.py        # Pluggable Whisper runner (local faster-whisper, API, or mock)
│   │   └── routers/
│   │       ├── auth.py              # Owner login/logout/status
│   │       ├── videos.py            # Create upload slot, finalize upload, list, rename, delete, search
│   │       └── share.py             # Public unlisted viewer endpoint (/api/share/{slug})
│   ├── tests/
│   │   ├── test_storage.py
│   │   ├── test_media.py
│   │   ├── test_search.py           # SQLite FTS5 transcript + title search tests
│   │   └── test_api.py
│   ├── Dockerfile
│   └── pyproject.toml
├── frontend/
│   ├── src/
│   │   ├── api/client.ts
│   │   ├── lib/
│   │   │   ├── recorder.ts          # MediaRecorder wrapper: screen + mic + optional webcam PiP canvas compositor
│   │   │   └── format.ts            # Duration, timestamp (MM:SS), file size formatters
│   │   ├── pages/
│   │   │   ├── LoginPage.tsx        # Simple owner passcode login
│   │   │   ├── LibraryPage.tsx      # Video grid, instant transcript search, status badges, copy-link, delete
│   │   │   ├── RecordPage.tsx       # Screen/mic/cam picker, countdown, live timer, pause/resume, trim-before-upload
│   │   │   └── WatchPage.tsx        # Public clean player, 1x/1.25x/1.5x/2x speed, clickable transcript sync, copy timestamp link
│   │   ├── App.tsx
│   │   └── main.tsx
│   ├── Dockerfile
│   └── package.json
├── docker-compose.yml
├── .env.example
└── README.md
```

---

## 3. Core Features & Flows

### 3.1 Browser Recorder (`frontend/src/lib/recorder.ts` + `RecordPage.tsx`)
- Uses native `navigator.mediaDevices.getDisplayMedia` (screen + optional system audio) and `getUserMedia` (mic + optional webcam).
- **Capture modes:**
  1. Screen + Mic (default)
  2. Screen + Mic + Circular Webcam Bubble (composited onto an offscreen `<canvas>` at 30fps, draggable corner choice: bottom-left or bottom-right)
  3. Camera + Mic only
- **Controls:**
  - Mic level meter before recording so you know audio is live.
  - 3-2-1 visual countdown before recording starts.
  - Pause / Resume and Cancel / Restart controls.
  - Post-recording preview modal with title input, optional quick start/end trim timestamps (applied by FFmpeg server-side), and one-click **Upload & Copy Share Link**.
- **Chunked / resilient upload:** Streams the recorded Blob (`video/webm;codecs=vp9,opus` or browser-supported fallback) via presigned PUT URL (R2/S3 mode) or multipart upload endpoint (local mode) with a live progress bar.

### 3.2 Media Processing Pipeline (`backend/app/worker/`)
Once upload completes (`POST /api/videos/{id}/finalize`):
1. Probe duration and resolution with `ffprobe`.
2. Run `ffmpeg` to produce a clean, web-streamable H.264/AAC MP4 with `-movflags +faststart` (applying optional `trim_start_sec` / `trim_end_sec` if set), ensuring instant seeking in Safari, Chrome, and mobile browsers.
3. Extract a crisp JPEG poster thumbnail at `min(2.0s, duration / 2)`.
4. Extract 16kHz mono WAV audio and run the configured transcriber:
   - `TRANSCRIBER=faster_whisper` (local CPU/GPU, default model `base.en`)
   - `TRANSCRIBER=openai` (OpenAI Whisper API)
   - `TRANSCRIBER=none` (skips transcription gracefully; status still becomes `ready`)
5. Store timestamped `TranscriptSegment(start_sec, end_sec, text)` rows and index them into SQLite **FTS5** (`transcript_fts`) so searching any spoken word immediately surfaces matching videos and exact timestamps.
6. Clean up temporary local files after uploading processed MP4 and thumbnail to R2/S3 (or keep them in `./storage/` in local mode).

### 3.3 Public Watch Page (`WatchPage.tsx`, route `/v/:slug`)
- Accessible without logging in via unguessable random slug (e.g., 10-char nanoid).
- Clean video player with playback speed selector (`1x`, `1.25x`, `1.5x`, `2x`), keyboard shortcuts (`Space` play/pause, `J`/`L` skip 10s, `M` mute, `F` fullscreen), and `?t=42` deep-linking so shared links jump straight to a specific second.
- **Interactive Transcript Sidebar:**
  - Highlights the active spoken segment as the video plays.
  - Clicking any line seeks the video to `start_sec`.
  - In-video transcript search box highlights matching lines.
  - "Copy link at current time" button (`?t=<sec>`) and "Download MP4" / "Copy full transcript" buttons.
- View counter (simple incremented integer on watch page load).

### 3.4 Library & Search (`LibraryPage.tsx`)
- Owner-only dashboard showing video cards with thumbnails, duration badges, processing status pills, view counts, and creation date.
- **Unified Search Bar:** Queries SQLite FTS5 across video titles AND spoken transcript text, returning matching videos with highlighted snippet matches and clickable timestamps that jump straight to that moment in `/v/:slug?t=...`.
- Quick actions on each card: Copy Share Link, Rename, Regenerate Share Slug (revokes old link), Delete (removes DB rows + R2/S3 objects).

---

## 4. Security & Storage Design
- **Single-owner auth:** `OWNER_PASSWORD` (hashed or compared with `secrets.compare_digest`) sets an `HttpOnly`, `SameSite=Lax` signed session cookie. All write/list/search endpoints require owner auth; only `/v/:slug` and `/api/share/:slug` (plus signed media URLs) are public.
- **Storage abstraction:**
  - `STORAGE_MODE=local` works out of the box with zero cloud accounts (serves media with HTTP `Range` request support so video scrubbing works cleanly!).
  - `STORAGE_MODE=s3` works directly with Cloudflare R2 (zero egress fees!) or AWS S3 using `S3_ENDPOINT_URL`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, and optional `S3_PUBLIC_BASE_URL`.
- **Safe deletion:** Deleting a video deletes the raw upload, processed MP4, and thumbnail from storage before removing DB rows.

---

## 5. Verification Checklist
Before finishing, run and pass all of the following:
1. `pytest` in `backend/`:
   - Auth tests (owner routes reject unauthenticated requests; public `/api/share/{slug}` succeeds; regenerating slug invalidates old slug).
   - Storage tests (local storage round-trip + HTTP Range header partial-content response `206 Partial Content`).
   - Media pipeline test (generate a 2-second synthetic test video via `ffmpeg -f lavfi` if `ffmpeg` is installed, verify MP4 transcoding, `faststart`, thumbnail creation, and trim flags).
   - SQLite FTS5 search tests (searching a spoken word returns the exact video + timestamped snippet).
2. `npm test` and `npm run build` in `frontend/`: zero TypeScript errors, clean Vite production build.
3. Verify `docker-compose.yml` syntax and document exact Cloudflare R2 CORS + env setup steps in `README.md`.
4. Print a concise summary of files created, test results, and exact local run instructions.

## 6. Execution Instructions for Claude Code
- Work end-to-end without stopping for routine decisions.
- Do not add LLM evals or unnecessary AI bloat; keep this focused on rock-solid recording, fast playback, reliable R2/local storage, and crisp transcript search.
- Keep dependencies minimal and well-documented in `README.md`.
