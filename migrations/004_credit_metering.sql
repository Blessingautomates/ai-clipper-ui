BEGIN;

ALTER TABLE public.clip_jobs
  ADD COLUMN framing text NOT NULL DEFAULT 'original' CHECK (framing IN ('original', 'vertical')),
  ADD COLUMN source_duration_ms integer,
  ADD COLUMN credits_held integer,
  ADD CONSTRAINT clip_jobs_metering_check CHECK (
    (source_duration_ms IS NULL AND credits_held IS NULL) OR
    (source_duration_ms IS NOT NULL AND credits_held IS NOT NULL
      AND source_duration_ms BETWEEN 1 AND 1800000
      AND credits_held = (source_duration_ms + 59999) / 60000)
  );

CREATE TABLE public.user_balances (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  credits_remaining integer NOT NULL CHECK (credits_remaining >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.credit_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  job_id uuid REFERENCES public.clip_jobs(id) ON DELETE SET NULL,
  delta_credits integer NOT NULL,
  reason text NOT NULL,
  reference_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, reason, reference_id),
  CHECK ((reason IN ('initial_grant', 'job_refund') AND delta_credits > 0)
    OR (reason = 'job_hold' AND delta_credits < 0)
    OR (reason = 'admin_adjustment' AND delta_credits <> 0))
);
CREATE INDEX credit_ledger_job_id_idx ON public.credit_ledger (job_id) WHERE job_id IS NOT NULL;

ALTER TABLE public.user_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.credit_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_balances, public.credit_ledger FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.user_balances, public.credit_ledger TO authenticated, service_role;
CREATE POLICY user_balances_select_own ON public.user_balances FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);
CREATE POLICY credit_ledger_select_own ON public.credit_ledger FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

CREATE FUNCTION public.initialize_credit_balance(p_user_id uuid)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog
AS $$
DECLARE
  starter_credits constant integer := 30;
  remaining integer;
BEGIN
  INSERT INTO public.user_balances (user_id, credits_remaining) VALUES (p_user_id, starter_credits)
    ON CONFLICT (user_id) DO NOTHING;
  IF FOUND THEN
    INSERT INTO public.credit_ledger (user_id, delta_credits, reason, reference_id)
      VALUES (p_user_id, starter_credits, 'initial_grant', p_user_id);
  END IF;
  SELECT b.credits_remaining INTO STRICT remaining FROM public.user_balances b WHERE b.user_id = p_user_id;
  RETURN remaining;
END;
$$;

CREATE FUNCTION public.get_credit_balance()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE account uuid := auth.uid();
BEGIN
  IF account IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;
  RETURN public.initialize_credit_balance(account);
END;
$$;

-- Intake records the source for verification. Only the worker can attest to its duration.
CREATE FUNCTION public.queue_credit_job(p_video_url text, p_framing text)
RETURNS SETOF public.clip_jobs LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE account uuid := auth.uid();
BEGIN
  IF account IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;
  IF p_video_url IS NULL OR p_video_url !~* '^https?://' OR char_length(p_video_url) > 4096
    OR p_framing IS NULL OR p_framing NOT IN ('original', 'vertical') THEN
    RAISE EXCEPTION 'Invalid video source or framing' USING ERRCODE = '22023';
  END IF;
  IF public.initialize_credit_balance(account) = 0 THEN
    RAISE EXCEPTION 'No credits remaining' USING ERRCODE = 'PT402';
  END IF;
  RETURN QUERY INSERT INTO public.clip_jobs (user_id, video_url, framing)
    VALUES (account, p_video_url, p_framing) RETURNING *;
END;
$$;

CREATE FUNCTION public.hold_job_credits(p_job_id uuid, p_attempt integer, p_duration_ms integer)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  job public.clip_jobs;
  required_credits integer;
BEGIN
  IF p_duration_ms IS NULL OR p_duration_ms NOT BETWEEN 1 AND 1800000 THEN
    RAISE EXCEPTION 'Invalid video duration' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO job FROM public.clip_jobs
    WHERE id = p_job_id AND status = 'processing' AND attempts = p_attempt FOR UPDATE;
  IF NOT FOUND THEN RETURN 'stale'; END IF;
  required_credits := (p_duration_ms + 59999) / 60000;
  IF job.credits_held IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public.credit_ledger
      WHERE user_id = job.user_id AND reason = 'job_refund' AND reference_id = job.id) THEN
      RETURN 'refunded';
    END IF;
    IF job.credits_held <> required_credits THEN RETURN 'source_changed'; END IF;
    RETURN 'held';
  END IF;

  PERFORM public.initialize_credit_balance(job.user_id);
  UPDATE public.user_balances SET credits_remaining = credits_remaining - required_credits, updated_at = now()
    WHERE user_id = job.user_id AND credits_remaining >= required_credits;
  IF NOT FOUND THEN RETURN 'insufficient'; END IF;

  INSERT INTO public.credit_ledger (user_id, job_id, delta_credits, reason, reference_id)
    VALUES (job.user_id, job.id, -required_credits, 'job_hold', job.id);
  UPDATE public.clip_jobs SET source_duration_ms = p_duration_ms, credits_held = required_credits
    WHERE id = job.id;
  RETURN 'held';
END;
$$;

CREATE FUNCTION public.refund_failed_job_credits()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
  INSERT INTO public.credit_ledger (user_id, job_id, delta_credits, reason, reference_id)
    VALUES (NEW.user_id, NEW.id, NEW.credits_held, 'job_refund', NEW.id)
    ON CONFLICT (user_id, reason, reference_id) DO NOTHING;
  IF FOUND THEN
    UPDATE public.user_balances SET credits_remaining = credits_remaining + NEW.credits_held, updated_at = now()
      WHERE user_id = NEW.user_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing balance for failed job'; END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- Covers both explicit worker failures and terminal stale-job recovery.
CREATE TRIGGER refund_failed_job_credits AFTER UPDATE OF status ON public.clip_jobs
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status = 'failed' AND NEW.credits_held IS NOT NULL)
  EXECUTE FUNCTION public.refund_failed_job_credits();

DROP POLICY clip_jobs_insert_own ON public.clip_jobs;
REVOKE INSERT (user_id, video_url) ON public.clip_jobs FROM authenticated;
REVOKE ALL ON FUNCTION public.initialize_credit_balance(uuid), public.get_credit_balance(),
  public.queue_credit_job(text, text), public.hold_job_credits(uuid, integer, integer),
  public.refund_failed_job_credits() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_credit_balance(), public.queue_credit_job(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.hold_job_credits(uuid, integer, integer) TO service_role;

COMMIT;
