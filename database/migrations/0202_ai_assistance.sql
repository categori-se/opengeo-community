BEGIN;

-- Credentials live in Secrets Manager. These tables contain opaque references
-- and actor-owned workflow records, never provider keys or authorization tokens.
CREATE TABLE app.ai_connections (
  organization_id uuid PRIMARY KEY REFERENCES app.organizations(id),
  revision integer NOT NULL CHECK (revision > 0),
  settings jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object'),
  secret_reference text NOT NULL,
  secret_version_id uuid NOT NULL,
  updated_by uuid NOT NULL REFERENCES app.users(id),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE app.ai_runs (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES app.organizations(id),
  user_id uuid NOT NULL REFERENCES app.users(id),
  project_id uuid NOT NULL,
  request_hash text NOT NULL CHECK (length(request_hash) = 64),
  request jsonb NOT NULL,
  context jsonb NOT NULL,
  evidence jsonb NOT NULL,
  connection_revision integer NOT NULL,
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued','running','succeeded','failed','cancelled')),
  result jsonb,
  error_code text,
  progress jsonb NOT NULL DEFAULT '[]'::jsonb,
  applied jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at timestamptz,
  deadline timestamptz,
  finished_at timestamptz,
  FOREIGN KEY (organization_id,project_id)
    REFERENCES app.projects(organization_id,id)
);
CREATE INDEX ai_runs_account_budget ON app.ai_runs(organization_id,created_at);
CREATE INDEX ai_runs_actor_history ON app.ai_runs(organization_id,user_id,created_at DESC);
ALTER TABLE app.ai_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ai_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_connections_read ON app.ai_connections FOR SELECT USING (
  organization_id=app.current_organization_id() AND EXISTS (
    SELECT 1 FROM app.organization_memberships m
    WHERE m.organization_id=app.current_organization_id() AND m.user_id=app.current_user_id()
  )
);
CREATE POLICY ai_connections_write ON app.ai_connections FOR ALL USING (
  organization_id=app.current_organization_id() AND EXISTS (
    SELECT 1 FROM app.organization_memberships m
    WHERE m.organization_id=app.current_organization_id()
      AND m.user_id=app.current_user_id() AND m.role='admin'
  )
) WITH CHECK (
  organization_id=app.current_organization_id() AND updated_by=app.current_user_id() AND EXISTS (
    SELECT 1 FROM app.organization_memberships m
    WHERE m.organization_id=app.current_organization_id()
      AND m.user_id=app.current_user_id() AND m.role='admin'
  )
);
CREATE POLICY ai_runs_actor ON app.ai_runs USING (
  organization_id=app.current_organization_id() AND user_id=app.current_user_id()
  AND EXISTS (SELECT 1 FROM app.organization_memberships m
    WHERE m.organization_id=app.current_organization_id() AND m.user_id=app.current_user_id())
  AND EXISTS (SELECT 1 FROM app.projects p WHERE p.id=project_id
    AND p.organization_id=app.current_organization_id())
);
GRANT SELECT,INSERT,UPDATE ON app.ai_connections,app.ai_runs TO opengeo_runtime;

-- The caller cannot read other actors' runs. This narrowly scoped reservation
-- counts them without exposing their content. The caller holds the same lock
-- until its run INSERT commits, so concurrent actors cannot overspend the cap.
CREATE FUNCTION app.reserve_ai_run(target_org uuid, requested_limit integer)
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
    AND created_at>=date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
    < allowed_limit;
END $$;
REVOKE ALL ON FUNCTION app.reserve_ai_run(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.reserve_ai_run(uuid,integer) TO opengeo_runtime;

COMMIT;
