BEGIN;

ALTER TABLE public.clip_jobs
  DROP CONSTRAINT clip_jobs_framing_check,
  ADD CONSTRAINT clip_jobs_framing_check CHECK (framing IN ('original', 'vertical', 'smart_crop', 'blur_backdrop')),
  ADD COLUMN burn_captions boolean NOT NULL DEFAULT false,
  ADD COLUMN clip_limit integer CHECK (clip_limit BETWEEN 1 AND 30),
  ADD COLUMN priority_prompt text NOT NULL DEFAULT '' CHECK (char_length(priority_prompt) <= 500),
  ADD COLUMN clip_credit_capacity integer CHECK (clip_credit_capacity BETWEEN 1 AND 30),
  ADD COLUMN extra_moments integer CHECK (extra_moments >= 0);

CREATE INDEX credit_ledger_user_recent_idx ON public.credit_ledger (user_id, created_at DESC, id DESC);

CREATE FUNCTION public.queue_credit_job(
  p_video_url text, p_framing text, p_burn_captions boolean, p_clip_limit integer, p_priority_prompt text
)
RETURNS SETOF public.clip_jobs LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE job public.clip_jobs;
BEGIN
  -- The existing entry point verifies ownership and the account balance.
  SELECT * INTO STRICT job FROM public.queue_credit_job(p_video_url,
    CASE WHEN p_framing IN ('smart_crop', 'blur_backdrop') THEN 'original' ELSE p_framing END);
  RETURN QUERY UPDATE public.clip_jobs SET framing = p_framing, burn_captions = p_burn_captions,
    clip_limit = p_clip_limit, priority_prompt = p_priority_prompt WHERE id = job.id RETURNING *;
END;
$$;

CREATE FUNCTION public.reserve_clip_job_credits(p_job_id uuid, p_attempt integer, p_duration_ms integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  reservation text;
  capacity integer;
BEGIN
  -- The duration hold locks the job and, on the first hold, the account balance.
  reservation := public.hold_job_credits(p_job_id, p_attempt, p_duration_ms);
  IF reservation <> 'held' THEN RETURN jsonb_build_object('status', reservation); END IF;

  UPDATE public.clip_jobs AS job SET clip_credit_capacity = coalesce(job.clip_credit_capacity,
    least(30, b.credits_remaining::bigint + job.credits_held)::integer)
    FROM public.user_balances AS b WHERE job.id = p_job_id AND b.user_id = job.user_id
    RETURNING job.clip_credit_capacity INTO STRICT capacity;
  RETURN jsonb_build_object('status', reservation, 'clip_capacity', capacity);
END;
$$;

REVOKE ALL ON FUNCTION public.queue_credit_job(text, text, boolean, integer, text),
  public.reserve_clip_job_credits(uuid, integer, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.queue_credit_job(text, text, boolean, integer, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_clip_job_credits(uuid, integer, integer) TO service_role;
GRANT UPDATE (extra_moments) ON public.clip_jobs TO service_role;

COMMIT;
