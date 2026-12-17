BEGIN;

-- Reuse actor-owned workflow storage and its existing RLS. Intake never needs
-- an ai_connections row, secret reference, model key, map or study geometry.
COMMENT ON TABLE app.ai_runs IS
  'Actor-owned assistant and deterministic source_intake workflows; request.workflow_kind distinguishes contracts.';

CREATE FUNCTION app.reserve_source_intake_run(target_org uuid, target_library uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
BEGIN
  IF target_org IS DISTINCT FROM app.current_organization_id() OR NOT EXISTS (
    SELECT 1 FROM app.organization_memberships WHERE organization_id=target_org
      AND user_id=app.current_user_id() AND role IN ('admin','member')
  ) OR NOT EXISTS (
    SELECT 1 FROM app.projects WHERE organization_id=target_org AND id=target_library
      AND ((app.effective_project_role(id))::text IN ('owner','editor') OR EXISTS (
        SELECT 1 FROM app.organization_memberships WHERE organization_id=target_org
          AND user_id=app.current_user_id() AND role='admin'))
  ) THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('source-intake-budget:'||target_org::text,0));
  RETURN (SELECT count(*) FROM app.ai_runs WHERE organization_id=target_org
    AND request->>'workflow_kind'='source_intake'
    AND created_at>=date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') < 40;
END $$;
REVOKE ALL ON FUNCTION app.reserve_source_intake_run(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.reserve_source_intake_run(uuid,uuid) TO opengeo_runtime;

-- Independent deterministic workflows must not consume a model connection cap.
CREATE OR REPLACE FUNCTION app.reserve_ai_run(target_org uuid, requested_limit integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE allowed_limit integer;
BEGIN
  IF target_org<>app.current_organization_id() OR NOT EXISTS (
    SELECT 1 FROM app.organization_memberships WHERE organization_id=target_org
      AND user_id=app.current_user_id() AND role IN ('admin','member')
  ) THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('ai-budget:'||target_org::text,0));
  SELECT (settings->'limits'->>'max_runs_per_day')::integer INTO allowed_limit
    FROM app.ai_connections WHERE organization_id=target_org
      AND (settings->>'enabled')::boolean;
  IF allowed_limit IS NULL OR requested_limit<>allowed_limit THEN RETURN false; END IF;
  RETURN (SELECT count(*) FROM app.ai_runs WHERE organization_id=target_org
    AND request->>'workflow_kind' IS DISTINCT FROM 'source_intake'
    AND created_at>=date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
    < allowed_limit;
END $$;

COMMIT;
