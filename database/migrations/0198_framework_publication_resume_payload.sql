BEGIN;

-- The first claim needs the previous release plan to validate retained objects.
-- After sealing, the current plan already contains that proof. Repeating both
-- plans can exceed the Data API's 1 MiB response limit after acquiring a lease.
-- Keep the existing authorization, lease and source/build proof unchanged.
DO $compact_publication_resume$
DECLARE
  target regprocedure := 'app.claim_framework_publication(uuid,uuid)'::regprocedure;
  definition text;
  before_security jsonb;
  after_security jsonb;
  start_anchor text := '''previous_release_plan'', (SELECT prior.plan FROM app.framework_publication_jobs prior';
  end_anchor text := 'ORDER BY prior.updated_at DESC LIMIT 1), ''plan'', j.plan';
BEGIN
  SELECT pg_get_functiondef(target), jsonb_build_object(
    'owner', p.proowner, 'acl', p.proacl, 'definer', p.prosecdef,
    'config', p.proconfig, 'volatility', p.provolatile,
    'strict', p.proisstrict, 'parallel', p.proparallel, 'leakproof', p.proleakproof
  ) INTO definition, before_security FROM pg_proc p WHERE p.oid = target;
  IF (length(definition) - length(replace(definition, start_anchor, ''))) / length(start_anchor) <> 1
    OR (length(definition) - length(replace(definition, end_anchor, ''))) / length(end_anchor) <> 1
  THEN
    RAISE EXCEPTION 'Unexpected publication claim; resume payload was not changed';
  END IF;
  definition := replace(definition, start_anchor,
    '''previous_release_plan'', CASE WHEN j.plan IS NULL THEN (SELECT prior.plan FROM app.framework_publication_jobs prior');
  definition := replace(definition, end_anchor,
    'ORDER BY prior.updated_at DESC LIMIT 1) ELSE NULL END, ''plan'', j.plan');
  EXECUTE definition;
  SELECT jsonb_build_object(
    'owner', p.proowner, 'acl', p.proacl, 'definer', p.prosecdef,
    'config', p.proconfig, 'volatility', p.provolatile,
    'strict', p.proisstrict, 'parallel', p.proparallel, 'leakproof', p.proleakproof
  ) INTO after_security FROM pg_proc p WHERE p.oid = target;
  IF before_security IS DISTINCT FROM after_security THEN
    RAISE EXCEPTION 'Publication claim security changed';
  END IF;
END;
$compact_publication_resume$;

COMMIT;
