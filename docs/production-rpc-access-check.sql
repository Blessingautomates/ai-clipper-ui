-- Run only in the existing production project's Supabase SQL Editor.
-- Catalog reads only: does not invoke queue functions, inspect job rows,
-- change schema/grants, reload caches, or perform a backup.
BEGIN READ ONLY;

-- Include other schemas and overloads so a name/signature mismatch is visible.
SELECT
  n.nspname AS function_schema,
  p.proname AS function_name,
  pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity_arguments,
  pg_catalog.pg_get_function_arguments(p.oid) AS arguments_and_defaults,
  pg_catalog.pg_get_function_result(p.oid) AS return_type,
  p.prokind AS routine_kind,
  CASE p.provolatile
    WHEN 'v' THEN 'volatile' WHEN 's' THEN 'stable' ELSE 'immutable'
  END AS volatility,
  p.prosecdef AS security_definer,
  p.proconfig AS function_settings,
  pg_catalog.has_schema_privilege('service_role', n.oid, 'USAGE')
    AS service_role_schema_usage,
  pg_catalog.has_function_privilege('service_role', p.oid, 'EXECUTE')
    AS service_role_execute,
  pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')
    AS anon_execute,
  pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE')
    AS authenticated_execute
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE p.proname IN ('reap_stale_jobs', 'claim_job')
ORDER BY n.nspname, p.proname, identity_arguments;

WITH expected(signature) AS (
  VALUES ('public.reap_stale_jobs(interval,integer)'), ('public.claim_job()')
)
SELECT signature,
  pg_catalog.to_regprocedure(signature) IS NOT NULL AS exists
FROM expected
ORDER BY signature;

ROLLBACK;
