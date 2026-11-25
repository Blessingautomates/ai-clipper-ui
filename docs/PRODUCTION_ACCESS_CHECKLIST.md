# Production access and verification

Target: `https://clipper.toolstackai.xyz`, Vercel team `toolstack1`, project
`ai-clipper-ui`, repository `Blessingautomates/ai-clipper-ui`, branch `main`.
Checked 2026-11-20. Do not run migrations, change database schema/grants,
or take another backup for these checks.

## GitHub credential source and minimum permissions

The local inspector `/tmp/toolstack-worker-inspect.py:12` selects credentials
in this order: `GH_TOKEN`, `GITHUB_TOKEN`, then the password returned by
`git credential fill` for HTTPS `github.com` and this repository's `.git` path.
Both environment variables are unset in this agent's runtime. Git's configured
helper is `store`, from `/root/.gitconfig`. The resolved password matches the
GitHub entry in `/root/.git-credentials`; it does **not** match the entry in
`/data/data/com.termux/files/home/.git-credentials`.

The committed `scripts/ops/check-production-config.py` does not use a GitHub
credential. `production-config.yml` injects the existing repository secrets
`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` into that script. The GitHub token
is needed to dispatch the workflow. The frontend independently reads
`WORKER_GITHUB_TOKEN` from its Vercel server environment to dispatch `worker.yml`.

Create or edit a fine-grained personal access token with resource owner
`Blessingautomates`, selecting only `ai-clipper-ui`:

| Purpose | Repository permission |
| --- | --- |
| Dispatch configuration/worker workflows and enable the worker | Actions: Read and write |
| Basic repository metadata | Metadata: Read-only (automatically included) |
| Let the agent list configured Actions secret names | Secrets: Read-only (optional) |
| Let the agent list Actions repository variable names | Variables: Read-only (optional) |

No Contents write, workflow editing permission, or repository administration
permission is needed to dispatch or enable workflows. Reading secret names does
not retrieve secret values. Obtain owner/organization approval if GitHub shows
the token pending approval.

Install the token through the credential manager in the same Ubuntu shell with
home `/root` used by the agent. This prompt keeps its value out of command text
and output:

```bash
read -r -s -p 'GitHub token: ' clipper_github_token
printf '\n'
printf 'protocol=https\nhost=github.com\nusername=Blessingautomates\npassword=%s\n\n' "$clipper_github_token" | git -c credential.helper=store credential approve
unset clipper_github_token
```

Set a token with the same repository selection and Actions write permission as
`WORKER_GITHUB_TOKEN` in Vercel Production too. Updating the local Git store
does not update Vercel. Do not paste credentials into chat.

The worker is currently `disabled_manually`; `production-config.yml` is active
and has no runs. Keep the worker disabled while checking prerequisites. You can
run the configuration workflow through GitHub's web UI without fixing the
local token: Actions > Check production worker configuration > Run workflow >
branch `main`. Return its run URL. It reads bucket metadata and never calls the
queue RPCs.

## Check the existing database functions

In project `lmrfzlbwzdmfgyfglukj`, open Supabase SQL Editor and run only
`docs/production-rpc-access-check.sql`. Return its two result sets, which contain
function metadata and booleans. Do not invoke either function as a diagnostic.

The worker sends:

```text
reap_stale_jobs: {stale_after: "30 minutes", max_attempts: 3}
claim_job: {}
```

Expected metadata from the approved queue contract:

| Function | Arguments | Return type |
| --- | --- | --- |
| `public.reap_stale_jobs` | `stale_after interval`, `max_attempts integer` | `integer` |
| `public.claim_job` | none | `public.clip_jobs` (catalog may display `clip_jobs`) |

Both should be ordinary volatile functions, security invoker
(`security_definer=false`), with `search_path=pg_catalog`, schema usage and
execution available to `service_role`, and execution denied to `anon` and
`authenticated`. Parameter names matter to PostgREST as well as SQL types.
In Supabase Data API settings, verify that `public` is an exposed schema.

There is no production administrator session/service key in this workspace;
anonymous OpenAPI metadata returns HTTP 401. Thus current deployed RPC
availability cannot yet be confirmed. A historical PGRST202/schema-cache error
does not prove that the functions are absent now. If catalog signatures and
grants match but a new worker still fails, inspect its underlying error and
the API schema exposure/cache and credential project/role. Do not rerun 002.

## Vercel Production variables

Open the existing project's Settings > Environment Variables. Check the
**Production** target, then redeploy production after adding/changing values.
Public variables must also be included at build time.

| Variable | Required value/purpose | Current evidence |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | `https://lmrfzlbwzdmfgyfglukj.supabase.co` | Correct URL observed in live browser bundle; dashboard entry unverified |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Public anon/publishable key for the same project | An anon key observed in live bundle and accepted by Auth settings API; dashboard entry unverified |
| `SUPABASE_SERVICE_ROLE_KEY` | Server key for that project; never public | Presence, role, project and storage access unverified |
| `CLIPS_STORAGE_BUCKET` | Name of existing private MP4 bucket, matching Actions variable | Unverified; defaults to `clips`, so omission is valid only if that is the correct bucket |
| `WORKER_GITHUB_TOKEN` | Server-only fine-grained token described above | Presence and permission unverified |
| `WORKER_GITHUB_REPOSITORY` | `Blessingautomates/ai-clipper-ui` | Unverified |
| `WORKER_GITHUB_REF` | `main` | Unverified; omission uses `main` |

No variable is proven missing from Vercel. Five server variables are
unverified; two public variables have live configuration evidence. `SUPABASE_URL`
and AI/transcription credentials are used by the Actions worker, and are not
required by the frontend. No Vercel administrator session/token is available
here to inspect its dashboard configuration directly.

## Storage, authentication, and continuation

1. Confirm the existing bucket is private, accepts `video/mp4`, and has a usable
   upload limit. Inspect the existing authenticated owner-read policy for
   `storage.objects`: a user must be able to read/sign their own first-folder
   prefix and must not read another owner's objects. The configuration workflow
   verifies bucket metadata but does not verify this policy. Do not create a
   bucket or run the storage migration as part of verification.
2. In Supabase Authentication > URL Configuration, set/verify Site URL
   `https://clipper.toolstackai.xyz` and the allowed redirect
   `https://clipper.toolstackai.xyz/auth/callback`. The public Auth API confirms
   email and Google enabled, signup enabled and email confirmation required;
   it does not reveal these redirect settings or prove sign-in works.
3. Confirm Actions secrets `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` match
   production, and the repository variable `CLIPS_STORAGE_BUCKET` matches
   Vercel. For AI acceptance, confirm a working analysis provider (both
   `LLM_BASE_URL`/`LLM_API_KEY`, plus a compatible `LLM_MODEL`, or AgentRouter)
   and `OPENAI_API_KEY`. Presence alone does not prove provider access.
4. Once access/results are available, the agent will run and review
   `production-config.yml`, compare the RPC metadata, then enable `worker.yml`
   and dispatch one controlled run with `max_jobs=1`. Enabling also resumes its
   five-minute schedule. A run with an empty queue establishes queue access,
   but does not prove video processing.
5. Complete authenticated acceptance with a short MP4 you own: upload, queue,
   completed job, playback and download. Repeat with an owned direct video URL,
   verify AI/transcription if configured, and check access with a second account.
   Use an operator-supplied test login through a secure local session, or perform
   these browser steps manually and return job IDs, run URLs and results.

Current HTTP checks: home/login 200; anonymous uploads/generate/jobs 401.
These establish deployed routes and anonymous rejection only. Production
deployment remains incomplete until authenticated processing and access checks
pass. Share configuration confirmations, SQL results, run URLs and job IDs;
never share tokens, passwords or signed storage URLs in chat.
