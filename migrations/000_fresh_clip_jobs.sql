-- FRESH PROJECTS ONLY: create the baseline required by migration 002.
-- Run 000, then 002, then (if storage is unconfigured) 003 in Supabase SQL Editor.
-- Existing deployments must use their audited migration procedure instead.
BEGIN;
DO $$
BEGIN
  IF to_regclass('public.clip_jobs') IS NOT NULL THEN
    RAISE EXCEPTION 'Fresh bootstrap refuses an existing clip_jobs table';
  END IF;
END;
$$;
CREATE TABLE public.clip_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  video_url text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  clips jsonb NOT NULL DEFAULT '[]'::jsonb,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.clip_jobs ENABLE ROW LEVEL SECURITY;
-- Closed until 002 installs the owner policies and limited column grants.
REVOKE ALL ON public.clip_jobs FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
