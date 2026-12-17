BEGIN;

-- RDS Data API binds Python int as bigint. The API's bounded ordinal reaches
-- this overload; all tenant, actor, creator and receipt checks remain in the
-- existing integer helper. Do not alter the already-recorded 0199 migration.
CREATE FUNCTION app.observable_original_asset_pin(
 p_org uuid,p_project uuid,p_actor uuid,p_session uuid,p_ordinal bigint
) RETURNS jsonb LANGUAGE sql VOLATILE STRICT SECURITY INVOKER
SET search_path=pg_catalog,app AS $$
 SELECT CASE WHEN p_ordinal BETWEEN 0 AND 99999
  THEN app.observable_original_asset_pin(p_org,p_project,p_actor,p_session,p_ordinal::integer)
  ELSE NULL::jsonb END;
$$;

REVOKE ALL ON FUNCTION app.observable_original_asset_pin(uuid,uuid,uuid,uuid,bigint)
 FROM PUBLIC,opengeo_worker,opengeo_connector,opengeo_observable_coordinator,
 opengeo_framework_publisher;
GRANT EXECUTE ON FUNCTION app.observable_original_asset_pin(uuid,uuid,uuid,uuid,bigint)
 TO opengeo_runtime;

COMMIT;
