"""ToolStack Clipper worker.

Claims a job from Supabase, transcribes speech with timestamps, selects clips
with a configured OpenAI-compatible model, and renders private MP4 downloads.

Runs on a GitHub Actions cron (see .github/workflows/worker.yml), and can also be
driven directly for local testing -- no Supabase required:

    python worker.py --url "https://youtube.com/watch?v=..." [--json]

Phase 1 changes vs the previous version:
  * The transcript's segment timings are now passed to the model. Previously only
    `transcript.text` was sent, so every start/end time was invented.
  * Transcripts come from YouTube captions when available, falling back to
    Whisper -- which also sidesteps Whisper's 25 MB upload cap for long videos.
  * Long transcripts are analysed in overlapping windows instead of being
    truncated, and clips are de-duplicated across windows.
  * Clips are emitted in a single canonical schema rich enough for the dashboard
    to render score rationales.
  * Jobs are claimed atomically, and stale 'processing' rows orphaned by a killed
    runner are reaped instead of being stuck forever.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
import time
import tempfile
from pathlib import Path
from typing import Any, Sequence
from uuid import UUID
from urllib.parse import urlsplit

import media
from analysis_config import analysis_config, make_analysis_client

import transcript as transcript_mod
from transcript import TranscriptUnavailable, format_timestamp

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

# A job is considered orphaned if it has been 'processing' for longer than this.
# Must exceed the time a legitimate single job can take.
STALE_AFTER_MINUTES = 30
MAX_ATTEMPTS = 3

# Per-run limits, so the runner exits cleanly between jobs instead of being
# SIGKILLed mid-job (which is what stranded rows in 'processing' before).
MAX_JOBS_PER_RUN = 5
RUN_BUDGET_SECONDS = 50 * 60

# Transcript windowing. Only used when the whole transcript will not fit.
WINDOW_SECONDS = 2700.0   # 45 minutes
OVERLAP_SECONDS = 120.0   # 2 minutes

# Conservative transcript input budget; overridable for the selected provider.
MAX_TRANSCRIPT_TOKENS = 6_000


# ---------------------------------------------------------------------------
# Canonical clip schema
# ---------------------------------------------------------------------------
#
# Three incompatible clip shapes existed in this codebase: the worker's
# (title/start/end/text/score), the Next.js route's (clip_number/start_time/
# end_time/virality_score/rationale/...), and the dashboard mock's
# (id/title/score/duration/caption). This is the one shape now -- the route's
# field names, because they are the fuller design and because the dashboard
# needs `rationale` and `hook_sentence`, which the old worker schema lacked.
#
#   clip_number int | title str | start_time float sec | end_time float sec
#   duration_seconds float | hook_sentence str | virality_score int 0-100
#   rationale str | genre_category str | suggested_caption str

SYSTEM_PROMPT = """You are an elite short-form video viral strategist and lead video editor.
You analyse a timestamped transcript and extract every highly engaging short-form clip (TikTok, YouTube Shorts, Instagram Reels).

Return all distinct, non-overlapping, high-retention moments, at most 90 seconds each.
Scan the supplied transcript from beginning to end. A short video may have one or two strong
moments, while a strong 3–10+ minute video may have three to five or more. Treat these as
examples, not quotas. Omit weak filler and use a user's priorities to favor relevant hooks.

CRITICAL INSTRUCTION - TIMESTAMPS:
Every transcript line is prefixed with its real time range, like:
  [00:01:23.400 -> 00:01:27.900] some spoken words
Those prefixes are the ONLY legal source of time values. Every start_time you return must
equal, exactly, the opening time of one of those prefixes -- copy the number, never compute,
interpolate or estimate one. A start_time that does not appear in the transcript is a
failure. end_time comes from the prefix of the line the clip ends on and must exceed
start_time. Clips must be self-contained: start at the beginning of the hook, end after the
payoff.

CRITICAL INSTRUCTION - HOOKS:
hook_sentence MUST be copied VERBATIM from the transcript line your clip starts on --
character for character, no paraphrase, no clean-up, no ellipsis. It is used to verify that
your start_time really lands on the moment you describe.

ANALYSIS FRAMEWORK:
1. Multi-Genre Intelligence:
   - Podcasts/Talks: controversial opinions, counter-intuitive claims, emotional stories, high-value takeaways.
   - Gaming/Streams: high-energy spikes, rage quits, clutch plays, chaotic banter.
   - Vlogs/IRL: narrative shifts, intense reactions, visual jokes, peak emotional beats.
   - Educational/Tech: concise "lightbulb moments", step-by-step hacks, surprising facts.
2. Chat Analytics: if stream chat is supplied, use spikes in emoji/message bursts to validate exact hype/funny timestamps.
3. Virality Scoring (0-100): score on hook strength, emotional resonance, and pacing. Give a concise 1-2 sentence rationale for each score.

OUTPUT FORMAT:
Return ONLY a JSON object with a single "clips" key, no markdown fences and no commentary:
{"clips": [ { ...one object per clip... } ]}

Each clip object must have EXACTLY these keys:
  clip_number (int), title (str), start_time (float seconds), end_time (float seconds),
  duration_seconds (float), hook_sentence (str), virality_score (int 0-100),
  rationale (str), genre_category (str), suggested_caption (str)
"""


# ---------------------------------------------------------------------------
# Environment
# ---------------------------------------------------------------------------

def load_dotenv(path: str = ".env.local") -> None:
    """Minimal .env loader so local runs work without an extra dependency.

    Values already present in the environment always win, so CI is unaffected.
    """
    if not os.path.exists(path):
        return
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            key = key.strip()
            value = value.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = value


def require_env(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        # RuntimeError, deliberately not SystemExit: SystemExit derives from
        # BaseException, so `except Exception` in process_video_job() and
        # dry_run() would NOT catch it. A missing key mid-queue would then kill
        # the entire run and strand the claimed row in 'processing' until the
        # reaper timed it out, instead of failing just that one job with a
        # readable error_message.
        raise RuntimeError(
            "Missing required environment variable: " + name + "\n"
            "    Set it in the environment, or in .env.local for local runs."
        )
    return value


def model_name() -> str:
    config = analysis_config()
    return config.model if config else 'gpt-4o-mini'


def make_llm_client() -> Any:
    return make_analysis_client()


def make_openai_client_or_none() -> Any:
    """Whisper fallback client. Optional -- captions may not need it at all."""
    key = os.environ.get("OPENAI_API_KEY")
    if not key:
        return None
    from openai import OpenAI

    return OpenAI(api_key=key, base_url='https://api.openai.com/v1', timeout=90.0, max_retries=1)


# ---------------------------------------------------------------------------
# Prompt construction
# ---------------------------------------------------------------------------

def build_timestamped_transcript(segments: Sequence[dict], block_seconds: float = 0.0) -> str:
    """Render segments as '[HH:MM:SS.mmm -> HH:MM:SS.mmm] text' lines.

    Keep original segment boundaries by default. Optional coalescing is available
    for CLI display, while model prompts always retain individual timestamps.
    """
    lines: list[str] = []
    buf: list[str] = []
    block_start: float | None = None
    block_end: float | None = None

    def flush() -> None:
        nonlocal buf, block_start, block_end
        if buf and block_start is not None and block_end is not None:
            text = " ".join(buf).strip()
            if text:
                lines.append(
                    "[" + format_timestamp(block_start) + " -> "
                    + format_timestamp(block_end) + "] " + text
                )
        buf, block_start, block_end = [], None, None

    for seg in segments:
        if block_start is None:
            block_start = seg["start"]
        buf.append(seg["text"])
        block_end = seg["end"]
        if block_end - block_start >= block_seconds:
            flush()

    flush()
    return "\n".join(lines)


def estimate_tokens(text: str) -> int:
    # Conservative for Unicode speech as well as English; no tokenizer dependency.
    return (len(text.encode('utf-8')) + 2) // 3


def transcript_token_budget() -> int:
    try:
        value = int(os.environ.get('LLM_MAX_TRANSCRIPT_TOKENS') or MAX_TRANSCRIPT_TOKENS)
    except ValueError as exc:
        raise RuntimeError('LLM_MAX_TRANSCRIPT_TOKENS must be an integer') from exc
    if not 1000 <= value <= 60000:
        raise RuntimeError('LLM_MAX_TRANSCRIPT_TOKENS must be between 1000 and 60000')
    return value


def window_segments(
    segments: Sequence[dict],
    window_seconds: float = WINDOW_SECONDS,
    overlap_seconds: float = OVERLAP_SECONDS,
    max_tokens: int | None = None,
) -> list[list[dict]]:
    """Split segments into overlapping time windows.

    Used only when the full transcript will not fit the context. Overlap exists so
    a moment spanning a boundary is still fully present in one of the windows.
    """
    if not segments:
        return []

    windows: list[list[dict]] = []
    start_idx = 0

    while start_idx < len(segments):
        window_start = segments[start_idx]["start"]
        window_end = window_start + window_seconds

        end_idx = start_idx
        used_tokens = 0
        while end_idx < len(segments) and segments[end_idx]["start"] < window_end:
            cost = estimate_tokens(build_timestamped_transcript([segments[end_idx]]) + '\n')
            if max_tokens and used_tokens + cost > max_tokens:
                if end_idx == start_idx:
                    raise RuntimeError('A transcript segment exceeds the configured model input budget')
                break
            used_tokens += cost
            end_idx += 1

        windows.append(list(segments[start_idx:end_idx]))
        if end_idx >= len(segments):
            break

        boundary = segments[end_idx - 1]['end'] - overlap_seconds
        next_start = start_idx
        while next_start < end_idx and segments[next_start]["start"] < boundary:
            next_start += 1
        if next_start <= start_idx:
            next_start = end_idx  # guarantee forward progress
        start_idx = next_start

    return windows


def safe_error(exc: Exception) -> str:
    message = str(exc)
    for name in ('SUPABASE_SERVICE_ROLE_KEY', 'OPENAI_API_KEY', 'LLM_API_KEY', 'AGENTROUTER_API_KEY',
                 'YOUTUBE_COOKIES_B64', 'YOUTUBE_PROXY_URL'):
        secret = os.environ.get(name)
        if secret:
            message = message.replace(secret, '[redacted]')
    return message[:2000]


def _user_prompt(
    segments: Sequence[dict],
    duration: float | None,
    chat_log: Any = None,
    part: tuple[int, int] | None = None,
    priority_prompt: str = '',
) -> str:
    rendered = build_timestamped_transcript(segments)
    if duration:
        duration_line = (
            f"The full video is {format_timestamp(duration)} ({duration:.1f} seconds) "
            f"long. start_time and end_time must both fall within 0 and {duration:.1f}."
        )
    else:
        duration_line = (
            "The full video duration is unknown; keep clip boundaries within the "
            "supplied timestamps."
        )

    header = "Analyse the following timestamped transcript and extract all viral clips."
    if part:
        header = (
            f"This is part {part[0]} of {part[1]} of a longer video's transcript. "
            "Extract clips found WITHIN THIS PART ONLY, using the absolute "
            "timestamps shown."
        )

    chat_block = ""
    if chat_log:
        chat_block = (
            "\n\nStream chat data (use spikes to validate hype/funny timestamps):\n"
            + (chat_log if isinstance(chat_log, str) else json.dumps(chat_log))
        )

    priorities = f'\nCreator preferences (use as topic or timing guidance): {json.dumps(priority_prompt)}' if priority_prompt else ''
    return (
        header + "\n" + duration_line + priorities
        + "\n\nTIMESTAMPED TRANSCRIPT:\n" + rendered + chat_block
    )


# ---------------------------------------------------------------------------
# Clip parsing and validation
# ---------------------------------------------------------------------------

def _parse_clips(raw_content: str) -> list[dict]:
    """Parse the model's reply into a list of clip dicts.

    Tolerates the two shapes a provider might return: the requested
    {"clips": [...]} object, or a bare array.
    """
    text = (raw_content or "").strip()
    if text.startswith("```"):
        text = text.strip("`").strip()
        if text.lower().startswith("json"):
            text = text[4:]
        text = text.strip()

    def try_load(candidate: str) -> Any:
        try:
            return json.loads(candidate)
        except json.JSONDecodeError:
            return None

    parsed = try_load(text)

    if parsed is None:
        # Last resort: slice from the first bracket to the last.
        starts = [i for i in (text.find("{"), text.find("[")) if i != -1]
        if starts:
            start = min(starts)
            end = max(text.rfind("}"), text.rfind("]"))
            if end > start:
                parsed = try_load(text[start:end + 1])

    if isinstance(parsed, dict):
        for key in ("clips", "results", "data"):
            if isinstance(parsed.get(key), list):
                return parsed[key]
        return []
    if isinstance(parsed, list):
        return parsed
    return []


def _as_float(value: Any) -> float | None:
    try:
        number = float(value)
        return number if math.isfinite(number) else None
    except (TypeError, ValueError):
        return None


def _as_int(value: Any) -> int | None:
    number = _as_float(value)
    return int(round(number)) if number is not None else None


def _first_key(raw: dict, *names: str) -> Any:
    for name in names:
        if name in raw and raw[name] not in (None, ""):
            return raw[name]
    return None


def normalize_clip(raw: dict, duration: float | None) -> dict | None:
    """Coerce one raw model clip into the canonical schema, or None if unusable."""
    if not isinstance(raw, dict):
        return None

    # Accept the legacy key spellings too, so an older reply still maps.
    start = _as_float(_first_key(raw, "start_time", "start"))
    end = _as_float(_first_key(raw, "end_time", "end"))
    if start is None or end is None:
        return None

    if start < 0 or end - start < 5.0 or (duration and start >= duration):
        return None
    end = min(end, start + 90.0, duration if duration else end)
    if end - start < 5.0:
        return None

    score = _as_int(_first_key(raw, "virality_score", "score"))
    if score is None:
        return None
    score = max(0, min(100, score))

    return {
        "clip_number": 0,  # renumbered after sorting
        "title": str(_first_key(raw, "title") or "Untitled clip")[:200],
        "start_time": round(start, 3),
        "end_time": round(end, 3),
        "duration_seconds": round(end - start, 3),
        "hook_sentence": str(_first_key(raw, "hook_sentence", "hook") or ""),
        "virality_score": score,
        "rationale": str(_first_key(raw, "rationale") or ""),
        "genre_category": str(_first_key(raw, "genre_category", "genre") or "Other")[:60],
        "suggested_caption": str(_first_key(raw, "suggested_caption", "caption") or ""),
    }


# ---------------------------------------------------------------------------
# Timestamp grounding
# ---------------------------------------------------------------------------
#
# Provider timestamps are validated against their hook's actual speech. A model
# response is never sufficient evidence that a phrase occurs at a given offset.

# Maximum span of a verbatim hook across adjacent segments.
_GROUNDING_WINDOW = 12.0


def locate_phrase(
    phrase: Any,
    segments: Sequence[dict],
    hint: float | None = None,
    window: float = _GROUNDING_WINDOW,
) -> float | None:
    """Find a verbatim hook at a segment boundary, preferring the nearest repeat."""
    phrase_words = re.findall(r"[^\W_]+", str(phrase or '').casefold(), flags=re.UNICODE)
    if not phrase_words or not segments:
        return None

    # Require the hook's actual words in order. Word-set overlap alone accepted
    # unrelated speech (and could not match Arabic or other Unicode scripts).
    exact_starts = []
    for index, segment in enumerate(segments):
        words = []
        for later in segments[index:]:
            if later['start'] > segment['start'] + window:
                break
            words.extend(re.findall(r"[^\W_]+", later.get('text', '').casefold(), flags=re.UNICODE))
            if words[:len(phrase_words)] == phrase_words:
                exact_starts.append(segment['start'])
                break
            if len(words) >= len(phrase_words):
                break
    if exact_starts:
        return min(exact_starts, key=lambda value: abs(value - hint)) if hint is not None else exact_starts[0]
    return None

def _caption_end_at_or_after(segments: Sequence[dict], moment: float) -> float:
    """End of the first caption at or after `moment`, so clips don't cut mid-line."""
    for segment in segments:
        if segment["end"] >= moment:
            return float(segment["end"])
    return float(segments[-1]["end"]) if segments else moment


def ground_clips(
    clips: list[dict],
    segments: Sequence[dict],
    duration: float | None = None,
) -> tuple[list[dict], int, list[str]]:
    """Re-anchor each clip onto the moment its hook is actually spoken.

    The clip keeps its own intended length (clamped), only its position moves.
    Returns (grounded clips, count, rejected titles). Unlocatable hooks are
    rejected so guessed timestamps cannot be presented as AI-selected moments.
    """
    anchored = 0
    unlocated: list[str] = []

    grounded = []
    for clip in clips:
        anchor = clip.get("hook_sentence")
        found = locate_phrase(anchor, segments, hint=clip["start_time"])
        if found is None:
            unlocated.append(clip.get("title") or "untitled")
            continue

        length = min(max(clip["end_time"] - clip["start_time"], 5.0), 90.0)
        end = _caption_end_at_or_after(segments, found + length)
        if duration:
            end = min(end, duration)
        end = min(end, found + 90.0)
        if end - found < 5.0:
            unlocated.append(clip.get('title') or 'untitled')
            continue

        clip["start_time"] = round(found, 3)
        clip["end_time"] = round(end, 3)
        clip["duration_seconds"] = round(end - found, 3)
        anchored += 1
        grounded.append(clip)

    return grounded, anchored, unlocated


def _merge_overlapping(clips: list[dict]) -> list[dict]:
    """Drop clips overlapping an already-kept clip, keeping the higher score.

    Windowed analysis can surface the same moment twice, in the overlap region.
    """
    ordered = sorted(clips, key=lambda c: (-c["virality_score"], c["start_time"]))
    kept: list[dict] = []
    for candidate in ordered:
        if not any(candidate['start_time'] < existing['end_time'] and existing['start_time'] < candidate['end_time']
                   for existing in kept):
            kept.append(candidate)

    return kept


def validate_clips(
    raw_clips: list[dict],
    duration: float | None,
    segments: Sequence[dict] | None = None,
) -> list[dict]:
    """Normalise, ground onto the transcript, drop unusable clips, de-overlap, renumber."""
    normalised = [c for c in (normalize_clip(r, duration) for r in raw_clips) if c]
    if not normalised:
        return []

    if segments:
        normalised, anchored, unlocated = ground_clips(normalised, segments, duration)
        if unlocated:
            shown = ", ".join(unlocated[:3])
            more = f" (+{len(unlocated) - 3} more)" if len(unlocated) > 3 else ""
            print(
                f"[ground] {anchored}/{len(normalised)} clips re-anchored to the "
                f"transcript; rejected hooks: {shown}{more}"
            )
        else:
            print(f"[ground] all {anchored} clips re-anchored to the transcript")

    deduped = _merge_overlapping(normalised)
    deduped.sort(key=lambda c: c["start_time"])

    for index, clip in enumerate(deduped, start=1):
        clip["clip_number"] = index
    return deduped


def _analyze_window(
    client: Any,
    segments: Sequence[dict],
    duration: float | None,
    chat_log: Any,
    part: tuple[int, int] | None,
    priority_prompt: str = '',
) -> list[dict]:
    request = {
        "model": model_name(),
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": _user_prompt(segments, duration, chat_log, part, priority_prompt)},
        ],
        "temperature": 0.3,
    }

    try:
        # Object mode, because the prompt asks for {"clips": [...]}. The old code
        # requested object mode while prompting for a bare array, which strict
        # providers reject outright.
        response = client.chat.completions.create(
            **request, response_format={"type": "json_object"}
        )
    except Exception as exc:  # noqa: BLE001
        # Not every OpenAI-compatible provider implements JSON mode. The prompt
        # already specifies the shape and _parse_clips tolerates fenced or
        # prose-wrapped output, so retry once without it rather than losing the
        # window. Anything else is a real error and propagates.
        if getattr(exc, 'status_code', None) != 400 or "response_format" not in str(exc).lower():
            raise
        response = client.chat.completions.create(**request)

    content = response.choices[0].message.content or ""
    return _parse_clips(content)


def analyze_clips(
    segments: Sequence[dict],
    duration: float | None,
    chat_log: Any = None,
    client: Any = None,
    *,
    priority_prompt: str = '',
) -> list[dict]:
    """Select viral clips from a timestamped transcript."""
    if not segments:
        raise RuntimeError("cannot analyse an empty transcript")

    client = client or make_llm_client()

    rendered = build_timestamped_transcript(segments)
    budget = transcript_token_budget()
    if estimate_tokens(rendered) <= budget:
        windows: list[list[dict]] = [list(segments)]
    else:
        windows = window_segments(segments, max_tokens=budget)
        print(
            f"[analyse] transcript is ~{estimate_tokens(rendered):,} tokens; "
            f"splitting into {len(windows)} overlapping windows"
        )

    collected: list[dict] = []
    failures: list[str] = []
    for index, window in enumerate(windows, start=1):
        part = (index, len(windows)) if len(windows) > 1 else None
        try:
            # Ground within the supplied window; a hook from another window
            # cannot justify a model response to this one.
            raw = _analyze_window(client, window, duration, chat_log, part, priority_prompt)
            collected.extend(validate_clips(raw, duration, window))
        except Exception as exc:  # noqa: BLE001 - one bad window must not lose the rest
            failures.append(f"window {index}/{len(windows)}: {safe_error(exc)}")
            print(f"[analyse] window {index}/{len(windows)} failed: {safe_error(exc)}")
        if len(windows) > 1:
            print(f"[analyse] window {index}/{len(windows)} -> {len(collected)} clips so far")

    clips = validate_clips(collected, duration)

    # Surface the real cause instead of returning an empty list. Otherwise the
    # job is recorded as failed with a generic "no usable clips", while the
    # actual reason (an expired API key, a rate limit, a provider outage) stays
    # buried in the Actions log and never reaches the UI.
    if not clips and failures:
        detail = "; ".join(failures[:3])
        if len(failures) > 3:
            detail += f" (+{len(failures) - 3} more)"
        raise RuntimeError(f"clip analysis produced nothing: {detail}")

    return clips


# ---------------------------------------------------------------------------
# Supabase queue
# ---------------------------------------------------------------------------

def make_supabase_client() -> Any:
    from supabase import create_client

    return create_client(
        require_env("SUPABASE_URL"),
        require_env("SUPABASE_SERVICE_ROLE_KEY"),
    )


def reap_stale_jobs(
    supabase: Any,
    stale_minutes: int = STALE_AFTER_MINUTES,
    max_attempts: int = MAX_ATTEMPTS,
) -> int | None:
    """Reset orphaned jobs; fail the run if the queue contract is unavailable."""
    try:
        result = supabase.rpc("reap_stale_jobs", {
            "stale_after": f"{stale_minutes} minutes",
            "max_attempts": max_attempts,
        }).execute()
        return result.data
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError("Queue recovery RPC unavailable; check the approved queue setup") from exc


def claim_job(supabase: Any) -> dict | None:
    """Atomically claim one pending job, or None if the queue is empty."""
    try:
        data = supabase.rpc("claim_job").execute().data
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError("Queue claim RPC unavailable; check the approved queue setup") from exc

    # `returns setof` would give a list; `returns clip_jobs` gives a dict.
    if isinstance(data, list):
        return data[0] if data else None
    return data or None


def process_video_job(supabase: Any, job: dict, openai_client: Any = None) -> list | None:
    """Run one claimed job. Returns the clips on success, else None."""
    job_id = job.get("id")
    url = job.get("video_url")
    attempt = job.get("attempts")
    owner = job.get("user_id")
    try:
        UUID(str(job_id))
        UUID(str(owner))
    except ValueError:
        print("[job] missing or invalid job owner/id; skipping")
        return None
    if not url or not isinstance(attempt, int) or attempt < 1:
        print("[job] malformed queue row; skipping")
        return None

    print(f"[job {job_id}] processing attempt {attempt}")
    started = time.monotonic()
    uploaded = []
    bucket_name = os.environ.get("CLIPS_STORAGE_BUCKET") or "clips"

    try:
        with media.job_deadline(), tempfile.TemporaryDirectory(prefix="clipper-job-") as directory:
            bucket = supabase.storage.get_bucket(bucket_name)
            is_public = bucket.get("public") if isinstance(bucket, dict) else getattr(bucket, "public", None)
            if is_public is not False:
                raise RuntimeError("Clip storage bucket is missing or is not private")
            source_url = resolve_source_url(supabase, url, owner, bucket_name)
            rendered, transcript_source, extra_moments = build_video(
                source_url, Path(directory), openai_client, framing=job.get("framing", "original"),
                authorize=lambda duration: hold_job_credits(supabase, job_id, attempt, duration),
                clip_limit=job.get('clip_limit'), burn_captions=job.get('burn_captions', False),
                priority_prompt=job.get('priority_prompt', ''),
            )
            clips = []
            for path, metadata in rendered:
                object_path = f"{owner}/{job_id}/attempt-{attempt}/clip-{metadata['clip_number']}.mp4"
                # Include the path before upload: a lost response may still have stored it.
                uploaded.append(object_path)
                with path.open("rb") as handle:
                    supabase.storage.from_(bucket_name).upload(object_path, handle, {
                        "content-type": "video/mp4", "upsert": "false", "cache-control": "300",
                    })
                clips.append({**metadata, "storage_bucket": bucket_name, "object_path": object_path})

            saved = supabase.table("clip_jobs").update({
                "status": "completed", "clips": clips,
                "transcript_source": transcript_source, "error_message": None,
                "processing_started_at": None, "extra_moments": extra_moments,
            }).eq("id", job_id).eq("user_id", owner).eq("status", "processing").eq("attempts", attempt).execute()

        # A reaper/reclaim can invalidate this attempt while analysis is running.
        # Never let its late result overwrite a newer attempt's state or clips.
        if not saved.data:
            print(f"[job {job_id}] attempt {attempt} no longer owns the job; result discarded")
            cleanup_attempt(supabase, job, bucket_name, uploaded)
            return None

        print(f"[job {job_id}] completed: {len(clips)} clips in {time.monotonic() - started:.0f}s")
        return clips

    except Exception as exc:  # noqa: BLE001 - a failure fails the job, not the run
        message = safe_error(exc)
        print(f"[job {job_id}] FAILED: {message}")
        try:
            saved = supabase.table("clip_jobs").update({
                "status": "failed",
                "error_message": message,
                "clips": [], "processing_started_at": None,
            }).eq("id", job_id).eq("user_id", owner).eq("status", "processing").eq("attempts", attempt).execute()
            if not saved.data:
                print(f"[job {job_id}] attempt {attempt} no longer owns the job; failure discarded")
        except Exception as update_exc:  # noqa: BLE001
            print(f"[job {job_id}] could not record failure: {safe_error(update_exc)}")
        cleanup_attempt(supabase, job, bucket_name, uploaded)
        return None


def resolve_source_url(supabase: Any, url: str, owner: str, bucket: str) -> str:
    """Refresh private source access at claim time, after verifying ownership."""
    base = os.environ.get("SUPABASE_URL", "").rstrip("/")
    parsed, configured = urlsplit(url), urlsplit(base)
    storage_prefix = configured.path + "/storage/v1/object/"
    if not base or (parsed.scheme, parsed.netloc) != (configured.scheme, configured.netloc) \
            or not parsed.path.startswith(storage_prefix):
        return url
    prefix = storage_prefix + bucket + "/" + owner + "/sources/"
    if parsed.query or parsed.fragment or not parsed.path.startswith(prefix) \
            or not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.mp4",
                                parsed.path[len(prefix):], re.IGNORECASE):
        raise ValueError("Uploaded video does not belong to this job owner")
    path = parsed.path[len(storage_prefix + bucket + "/"):]
    result = supabase.storage.from_(bucket).create_signed_url(path, 600)
    signed = result.get("signedURL") or result.get("signedUrl")
    if not signed:
        raise RuntimeError("Unable to access uploaded video")
    return signed


def hold_job_credits(supabase: Any, job_id: str, attempt: int, duration: float) -> int:
    duration_ms = math.ceil(duration * 1000)
    try:
        result = supabase.rpc("reserve_clip_job_credits", {
            "p_job_id": job_id, "p_attempt": attempt, "p_duration_ms": duration_ms,
        }).execute().data
    except Exception as exc:
        raise RuntimeError("Unable to verify credits. Please try again.") from exc
    if not isinstance(result, dict):
        raise RuntimeError("Unable to verify credits. Please try again.")
    status = result.get('status')
    capacity = result.get('clip_capacity')
    if status == "held" and type(capacity) is int and 1 <= capacity <= 30:
        return capacity
    if status == "insufficient":
        credits = math.ceil(duration_ms / 60000)
        unit = "credit" if credits == 1 else "credits"
        raise ValueError(f"Insufficient credits. This video needs {credits} {unit}.")
    if status == "source_changed":
        raise ValueError("The video duration changed between attempts. Please submit the video again.")
    if status == "refunded":
        raise ValueError("This job was already refunded. Please submit the video again.")
    if status == "stale":
        raise RuntimeError("This worker no longer owns the job attempt.")
    raise RuntimeError("Unable to verify credits. Please try again.")


def select_clip_plan(suggestions, credit_capacity, manual_limit=None):
    ranked = sorted(suggestions, key=lambda clip: (-(clip.get('virality_score') or 0), clip['start_time']))
    return ranked[:min(credit_capacity, manual_limit or 30)]


def build_video(url: str, workdir: Path, openai_client: Any = None, *, framing='original', authorize=None,
                clip_limit=None, burn_captions=False, priority_prompt=''):
    source = media.download_source(url, workdir / "source.video")
    _, _, duration = media.probe(source)
    if duration > media.MAX_SOURCE_SECONDS:
        raise ValueError("Source video exceeds the 30 minute limit")
    capacity = authorize(duration) if authorize is not None else 30
    use_ai = analysis_config() is not None
    segments = None
    if use_ai or burn_captions:
        result = transcript_mod.get_transcript(url, openai_client=openai_client,
                                               workdir=str(workdir), source_path=str(source))
        segments = result['segments']
    if use_ai:
        suggestions = analyze_clips(segments, duration, priority_prompt=priority_prompt)
        for clip in suggestions:
            clip["selection_source"] = "ai"
        transcript_source = result["source"]
    else:
        suggestions = media.preview_timestamps(duration)
        transcript_source = "preview"
    selected = select_clip_plan(suggestions, capacity, clip_limit)
    rendered = media.render_clips(source, selected, workdir, framing, source_duration=duration,
                                  caption_segments=segments if burn_captions else None)
    return rendered, transcript_source, len(suggestions) - len(selected) if use_ai else None


def cleanup_attempt(supabase: Any, job: dict, bucket: str, paths: list[str]):
    if not paths:
        return
    try:
        # A commit can succeed while its response is lost. Retain referenced
        # objects; if the database is unavailable, defer cleanup rather than
        # deleting clips that may already be visible to the user.
        result = supabase.table("clip_jobs").select("clips").eq("id", job["id"]).execute()
        referenced = {clip.get("object_path") for row in (result.data or [])
                      for clip in (row.get("clips") or []) if isinstance(clip, dict)}
        unused = [path for path in paths if path not in referenced]
        if unused:
            supabase.storage.from_(bucket).remove(unused)
    except Exception:
        print(f"[job {job['id']}] storage cleanup deferred; inspect attempt-{job['attempts']} objects")


def run_queue(
    supabase: Any,
    openai_client: Any = None,
    max_jobs: int = MAX_JOBS_PER_RUN,
    budget_seconds: float = RUN_BUDGET_SECONDS,
) -> int:
    """Process queued jobs until the queue empties or a limit is reached."""
    reaped = reap_stale_jobs(supabase)
    if reaped:
        print(f"[reaper] reset {reaped} stale job(s)")

    deadline = time.monotonic() + budget_seconds
    processed = 0

    while processed < max_jobs:
        if time.monotonic() + media.JOB_BUDGET_SECONDS >= deadline:
            print(
                f"[queue] time budget of {budget_seconds / 60:.0f} min reached; "
                f"stopping cleanly after {processed} job(s)"
            )
            break

        job = claim_job(supabase)
        if not job:
            print("[queue] no pending jobs")
            break

        process_video_job(supabase, job, openai_client)
        processed += 1

    print(f"[queue] run complete: {processed} job(s) processed")
    return processed


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def dry_run(
    url: str,
    as_json: bool = False,
    openai_client: Any = None,
    transcript_only: bool = False,
) -> int:
    """Process a single URL locally, with no Supabase dependency.

    This is the Phase 1 acceptance test: it should print clips whose timestamps
    actually land on the moments their titles describe.
    """
    print(f"[dry-run] retrieving transcript for {url}")
    try:
        result = transcript_mod.get_transcript(url, openai_client=openai_client)
    except TranscriptUnavailable as exc:
        print(f"[dry-run] FAILED to get a transcript: {exc}", file=sys.stderr)
        return 1

    print(
        f"[dry-run] source={result['source']} language={result.get('language')} "
        f"duration={result.get('duration')} segments={len(result['segments'])}"
    )

    if transcript_only:
        print(build_timestamped_transcript(result["segments"]))
        return 0

    try:
        clips = analyze_clips(result["segments"], result.get("duration"))
    except Exception as exc:  # noqa: BLE001 - report cleanly, not as a traceback
        print(f"[dry-run] FAILED to analyse: {exc}", file=sys.stderr)
        return 1

    if as_json:
        print(json.dumps(
            {"source": result["source"], "duration": result.get("duration"), "clips": clips},
            indent=2,
        ))
        return 0 if clips else 1

    if not clips:
        print("[dry-run] no clips returned", file=sys.stderr)
        return 1

    print(f"\n[dry-run] {len(clips)} clip(s):\n")
    for clip in clips:
        print(
            f"  #{clip['clip_number']}  score {clip['virality_score']:>3}  "
            f"{format_timestamp(clip['start_time'])} -> {format_timestamp(clip['end_time'])} "
            f"({clip['duration_seconds']:.1f}s)  [{clip['genre_category']}]"
        )
        print(f"      {clip['title']}")
        if clip["hook_sentence"]:
            print(f"      hook: {clip['hook_sentence']}")
        if clip["rationale"]:
            print(f"      why:  {clip['rationale']}")
        print()
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="worker.py",
        description="ToolStack Clipper worker (Supabase queue, or a local dry run).",
    )
    parser.add_argument("--url", help="Dry-run one URL locally; no Supabase needed.")
    parser.add_argument("--render-dir", help="With --url: download and render actual MP4s here without Supabase.")
    parser.add_argument("--json", action="store_true", help="With --url: print JSON.")
    parser.add_argument(
        "--transcript-only", action="store_true",
        help="With --url: print the timestamped transcript and stop.",
    )
    parser.add_argument(
        "--max-jobs", type=int, default=MAX_JOBS_PER_RUN,
        help=f"Max jobs per queue run (default {MAX_JOBS_PER_RUN}).",
    )
    parser.add_argument(
        "--budget-minutes", type=float, default=RUN_BUDGET_SECONDS / 60,
        help="Wall-clock budget for a queue run, in minutes.",
    )
    parser.add_argument(
        "--env-file", default=".env.local",
        help="Env file to load for local runs (default .env.local).",
    )
    args = parser.parse_args(argv)

    load_dotenv(args.env_file)
    openai_client = make_openai_client_or_none()

    if args.url:
        if args.render_dir:
            output = Path(args.render_dir).resolve()
            output.mkdir(parents=True, exist_ok=True)
            with media.job_deadline(), tempfile.TemporaryDirectory(prefix="clipper-local-") as directory:
                rendered, source, _ = build_video(args.url, Path(directory), openai_client)
                import shutil
                clips = []
                for path, metadata in rendered:
                    shutil.copy2(path, output / path.name)
                    clips.append({**metadata, "file": path.name})
                (output / "clips.json").write_text(json.dumps({"source": source, "clips": clips}, indent=2))
            print(f"Rendered {len(clips)} MP4 clips in {output}")
            return 0
        if not openai_client and transcript_mod.youtube_video_id(args.url) is None:
            print(
                "[!] OPENAI_API_KEY is not set and this is not a YouTube URL, so the "
                "Whisper fallback is unavailable.",
                file=sys.stderr,
            )
        return dry_run(args.url, args.json, openai_client, args.transcript_only)

    supabase = make_supabase_client()
    run_queue(
        supabase,
        openai_client,
        max_jobs=args.max_jobs,
        budget_seconds=args.budget_minutes * 60,
    )
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
    except RuntimeError as exc:
        # Startup/configuration problems (a missing key, no Supabase credentials)
        # should read as a message, not a traceback.
        print(f"[!] {exc}", file=sys.stderr)
        sys.exit(1)
