# Personal Loom

Record your screen, microphone and camera in the browser, share an unlisted link, and search
everything you said. Self-hosted, for one owner. Viewers need no account.

## Run it with Docker

```bash
cp .env.example .env
```

Set `OWNER_PASSWORD` in `.env`, then:

```bash
docker compose up --build -d
```

Open http://localhost:8080.

> **Browsers only allow recording on `localhost` or over `https://`.** To record from another
> machine, put a reverse proxy with a certificate (Caddy, Cloudflare Tunnel, Tailscale Serve) in
> front of port 8080, and have it send `X-Forwarded-Proto`. Watching works over plain HTTP.

## Run it without Docker

Needs Python 3.12+, [uv](https://docs.astral.sh/uv/), Node 22+ and `ffmpeg` (`brew install ffmpeg`).

```bash
cp .env.example .env
```

Set `OWNER_PASSWORD`, then start the backend:

```bash
cd backend && uv run --extra whisper uvicorn --factory app.main:create_app --port 8787
```

And in a second terminal, the frontend:

```bash
cd frontend && npm ci && npm run dev
```

Open http://localhost:5173. The database is in `backend/data/` and recordings are in
`backend/storage/`.

Run the backend as a single process (no `--workers`), because the job worker lives inside it.

## If the browser crashes while recording

Recordings are saved in the browser about once a second while you make them. If the tab or the
browser crashes, or you leave before uploading, the library and the record page offer to recover the
recording. It is removed from the browser once it is uploaded or discarded.

The copy exists only in that browser on that computer, and clearing the site's data deletes it. If
the browser has no room for it, recording carries on without a backup.

## Transcription

| `TRANSCRIBER` | What happens |
| --- | --- |
| `faster_whisper` | Runs on your machine. The first video downloads the model (`base.en`, about 150 MB) into `DATA_DIR/models`. |
| `openai` | Sends audio to `OPENAI_BASE_URL`, billed to `OPENAI_API_KEY`. |
| `none` | No transcripts. Titles are still searchable. |
| `mock` | Three fixed lines, for development. |

For Groq, set `OPENAI_BASE_URL=https://api.groq.com/openai/v1` and
`OPENAI_WHISPER_MODEL=whisper-large-v3-turbo`. The model must support `verbose_json` output with
segment timestamps.

`base.en` only understands English. For other languages use `WHISPER_MODEL=base` or larger.

A video can be watched as soon as its MP4 is ready; the transcript appears when it is done. Long
transcriptions run separately, so they do not hold up the next video. If
transcription fails, the video stays up and its library card offers **Try again**, which redoes only
the transcript while the video keeps playing.

## Store recordings in Cloudflare R2

With `STORAGE_MODE=s3` the browser uploads directly to the bucket and plays directly from it.

1. In the Cloudflare dashboard, open **R2** and create a bucket, for example `personal-loom`. Leave
   public access off.
2. Under **Manage API tokens**, create a token with **Object Read & Write** on that bucket only. Note
   the Access Key ID, the Secret Access Key and the endpoint URL.
3. In the bucket's **Settings**, under **CORS policy**, add this with your own address. Without it
   the browser blocks uploads.

   ```json
   [
     {
       "AllowedOrigins": ["https://loom.example.com", "http://localhost:8080", "http://localhost:5173"],
       "AllowedMethods": ["PUT"],
       "AllowedHeaders": ["Content-Type"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```

   Origins must match exactly: scheme and port included, no trailing slash.
4. In `.env`:

   ```ini
   STORAGE_MODE=s3
   S3_ENDPOINT_URL=https://<ACCOUNT_ID>.r2.cloudflarestorage.com
   S3_BUCKET=personal-loom
   S3_ACCESS_KEY_ID=...
   S3_SECRET_ACCESS_KEY=...
   S3_REGION=auto
   ```

5. Restart, then record something short to check it.

For AWS S3, leave out `S3_ENDPOINT_URL`, set `S3_REGION` to the bucket's region and add the same
CORS rules.

`S3_PUBLIC_BASE_URL` is optional and serves playback from a public bucket domain. **It weakens link
revocation:** anyone who has seen the direct file address can keep using it after you replace the
share link. Without it, media links are signed and expire after 6 hours.

Switching storage modes does not move existing recordings.

## How links and access work

- Share links look like `/v/<slug>` with a random 72-bit slug. Anyone with the link can watch.
- **Replace link** on a card stops the old link right away. A page that is already open can keep
  playing until its signed media link expires.
- Everything else needs the owner password, or `API_TOKEN` as a bearer token. Changing the password
  signs out every session. Five wrong passwords in a minute lock that address out briefly.
- Deleting a video removes the original upload, the MP4, the thumbnail and the transcript.
- An upload that was started but not finished within 24 hours is removed, along with its share link.

The original upload is kept next to the MP4 so a video that failed can be processed again. Allow for roughly twice the storage.

## Back up

Docker keeps everything in the `loom-data` and `loom-storage` volumes. Without Docker, copy
`backend/data/` and `backend/storage/`. Stop the server first so the database is complete.

## Upgrade

Make a backup, then `git pull` and start the app again (`docker compose up -d --build` with Docker).
The database is brought up to date at startup. If that fails, the database is left as it was and the
server does not start. An older version of the app refuses to open a database that a newer one has
already updated, so to go back you need the backup.

## Development

Changing a table in `models.py` also needs a migration in `backend/app/migrations.py`; a test fails
if they disagree.

```bash
cd backend && uv run pytest
```

```bash
cd frontend && npm test && npm run build
```

The media tests need `ffmpeg` and skip themselves without it. S3 is tested against a local fake
(moto), and no test calls a paid API. GitHub Actions runs both sets of tests on every pull
request and on `main`.

### Dependencies

| Backend | Used for |
| --- | --- |
| FastAPI, uvicorn, python-multipart | HTTP API and local uploads |
| SQLAlchemy, pydantic-settings | Database and configuration |
| boto3 | R2 and S3 |
| httpx | Transcription API requests |
| faster-whisper (optional extra) | Local transcription |

| Frontend | Used for |
| --- | --- |
| React, React Router | UI and its four routes |
| Tailwind CSS, lucide-react | Styling and icons |
| Fontsource (Familjen Grotesk, Martian Mono) | Fonts, served from your own site |

## License

[MIT](LICENSE)
