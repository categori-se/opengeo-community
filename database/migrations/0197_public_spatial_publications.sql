BEGIN;

CREATE TABLE app.public_spatial_publications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES app.organizations(id),
  project_id uuid NOT NULL,
  service_id uuid NOT NULL,
  binding_id uuid NOT NULL,
  wms_service_id uuid NOT NULL,
  created_by uuid NOT NULL REFERENCES app.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  disabled_by uuid REFERENCES app.users(id),
  disabled_at timestamptz,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, service_id, binding_id)
    REFERENCES app.spatial_service_collections (organization_id, service_id, id),
  FOREIGN KEY (organization_id, wms_service_id)
    REFERENCES app.public_wms_services (organization_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES app.projects (organization_id, id),
  CHECK ((disabled_by IS NULL AND disabled_at IS NULL)
    OR (disabled_by IS NOT NULL AND disabled_at IS NOT NULL AND disabled_at >= created_at))
);
CREATE UNIQUE INDEX public_spatial_publications_one_active_binding
  ON app.public_spatial_publications (organization_id, binding_id) WHERE disabled_at IS NULL;

CREATE FUNCTION app.enforce_public_spatial_publication()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.id,NEW.organization_id,NEW.project_id,NEW.service_id,NEW.binding_id,
        NEW.wms_service_id,NEW.created_by,NEW.created_at) IS DISTINCT FROM
       (OLD.id,OLD.organization_id,OLD.project_id,OLD.service_id,OLD.binding_id,
        OLD.wms_service_id,OLD.created_by,OLD.created_at)
      OR OLD.disabled_at IS NOT NULL OR NEW.disabled_at IS NULL
      OR NEW.disabled_by IS DISTINCT FROM app.current_user_id()
    THEN RAISE EXCEPTION 'public spatial publication is immutable except one-way actor-bound disable';
    END IF;
  ELSE
    IF NEW.created_by IS DISTINCT FROM app.current_user_id()
      OR NEW.disabled_by IS NOT NULL OR NEW.disabled_at IS NOT NULL
    THEN RAISE EXCEPTION 'public spatial publication creator mismatch'; END IF;
    PERFORM 1 FROM app.spatial_service_collections binding
    JOIN app.spatial_services service ON service.organization_id=binding.organization_id
      AND service.project_id=binding.project_id AND service.id=binding.service_id
    JOIN app.governed_resources resource ON resource.organization_id=binding.organization_id
      AND resource.project_id=binding.project_id AND resource.id=binding.resource_id
    JOIN app.public_wms_services public_wms ON public_wms.organization_id=binding.organization_id
      AND public_wms.project_id=binding.project_id AND public_wms.id=NEW.wms_service_id
    JOIN app.wms_layer_publications wms ON wms.organization_id=binding.organization_id
      AND wms.project_id=binding.project_id AND wms.resource_id=binding.resource_id
      AND wms.default_profile_id=binding.default_profile_id AND wms.withdrawn_at IS NULL
    WHERE binding.organization_id=NEW.organization_id AND binding.project_id=NEW.project_id
      AND binding.service_id=NEW.service_id AND binding.id=NEW.binding_id
      AND binding.withdrawn_at IS NULL AND service.disabled_at IS NULL
      AND public_wms.disabled_at IS NULL AND resource.state='published'
      AND resource.visibility='public';
    IF NOT FOUND THEN RAISE EXCEPTION 'public spatial publication requires active public bindings'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER public_spatial_publications_validate
  BEFORE INSERT OR UPDATE ON app.public_spatial_publications
  FOR EACH ROW EXECUTE FUNCTION app.enforce_public_spatial_publication();
ALTER TABLE app.public_spatial_publications ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.public_spatial_publications FORCE ROW LEVEL SECURITY;
CREATE POLICY public_spatial_publications_tenant_isolation ON app.public_spatial_publications
  USING (organization_id=app.current_organization_id())
  WITH CHECK (organization_id=app.current_organization_id());
GRANT SELECT,INSERT,UPDATE ON app.public_spatial_publications TO opengeo_runtime;
REVOKE DELETE ON app.public_spatial_publications FROM opengeo_runtime;
REVOKE ALL ON app.public_spatial_publications FROM opengeo_worker;
REVOKE EXECUTE ON FUNCTION app.enforce_public_spatial_publication()
  FROM PUBLIC,opengeo_runtime,opengeo_worker;
COMMENT ON TABLE app.public_spatial_publications IS
  'Deliberate revocable anonymous feature/image handoff for one sealed spatial-service binding; public WMS grants alone never grant feature access.';
COMMIT;
