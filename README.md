# ToolStack Video Clipper

Next.js 16 / React 19 frontend and APIs, Supabase authentication and job queue,
and a Python / FFmpeg worker dispatched through GitHub Actions.

The dashboard accepts individual YouTube videos, direct public video URLs
(up to 256 MB), and private MP4 uploads (up to 100 MB, subject to the existing
bucket's limit). Sources can be up to 30 minutes. The upload studio offers
original framing, a 1080 × 1920 smart crop or blur backdrop, and optional burned-in captions.
The worker renders browser-compatible H.264/AAC MP4s, verifies them
by decoding, and uploads them to private storage. Owners can play and download
clips through five-minute signed links.

With an OpenAI key (or another analysis provider plus an OpenAI Whisper key), the worker
transcribes downloaded audio and finds non-overlapping clips across the timed speech.
AI Auto-Detect is the default. A manual cap and a short priority prompt are optional. Without
analysis credentials, it renders explicitly labelled preview selections.
YouTube downloads use yt-dlp with Node 22 for JavaScript challenges and require
a finished video with a downloadable single-file format. Availability depends
on YouTube and the worker's network. The studio also shows remaining credits.

The first balance lookup or submission grants 30 credits per account. The
worker verifies source duration and holds one credit per started minute before
transcription, analysis, or rendering. A failed job automatically refunds any
hold. The balance at reservation also caps how many clips the worker can render, up to 30 per job.
Completed jobs show how many additional strong moments the analyzer found when the plan was capped.
A submitted video with a nonzero but insufficient balance receives its failure message after the duration check.

## Local setup

Use a current Node **22.x** runtime, Python 3.11, and FFmpeg/ffprobe.
Copy `.env.example` to `.env.local` and populate the public Supabase URL/anon
key. Signed uploads also require `SUPABASE_SERVICE_ROLE_KEY` on the Next.js
server. It must never be a `NEXT_PUBLIC_` variable.

```bash
npm ci
python3 -m pip install -r requirements.txt
npm run dev
```

Open `/login`, then `/dashboard`. Keep the worker's `SUPABASE_URL` pointed at
the same project as `NEXT_PUBLIC_SUPABASE_URL`, and use the same
`CLIPS_STORAGE_BUCKET` on both servers (default: `clips`). Uploads use signed
authorization into that existing private bucket; no new storage policy is
created. Originals are retained so pending jobs and retries keep their source.

## Validation

```bash
npm run lint
npm run typecheck
npm run test:mvp
npm run test:integration
npm run test:sql
npm run build
```

Tests use owned synthetic video and local auth/queue/storage fixtures, with no
live Supabase access. Integration tests exercise both real Supabase SDKs,
private uploads, rendering, playback ranges, signed downloads, expired
signatures, and owner isolation. Transcription/AI tests use fixture provider
responses and real FFmpeg audio extraction/rendering; they do not establish
that live provider credentials work.

Run `npm run test:studio-dom` with jsdom installed, or set `CLIPPER_DOM_TEST_RUNTIME`
to an existing directory with jsdom in its `node_modules`.

For an owned direct URL, render without queue/storage writes:

```bash
python3 worker.py --url 'https://YOUR-HOST/owned-video.mp4' --render-dir /tmp/clipper-output
```

## Deployment

Apply [migration 004](migrations/004_credit_metering.sql) after 002, then apply
[migration 005](migrations/005_smart_clip_plans.sql) before releasing the studio and worker.
Follow [the application deployment checklist](docs/DEPLOYMENT.md).
The current [local audit and exact go-live setup](docs/LOCAL_AUDIT_AND_GO_LIVE.md)
documents provider selection, Auth, existing-project checks, and fresh-project SQL.
The frontend runs on Vercel with Node 22.x. The worker runs from
`.github/workflows/worker.yml`, using GitHub Actions secrets. Server dispatch
requires `WORKER_GITHUB_TOKEN` with Actions write access,
`WORKER_GITHUB_REPOSITORY`, and `WORKER_GITHUB_REF`.

Worker runs are serialized with a 65-minute workflow timeout, 50-minute run
budget, 20-minute job deadline, and 30-minute stale lease. Scheduled recovery
runs approximately every five minutes; GitHub does not guarantee that start
time. `/api/process-video` and `/api/webhook` are authenticated aliases of the
queue API; n8n is not needed.

A passing local build is not a deployed-system acceptance test.
