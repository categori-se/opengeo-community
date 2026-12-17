BEGIN;

-- Read/lock only. The operator still owns readiness, activation and reservations.
CREATE FUNCTION app.shared_ingest_admission(p_lock boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app SET row_security = off AS $$
DECLARE
  control app.worker_runtime_control%ROWTYPE;
  config jsonb;
  active_window jsonb;
  key text;
  seconds integer;
  cleanup integer;
  daily_limit integer;
  total_limit integer;
  today date := (clock_timestamp() AT TIME ZONE 'UTC')::date;
BEGIN
  IF p_lock IS NULL THEN
    RETURN jsonb_build_object('ready',false,'reason','runtime_not_configured');
  END IF;
  IF p_lock THEN
    SELECT * INTO control FROM app.worker_runtime_control WHERE singleton FOR UPDATE;
  ELSE
    SELECT * INTO control FROM app.worker_runtime_control WHERE singleton;
  END IF;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ready',false,'reason','runtime_not_ready');
  END IF;
  config := control.configuration;
  IF config->'enabled' IS DISTINCT FROM 'true'::jsonb THEN
    RETURN jsonb_build_object('ready',false,'reason','runtime_disabled');
  END IF;
  -- Like pmtilesV2Ready, this is revoked before stopping/rebinding the triggers.
  -- Enabled alone does not establish that the shared workload can be serviced.
  IF config->'sharedIngestionReady' IS DISTINCT FROM 'true'::jsonb THEN
    RETURN jsonb_build_object('ready',false,'reason','runtime_not_ready');
  END IF;
  FOREACH key IN ARRAY ARRAY['windowSeconds','cleanupSeconds','dailyWindows','totalWindows'] LOOP
    IF jsonb_typeof(config->key) IS DISTINCT FROM 'number'
      OR COALESCE(config->>key,'') !~ '^[0-9]{1,4}$' THEN
      RETURN jsonb_build_object('ready',false,'reason','runtime_limits_invalid');
    END IF;
  END LOOP;
  seconds := (config->>'windowSeconds')::integer;
  cleanup := (config->>'cleanupSeconds')::integer;
  daily_limit := (config->>'dailyWindows')::integer;
  total_limit := (config->>'totalWindows')::integer;
  IF seconds NOT BETWEEN 300 AND 3600 OR cleanup NOT BETWEEN 300 AND 1800
    OR daily_limit NOT BETWEEN 1 AND 8 OR total_limit NOT BETWEEN 1 AND 1000
    OR COALESCE(config->>'scopeHash','') !~ '^[0-9a-f]{64}$'
    OR COALESCE(config->>'endpointHash','') !~ '^[0-9a-f]{64}$'
    OR COALESCE(config->>'workerHash','') !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('ready',false,'reason','runtime_limits_invalid');
  END IF;
  active_window := control.window_state;
  IF active_window IS NOT NULL THEN
    IF active_window->>'phase' NOT IN ('endpoints','worker','processing')
      OR active_window->>'phase' IS NULL
      OR active_window->>'outcome' IS NOT NULL
      OR jsonb_typeof(active_window->'deadline') IS DISTINCT FROM 'number'
      OR COALESCE(active_window->>'deadline','') !~ '^[0-9]{1,12}$' THEN
      RETURN jsonb_build_object('ready',false,'reason','runtime_window_unavailable');
    END IF;
    IF (active_window->>'deadline')::bigint <= floor(extract(epoch FROM clock_timestamp())) THEN
      RETURN jsonb_build_object('ready',false,'reason','runtime_window_unavailable');
    END IF;
    IF active_window->>'worker_hash' IS DISTINCT FROM config->>'workerHash'
      OR active_window->>'endpoint_hash' IS DISTINCT FROM config->>'endpointHash' THEN
      RETURN jsonb_build_object('ready',false,'reason','runtime_binding_changed');
    END IF;
    -- These counters already include this window's reservation. No new start is needed.
    RETURN jsonb_build_object('ready',true,'reason','ready');
  END IF;
  IF control.total_windows >= total_limit
    OR (control.budget_day=today AND control.starts_today>=daily_limit) THEN
    RETURN jsonb_build_object('ready',false,'reason','runtime_budget_exhausted');
  END IF;
  RETURN jsonb_build_object('ready',true,'reason','ready');
END; $$;

REVOKE ALL ON FUNCTION app.shared_ingest_admission(boolean)
  FROM PUBLIC, opengeo_worker, opengeo_connector, opengeo_observable_coordinator;
GRANT EXECUTE ON FUNCTION app.shared_ingest_admission(boolean) TO opengeo_runtime;
COMMENT ON FUNCTION app.shared_ingest_admission(boolean) IS
  'Shared ingest admission only; returns readiness/status, never configuration or secrets. The API locks the existing singleton immediately before new ingest records, after completed-upload idempotence. No activation, reservation or counter/configuration writes. sharedIngestionReady is operator-attested and revoked before disabling/rebinding shared triggers.';
COMMIT;
