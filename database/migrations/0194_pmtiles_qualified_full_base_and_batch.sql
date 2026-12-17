BEGIN;

-- Both profiles retain their exact native-base provenance. A full-base worker
-- must also be independently qualified for PMTiles; a matching version alone
-- does not make the full and small distributions interchangeable.
DO $$ DECLARE original text; updated text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO STRICT original FROM pg_constraint
    WHERE conrelid='app.processing_execution_receipts'::regclass
      AND conname='processing_execution_receipt_software_bounded';
  updated := replace(original,
    quote_literal('ghcr.io/osgeo/gdal:ubuntu-small-3.13.1@sha256:836d1646ff9ab30d7db947c7b9690de55f34c2fd7cc5af6086a0854ccb378f59') || '::text',
    'ANY (ARRAY[' || quote_literal('ghcr.io/osgeo/gdal:ubuntu-small-3.13.1@sha256:836d1646ff9ab30d7db947c7b9690de55f34c2fd7cc5af6086a0854ccb378f59') || '::text,' ||
      quote_literal('ghcr.io/osgeo/gdal:ubuntu-full-3.13.1@sha256:aff1d5515aa0e9b50be34ab11d6c0c2cfabc23cdcb7a2e0bc5748101eedb3e4a') || '::text])');
  IF updated=original THEN RAISE EXCEPTION 'PMTiles receipt native-base predicate changed'; END IF;
  ALTER TABLE app.processing_execution_receipts DROP CONSTRAINT processing_execution_receipt_software_bounded;
  EXECUTE 'ALTER TABLE app.processing_execution_receipts ADD CONSTRAINT processing_execution_receipt_software_bounded ' || updated;

  original := pg_get_functiondef('app.complete_pmtiles_derivative_with_options(uuid,uuid,jsonb,jsonb)'::regprocedure);
  updated := replace(original,
    'v_software->>''workerBaseImage'' IS DISTINCT FROM ''ghcr.io/osgeo/gdal:ubuntu-small-3.13.1@sha256:836d1646ff9ab30d7db947c7b9690de55f34c2fd7cc5af6086a0854ccb378f59''',
    'COALESCE(v_software->>''workerBaseImage'','''') NOT IN (''ghcr.io/osgeo/gdal:ubuntu-small-3.13.1@sha256:836d1646ff9ab30d7db947c7b9690de55f34c2fd7cc5af6086a0854ccb378f59'',''ghcr.io/osgeo/gdal:ubuntu-full-3.13.1@sha256:aff1d5515aa0e9b50be34ab11d6c0c2cfabc23cdcb7a2e0bc5748101eedb3e4a'')');
  IF updated=original THEN RAISE EXCEPTION 'PMTiles completion native-base predicate changed'; END IF;
  EXECUTE updated;
END; $$;

-- Private validator for operator-owned configuration. Missing fields retain the
-- original single-job policy; a larger batch requires every exact version ID.
CREATE FUNCTION app.pmtiles_v2_batch_limit(p_config jsonb)
RETURNS integer LANGUAGE plpgsql IMMUTABLE
SET search_path=pg_catalog,app AS $$
DECLARE maximum integer := 1; versions jsonb; unique_versions integer;
BEGIN
  IF p_config ? 'pmtilesMaxJobs' THEN
    IF jsonb_typeof(p_config->'pmtilesMaxJobs') IS DISTINCT FROM 'number'
      OR COALESCE(p_config->>'pmtilesMaxJobs','') !~ '^[0-9]{1,2}$'
    THEN RAISE EXCEPTION 'invalid PMTiles batch configuration'; END IF;
    maximum := (p_config->>'pmtilesMaxJobs')::integer;
  END IF;
  IF maximum NOT BETWEEN 1 AND 11 THEN RAISE EXCEPTION 'invalid PMTiles batch configuration'; END IF;
  versions := p_config->'pmtilesVersionAllowlist';
  IF maximum > 1 OR p_config ? 'pmtilesVersionAllowlist' THEN
    IF jsonb_typeof(versions) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'invalid PMTiles version allowlist'; END IF;
    IF jsonb_array_length(versions) <> maximum OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(versions) value
      WHERE jsonb_typeof(value) IS DISTINCT FROM 'string'
        OR (value#>>'{}') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ) THEN RAISE EXCEPTION 'invalid PMTiles version allowlist'; END IF;
    SELECT count(DISTINCT value#>>'{}') INTO unique_versions FROM jsonb_array_elements(versions) value;
    IF unique_versions <> maximum THEN RAISE EXCEPTION 'duplicate PMTiles version allowlist'; END IF;
  END IF;
  RETURN maximum;
END; $$;
REVOKE ALL ON FUNCTION app.pmtiles_v2_batch_limit(jsonb) FROM PUBLIC,opengeo_runtime,opengeo_worker;

DO $$ DECLARE original text; updated text;
BEGIN
  original := pg_get_functiondef('app.pmtiles_v2_admission(text,text,boolean)'::regprocedure);
  updated := replace(original,
    'key text; seconds integer; cleanup integer; daily_limit integer; total_limit integer;',
    'key text; seconds integer; cleanup integer; daily_limit integer; total_limit integer; maximum_jobs integer;');
  updated := replace(updated,
    'IF EXISTS(SELECT 1 FROM app.pmtiles_derivative_jobs
    WHERE conversion_options IS NOT NULL AND state IN (''queued'',''running''))',
    'BEGIN
    maximum_jobs := app.pmtiles_v2_batch_limit(config);
  EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object(''ready'',false,''reason'',''runtime_limits_invalid'');
  END;
  IF (SELECT count(*) FROM app.pmtiles_derivative_jobs
    WHERE conversion_options IS NOT NULL AND state IN (''queued'',''running'')) >= maximum_jobs');
  IF updated=original OR position('maximum_jobs := app.pmtiles_v2_batch_limit(config)' IN updated)=0
    THEN RAISE EXCEPTION 'PMTiles batch admission predicate changed'; END IF;
  EXECUTE updated;
END; $$;

-- The INSERT guard shares the singleton lock with API admission and controller
-- claims. Runtime cannot bypass the batch allowlist with a direct job INSERT.
CREATE FUNCTION app.enforce_pmtiles_v2_batch_insert()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,app SET row_security=off AS $$
DECLARE config jsonb; maximum integer; admission jsonb;
BEGIN
  IF NEW.conversion_options IS NULL THEN RETURN NEW; END IF;
  SELECT configuration INTO STRICT config FROM app.worker_runtime_control WHERE singleton FOR UPDATE;
  maximum := app.pmtiles_v2_batch_limit(config);
  IF maximum = 1 AND NOT (config ? 'pmtilesVersionAllowlist') THEN RETURN NEW; END IF;
  IF NOT (config->'pmtilesVersionAllowlist' ? NEW.dataset_version_id::text) THEN
    RAISE EXCEPTION 'PMTiles version is outside the reviewed batch';
  END IF;
  admission := app.pmtiles_v2_admission(NEW.worker_image_digest,config->>'pmtilesQueueUrl',true);
  IF admission->'ready' IS DISTINCT FROM 'true'::jsonb THEN RAISE EXCEPTION 'PMTiles batch is not ready'; END IF;
  IF EXISTS(SELECT 1 FROM app.pmtiles_derivative_jobs
    WHERE dataset_version_id=NEW.dataset_version_id AND conversion_options IS NOT NULL)
    THEN RAISE EXCEPTION 'PMTiles batch version already has a job'; END IF;
  RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION app.enforce_pmtiles_v2_batch_insert() FROM PUBLIC,opengeo_runtime,opengeo_worker;
CREATE TRIGGER aa_pmtiles_v2_batch_insert BEFORE INSERT ON app.pmtiles_derivative_jobs
  FOR EACH ROW EXECUTE FUNCTION app.enforce_pmtiles_v2_batch_insert();

-- A pending batch or owned window seals configuration. An operator may revoke
-- readiness or disable processing, but cannot rebind versions, image, queues,
-- hashes, time limits or budget caps until the pending work/window is resolved.
CREATE FUNCTION app.seal_pmtiles_v2_batch_configuration()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,app SET row_security=off AS $$
DECLARE old_maximum integer; new_maximum integer;
BEGIN
  old_maximum := app.pmtiles_v2_batch_limit(OLD.configuration);
  new_maximum := app.pmtiles_v2_batch_limit(NEW.configuration);
  IF old_maximum > 1 OR new_maximum > 1
    OR OLD.configuration ? 'pmtilesVersionAllowlist'
    OR NEW.configuration ? 'pmtilesVersionAllowlist' THEN
    IF OLD.window_state IS NOT NULL OR EXISTS(SELECT 1 FROM app.pmtiles_derivative_jobs
      WHERE conversion_options IS NOT NULL AND state IN ('queued','running')) THEN
      IF (NEW.configuration - ARRAY['enabled','pmtilesV2Ready']) IS DISTINCT FROM
          (OLD.configuration - ARRAY['enabled','pmtilesV2Ready'])
        OR (OLD.configuration->'enabled' IS DISTINCT FROM 'true'::jsonb
          AND NEW.configuration->'enabled'='true'::jsonb)
        OR (OLD.configuration->'pmtilesV2Ready' IS DISTINCT FROM 'true'::jsonb
          AND NEW.configuration->'pmtilesV2Ready'='true'::jsonb)
      THEN RAISE EXCEPTION 'PMTiles batch configuration is sealed'; END IF;
    END IF;
  END IF;
  RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION app.seal_pmtiles_v2_batch_configuration() FROM PUBLIC,opengeo_runtime,opengeo_worker;
CREATE TRIGGER pmtiles_v2_batch_configuration BEFORE UPDATE OF configuration ON app.worker_runtime_control
  FOR EACH ROW EXECUTE FUNCTION app.seal_pmtiles_v2_batch_configuration();

COMMENT ON FUNCTION app.pmtiles_v2_admission(text,text,boolean) IS
  'Default one new job per operator-ready window. Optional operator-only pmtilesMaxJobs1..11 requires an exact unique version allowlist; singleton-locked insertion enforces the reviewed batch. No counter reset or window/time/lease relaxation.';
COMMIT;
