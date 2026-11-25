# Local codebase audit and go-live setup

Audit date: 2026-11-22. This report concerns the checked-out repository, not a
new inspection of Vercel, Supabase, GitHub secrets, or live provider accounts.
Older deployment observations in other documents are historical evidence.

## Implemented pipeline

| Stage | Actual implementation and checks |
| --- | --- |
| Authentication | `app/login/page.tsx`, cookie clients in `utils/supabase`, password API handlers, PKCE and email-token callback, dashboard server guard, and session refresh in `proxy.ts`. Sign-out clears the local session. |
| Submission | Dashboard posts an owned direct URL or an uploaded source reference to `/api/generate`. `/api/uploads` issues a limited signed upload token for a generated owner path. Browser upload goes directly to Supabase, avoiding Vercel request-body limits. |
| Polling | `/api/jobs` verifies the user and lists their latest 30 jobs. Dashboard polls every five seconds, cancels on unmount, bounds requests, and keeps submission errors separate from polling errors. A stale poll cannot remove a newly submitted job. |
| Worker dispatch | `lib/worker-dispatch.js` dispatches `worker.yml` with a server token and an eight-second request limit. Dispatch failure leaves the saved job available to scheduled recovery. The legacy process-video and webhook routes use the same authenticated queue. |
| Transcript | Worker downloads the video once. `transcript.py` extracts mono MP3 audio with FFmpeg, splits uploads under Whisper's limit, requests segment timestamps, and preserves offsets. Missing, non-finite, reversed, or empty timing segments are rejected. YouTube caption helpers are available to the CLI only; the dashboard pipeline accepts direct files and MP4 uploads. |
| AI selection | `analysis_config.py` selects an explicit OpenAI-compatible provider, then OpenAI, then a legacy opt-in AgentRouter account. No impersonated client headers or embedded keys. Custom providers require a model ID. SDK calls have timeouts and limited retries. Transcript windows respect the configured input budget. |
| Timestamp/score integrity | `worker.py` validates finite times and scores, locates hooks at actual transcript boundaries including Unicode speech, drops unlocatable hooks, limits clips to 90 seconds, and merges duplicate moments. Virality scores are model estimates. No keys means labelled deterministic preview selections; invalid configured credentials fail the job. |
| Rendering | `media.py` restricts downloads to public destinations, validates redirects and size/duration, and passes local files only to FFmpeg. It renders up to three H.264/AAC MP4 clips, preserves source framing, enables faststart, verifies duration/codecs, and decodes every result. Silent sources work in preview mode. |
| Queue/recovery | Worker uses atomic `claim_job`, stale-job recovery, and attempt-qualified state updates. Private clip paths include owner, job, and attempt. Lost completion responses do not delete referenced files. Failed attempts clean up unreferenced uploads. |
| Playback/download | Owner-checked clip API signs stored paths for five minutes, with download attachment filenames. Cards display playable video, source offsets, AI scores/hooks/rationale, captions, and downloads. Expired playback can request a fresh link. |
| Build/deployment | Node 22 / Next.js 16 / React 19; production build uses system fonts without Google font downloads. GitHub validation covers API/auth, worker, actual provider SDK requests, real MP4 integration, and SQL. Python direct dependencies are pinned. |

No leftover `Python AI Video Clipper` label was present in the inspected product
files. Branding now consistently identifies the dashboard as ToolStack Clipper.
Unused starter SVGs remain unused assets; they do not appear in the product.

YouTube webpage ingestion, burned-in subtitles, and automatic portrait
reframing are outside the implemented release. These require product/code
changes; an environment variable cannot enable them. Suggested captions are
display text, not subtitles rendered into the MP4.

## Environment setup

Merge `.env.example` into your existing gitignored `.env.local`; do not overwrite
working secrets. The inspected local file defines only `LLM_BASE_URL`. It does
not itself supply the Supabase or provider keys needed for local connected use.
Environment variables supplied by your shell can also provide these values.

Set these in `.env.local` for local use and in **Vercel Production** for the app:

| Variable | Value/purpose |
| --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Your Supabase project's HTTPS URL. Existing repo deployment records identify `https://lmrfzlbwzdmfgyfglukj.supabase.co`; verify that this is your intended project. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Public anon/publishable key for the same project. Required at app build time. |
| `SUPABASE_SERVICE_ROLE_KEY` | Server credential for that project; used to authorize signed uploads. |
| `CLIPS_STORAGE_BUCKET` | `clips`, or the name of an existing compatible private bucket. Match the worker. |
| `WORKER_GITHUB_TOKEN` | Fine-grained GitHub token selecting this repository with Actions write permission. |
| `WORKER_GITHUB_REPOSITORY` | `Blessingautomates/ai-clipper-ui` for the repository recorded in the deployment docs. |
| `WORKER_GITHUB_REF` | `main`, or the published branch containing the worker implementation. |

In **GitHub repository Settings → Secrets and variables → Actions**, set:

| Type | Name | Value/purpose |
| --- | --- | --- |
| Secret | `SUPABASE_URL` | Same project as the Vercel public URL. |
| Secret | `SUPABASE_SERVICE_ROLE_KEY` | Same project's server credential, with queue RPC/table and storage access. |
| Secret | `OPENAI_API_KEY` | Valid OpenAI API key with billing/quota for Whisper. With generic LLM settings empty, also enables OpenAI clip analysis using `gpt-4o-mini`. |
| Secret, if using another analysis provider | `LLM_API_KEY` | Valid key issued by the chosen OpenAI-compatible provider. |
| Secret, if using another analysis provider | `LLM_BASE_URL` | Provider's HTTPS API base URL; e.g. `https://api.deepseek.com/v1`. |
| Secret, if using another analysis provider | `LLM_MODEL` | Supported model ID; e.g. `deepseek-chat`. OpenAI defaults to `gpt-4o-mini`. |
| Variable | `CLIPS_STORAGE_BUCKET` | `clips`, matching Vercel. |
| Optional variable | `LLM_MAX_TRANSCRIPT_TOKENS` | Default `6000`; lower for a small context model, leaving room for prompt and output. |

For the single-OpenAI-key setup, leave `LLM_API_KEY` and `LLM_BASE_URL` empty.
An existing base URL without `LLM_API_KEY` is a configuration error; adding only
`OPENAI_API_KEY` does not override an explicitly configured generic base URL.
For DeepSeek/another analysis provider, Whisper still needs `OPENAI_API_KEY`.
Do not depend on an old AgentRouter key: it is only used when explicitly set,
with `LLM_MODEL`, and no higher-priority configuration exists. Provider access
and billing must be verified with your actual account.

AI keys are worker secrets; they are not required on Vercel. Never prefix
service-role, provider, or GitHub credentials with `NEXT_PUBLIC_`.

## Supabase SQL, storage, and Auth

Check the actual target project before applying anything. The repository's
earlier deployment record says migration 002 was already applied; local files
alone cannot establish the project's current state. Do not blindly rerun SQL.

- **Existing project:** verify `clip_jobs` and its RPC/owner-access contract
  using `docs/002_clip_jobs_verification.sql` or the smaller
  `docs/production-rpc-access-check.sql`. Confirm `public` is exposed through
  the Data API. Worker RPCs are `claim_job()` returning SETOF `clip_jobs`, and
  `reap_stale_jobs(stale_after interval, max_attempts integer)` returning integer.
  Only `service_role` may execute them. Users select their own rows and insert
  only `user_id`/`video_url`; the worker updates queue state. If reconciliation
  is needed, use the backup/maintenance procedure in `002_DEPLOYMENT_RUNBOOK.md`.
- **Fresh project with no `clip_jobs` table:** explicitly run
  `migrations/000_fresh_clip_jobs.sql`, then
  `migrations/002_clip_jobs_reconciliation.sql`. Bootstrap rejects an existing
  table. Do not run historical `001_clip_jobs.sql` or the guarded draft SQL as
  part of this sequence. These files are applied manually, not by a deployment hook.
- **Storage:** verify a private `clips` bucket accepting `video/mp4`. A 100 MB
  bucket limit supports the app's upload maximum; smaller limits are respected.
  Authenticated users must have SELECT access to their own first-folder prefix
  in `storage.objects`, for object metadata and signing. No public read policy
  or browser write policy is required; uploads use server-issued tokens.
  For unconfigured fresh storage, run `migrations/003_private_clips_storage.sql`.
  It creates that bucket and owner-read policy and aborts if unknown storage
  policies exist. Review any conflicts without deleting unrelated policies.
- **Auth:** enable email/password sign-in and signup. Set Site URL to your
  deployed origin (existing recorded target: `https://clipper.toolstackai.xyz`).
  Allow `https://clipper.toolstackai.xyz/auth/callback` and, for development,
  `http://localhost:3000/auth/callback`. Add exact preview callbacks if you test
  Vercel previews. Configure confirmation email delivery/SMTP for real users.
  Default PKCE confirmation links require the initiating browser. For confirmation
  on another device, the supported token-hash email link template is
  `{{ .RedirectTo }}?token_hash={{ .TokenHash }}&type=email`.
- **Google, if offered:** enable the provider in Supabase with your Google OAuth
  client ID/secret. In Google Cloud, authorize
  `https://YOUR-PROJECT-REF.supabase.co/auth/v1/callback` as the OAuth redirect.
  Supabase then redirects to the allowed application `/auth/callback` URL.

## Publish, run the worker, and verify live use

Publish the tested app and worker changes to the selected GitHub branch. In
Vercel select the repository root, Next.js, Node 22.x, `npm ci`, and
`npm run build`. Set Production variables before building/redeploying; public
variables are embedded in the browser bundle. Verify the intended domain.

Enable `.github/workflows/worker.yml` in GitHub Actions and run it manually
after configuring credentials. It installs Python 3.11, FFmpeg/ffprobe, and
`requirements.txt`; no FFmpeg install on Vercel and no n8n service are needed.
The approximately five-minute schedule also recovers pending jobs; GitHub
does not guarantee immediate starts. The existing docs report a previously
disabled workflow; check its current state yourself.

An alternative Linux worker needs Python 3.11, `pip install -r requirements.txt`,
FFmpeg with libx264/AAC, ffprobe, temporary disk space, and the worker environment
above. Run `python3 worker.py --max-jobs 5 --budget-minutes 50` on a scheduler.
Use one serialized worker setup. Originals remain stored for pending jobs and
retries; manage storage retention/quota as your usage grows.

Live acceptance: sign up/confirm email, sign in, upload a short spoken MP4 you
own, verify that its job reaches completed, play and download every clip, and
compare source timestamps. Repeat with an owned public direct video URL, then
verify another account cannot see those jobs/clips. Confirm AI source/scores
with valid provider keys; preview-only success does not verify AI access.

## Local verification commands

Completed locally on 2026-11-22: lint, standalone TypeScript check, production
build, 23 API/auth tests, 35 worker tests, one real provider SDK test, 11 SQL
tests, and both real MP4 integration workflows. Thirteen HTTP smoke checks of
the built application passed, including anonymous API rejection and dashboard
redirects. `pip check` reported no broken requirements. Node was 22.23.4; the
isolated local Python runtime was 3.14.4. Hosted workflows target Python 3.11;
their next run still needs to validate that runner environment.

Use Node 22, a Python environment with `requirements.txt`, and FFmpeg/ffprobe:

```bash
npm ci
npm run lint
npm run typecheck
npm run test:mvp
npm run test:integration
npm run build
```

SQL tests use a separate isolated PostgreSQL runtime, without target credentials:

```bash
npm install --prefix /tmp/clip-jobs-test-runtime --no-save --package-lock=false --ignore-scripts --no-audit --no-fund @electric-sql/pglite@0.5.15
CLIP_JOBS_TEST_RUNTIME=/tmp/clip-jobs-test-runtime npm run test:sql
```

API/auth tests use fixtures. Worker rendering tests create and fully decode
real synthetic MP4s. SDK tests send chat and multipart Whisper requests to a
local fake provider. SQL tests execute migrations in isolated PostgreSQL.
These checks do not verify external keys, email delivery, browser behavior
against real Supabase, or live rendering/deployment settings.
