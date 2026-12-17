BEGIN;

-- Defaults are ordinary governed datasets. Registration is a per-user discovery
-- preference, independent of source authorization and saved Project references.
CREATE TABLE app.catalog_default_templates (
  key text PRIMARY KEY CHECK (key ~ '^[a-z0-9-]{1,80}$'),
  name text NOT NULL,
  description text NOT NULL,
  source_type app.dataset_source_type NOT NULL,
  source_url text NOT NULL CHECK (source_url LIKE 'https://%'),
  configuration jsonb NOT NULL CHECK (jsonb_typeof(configuration) = 'object'),
  license text NOT NULL,
  rights_url text NOT NULL CHECK (rights_url LIKE 'https://%'),
  enabled boolean NOT NULL DEFAULT true
);
CREATE TABLE app.catalog_default_libraries (
  organization_id uuid PRIMARY KEY REFERENCES app.organizations(id),
  project_id uuid NOT NULL,
  FOREIGN KEY (organization_id, project_id) REFERENCES app.projects(organization_id,id)
);
CREATE TABLE app.catalog_default_sources (
  organization_id uuid NOT NULL REFERENCES app.organizations(id),
  key text NOT NULL REFERENCES app.catalog_default_templates(key),
  dataset_id uuid NOT NULL,
  PRIMARY KEY (organization_id,key),
  UNIQUE (organization_id,dataset_id),
  FOREIGN KEY (organization_id,dataset_id) REFERENCES app.datasets(organization_id,id)
);
CREATE TABLE app.catalog_default_registrations (
  organization_id uuid NOT NULL,
  user_id uuid NOT NULL,
  key text NOT NULL REFERENCES app.catalog_default_templates(key),
  dataset_id uuid NOT NULL,
  registered boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id,user_id,key),
  FOREIGN KEY (organization_id,user_id) REFERENCES app.organization_memberships(organization_id,user_id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id,dataset_id) REFERENCES app.datasets(organization_id,id)
);
CREATE INDEX catalog_default_registrations_dataset_idx
  ON app.catalog_default_registrations(organization_id,user_id,dataset_id);

ALTER TABLE app.catalog_default_libraries ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.catalog_default_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.catalog_default_registrations ENABLE ROW LEVEL SECURITY;
CREATE POLICY catalog_default_libraries_scope ON app.catalog_default_libraries
  USING (organization_id=app.current_organization_id());
CREATE POLICY catalog_default_sources_scope ON app.catalog_default_sources
  USING (organization_id=app.current_organization_id());
CREATE POLICY catalog_default_registrations_scope ON app.catalog_default_registrations
  USING (organization_id=app.current_organization_id() AND user_id=app.current_user_id());
GRANT SELECT ON app.catalog_default_templates,app.catalog_default_libraries,
  app.catalog_default_sources,app.catalog_default_registrations TO opengeo_runtime;

CREATE FUNCTION app.initialize_user_catalog_defaults(target_org uuid,target_user uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE
  owner_id uuid; library_id uuid; canonical_id uuid; chosen_id uuid;
  item app.catalog_default_templates%ROWTYPE;
  old_org text:=current_setting('app.organization_id',true);
  old_user text:=current_setting('app.user_id',true);
  is_admin boolean;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('catalog-defaults:'||target_org::text,0));
  PERFORM set_config('app.organization_id',target_org::text,true);
  PERFORM set_config('app.user_id',target_user::text,true);
  IF NOT EXISTS (SELECT 1 FROM app.organization_memberships
                 WHERE organization_id=target_org AND user_id=target_user) THEN
    RAISE EXCEPTION 'organization membership required';
  END IF;
  SELECT user_id INTO owner_id FROM app.organization_memberships
    WHERE organization_id=target_org AND role='admin' ORDER BY created_at,user_id LIMIT 1;
  IF owner_id IS NULL THEN RAISE EXCEPTION 'an account administrator is required'; END IF;
  SELECT role='admin' INTO is_admin FROM app.organization_memberships
    WHERE organization_id=target_org AND user_id=target_user;
  SELECT project_id INTO library_id FROM app.catalog_default_libraries WHERE organization_id=target_org;
  IF library_id IS NULL THEN
    library_id:=gen_random_uuid();
    INSERT INTO app.projects(id,organization_id,name,description,created_by)
      VALUES(library_id,target_org,'Open data','Reviewed open-use references. This is a data library, not a saved map.',owner_id);
    INSERT INTO app.catalog_default_libraries VALUES(target_org,library_id);
    INSERT INTO app.project_memberships(organization_id,project_id,user_id,role)
      VALUES(target_org,library_id,owner_id,'owner') ON CONFLICT DO NOTHING;
  END IF;
  INSERT INTO app.project_memberships(organization_id,project_id,user_id,role)
    VALUES(target_org,library_id,target_user,'viewer') ON CONFLICT DO NOTHING;
  FOR item IN SELECT * FROM app.catalog_default_templates WHERE enabled ORDER BY key LOOP
    SELECT dataset_id INTO canonical_id FROM app.catalog_default_sources
      WHERE organization_id=target_org AND key=item.key;
    IF canonical_id IS NULL THEN
      canonical_id:=gen_random_uuid();
      INSERT INTO app.datasets(id,organization_id,name,description,classification,source_type,format,status,owner_user_id,created_by,updated_by)
        VALUES(canonical_id,target_org,item.name,item.description,'public',item.source_type,
          item.source_type::text::app.dataset_format,'active',owner_id,owner_id,owner_id);
      INSERT INTO app.external_sources(organization_id,dataset_id,source_type,created_by)
        VALUES(target_org,canonical_id,item.source_type,owner_id);
      INSERT INTO app.external_source_revisions(organization_id,dataset_id,version_number,source_url,configuration,change_message,created_by)
        VALUES(target_org,canonical_id,1,item.source_url,item.configuration,'Reviewed open-data default registration',owner_id);
      INSERT INTO app.catalog_default_sources VALUES(target_org,item.key,canonical_id);
      INSERT INTO app.project_datasets(organization_id,project_id,dataset_id,linked_by)
        VALUES(target_org,library_id,canonical_id,owner_id);
    END IF;
    -- Reuse an already accessible exact reference for this user. It is never
    -- granted to another member: the separate library contains reviewed metadata
    -- only, preserving private notes and independent source ownership.
    SELECT d.id INTO chosen_id FROM app.datasets d
      JOIN app.external_sources s ON s.organization_id=d.organization_id AND s.dataset_id=d.id
      JOIN LATERAL (SELECT source_url,configuration FROM app.external_source_revisions r
        WHERE r.organization_id=d.organization_id AND r.dataset_id=d.id
        ORDER BY version_number DESC LIMIT 1) r ON true
      WHERE d.organization_id=target_org AND d.status='active'
        AND s.source_type=item.source_type AND r.source_url=item.source_url AND r.configuration=item.configuration
        AND EXISTS (SELECT 1 FROM app.project_datasets linked WHERE linked.organization_id=target_org AND linked.dataset_id=d.id)
        AND (is_admin OR d.owner_user_id=target_user OR EXISTS (
          SELECT 1 FROM app.dataset_permissions p WHERE p.organization_id=target_org AND p.dataset_id=d.id AND p.user_id=target_user
        ) OR EXISTS (
          SELECT 1 FROM app.project_datasets pd JOIN app.project_memberships pm
            ON pm.organization_id=pd.organization_id AND pm.project_id=pd.project_id
          WHERE pd.organization_id=target_org AND pd.dataset_id=d.id AND pm.user_id=target_user
        ))
      ORDER BY (d.id=canonical_id),d.created_at,d.id LIMIT 1;
    INSERT INTO app.catalog_default_registrations(organization_id,user_id,key,dataset_id)
      VALUES(target_org,target_user,item.key,COALESCE(chosen_id,canonical_id))
      ON CONFLICT (organization_id,user_id,key) DO NOTHING;
  END LOOP;
  PERFORM set_config('app.organization_id',COALESCE(old_org,''),true);
  PERFORM set_config('app.user_id',COALESCE(old_user,''),true);
END $$;
REVOKE ALL ON FUNCTION app.initialize_user_catalog_defaults(uuid,uuid) FROM PUBLIC,opengeo_runtime;

CREATE FUNCTION app.initialize_new_member_catalog_defaults()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
BEGIN
  PERFORM app.initialize_user_catalog_defaults(NEW.organization_id,NEW.user_id);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.initialize_new_member_catalog_defaults() FROM PUBLIC,opengeo_runtime;
CREATE TRIGGER initialize_new_member_catalog_defaults AFTER INSERT ON app.organization_memberships
  FOR EACH ROW EXECUTE FUNCTION app.initialize_new_member_catalog_defaults();

-- The managed library must never turn its viewer grant into access to an
-- unrelated/private Layer added later by an editor.
CREATE FUNCTION app.guard_default_library_member()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM app.catalog_default_libraries l
      WHERE l.organization_id=NEW.organization_id AND l.project_id=NEW.project_id)
    AND NOT EXISTS(SELECT 1 FROM app.catalog_default_sources s
      WHERE s.organization_id=NEW.organization_id AND s.dataset_id=NEW.dataset_id) THEN
    RAISE EXCEPTION 'only reviewed defaults can be linked to the managed open-data library';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.guard_default_library_member() FROM PUBLIC,opengeo_runtime;
CREATE TRIGGER guard_default_library_member BEFORE INSERT OR UPDATE ON app.project_datasets
  FOR EACH ROW EXECUTE FUNCTION app.guard_default_library_member();

CREATE FUNCTION app.catalog_default_info(target_dataset uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  SELECT jsonb_build_object('key',r.key,'registered',r.registered,
    'license',t.license,'rights_url',t.rights_url,
    'source_matches',EXISTS(SELECT 1 FROM app.external_source_revisions s
      WHERE s.organization_id=r.organization_id AND s.dataset_id=r.dataset_id
      AND s.version_number=(SELECT max(v.version_number) FROM app.external_source_revisions v
        WHERE v.organization_id=s.organization_id AND v.dataset_id=s.dataset_id)
      AND s.source_url=t.source_url))
  FROM app.catalog_default_registrations r JOIN app.catalog_default_templates t ON t.key=r.key
  WHERE r.organization_id=app.current_organization_id() AND r.user_id=app.current_user_id()
    AND r.dataset_id=target_dataset LIMIT 1
$$;
CREATE FUNCTION app.catalog_default_visible(target_dataset uuid,include_unregistered boolean DEFAULT false)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  SELECT COALESCE((SELECT registered OR include_unregistered FROM app.catalog_default_registrations
    WHERE organization_id=app.current_organization_id() AND user_id=app.current_user_id()
      AND dataset_id=target_dataset LIMIT 1),NOT EXISTS(
    SELECT 1 FROM app.catalog_default_sources WHERE organization_id=app.current_organization_id() AND dataset_id=target_dataset))
$$;
CREATE FUNCTION app.set_catalog_default_registration(target_dataset uuid,wanted boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE result boolean;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM app.organization_memberships WHERE organization_id=app.current_organization_id()
    AND user_id=app.current_user_id()) THEN RETURN NULL; END IF;
  UPDATE app.catalog_default_registrations SET registered=wanted,updated_at=clock_timestamp()
    WHERE organization_id=app.current_organization_id() AND user_id=app.current_user_id()
      AND dataset_id=target_dataset RETURNING registered INTO result;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION app.catalog_default_info(uuid),app.catalog_default_visible(uuid,boolean),
  app.set_catalog_default_registration(uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.catalog_default_info(uuid),app.catalog_default_visible(uuid,boolean),
  app.set_catalog_default_registration(uuid,boolean) TO opengeo_runtime;

-- Reviewed source definitions are inserted below; no remote data is acquired.
INSERT INTO app.catalog_default_templates(key,name,description,source_type,source_url,configuration,license,rights_url)
SELECT x.key,x.name,x.description,x.source_type::app.dataset_source_type,x.source_url,x.configuration,x.license,x.rights_url
FROM jsonb_to_recordset('[{"key":"worldcover-bhutan-2021","name":"ESA WorldCover 2021 — Bhutan tile N27E090","description":"WorldCover v200 categorical land-cover codes. One central/eastern Bhutan tile; no complete country coverage or change estimate.","source_type":"cog","source_url":"https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/ESA_WorldCover_10m_2021_v200_N27E090_Map.tif","configuration":{"bands":[1],"bounds":[90,27,93,30],"license":"CC-BY-4.0","size_bytes":84842890,"attribution":"ESA WorldCover Consortium","service_kind":"cog","reference_metadata":{"scope":"bounded study-area tile","custody":"referenced","validation":{"provider_head":200,"browser_rendering":"unverified"},"source_metadata":{"year":2021,"units":"class codes","license":"CC-BY-4.0","version":"v200"}}},"license":"CC-BY-4.0","rights_url":"https://esa-worldcover.org/en/data-access"},{"key":"copernicus-dem-bhutan","name":"Copernicus DEM GLO-30 — Bhutan tile N27E090","description":"One surface-elevation tile. EGM2008 metres, includes canopy/buildings; not bare-earth terrain or flood depth.","source_type":"cog","source_url":"https://copernicus-dem-30m.s3.amazonaws.com/Copernicus_DSM_COG_10_N27_00_E090_00_DEM/Copernicus_DSM_COG_10_N27_00_E090_00_DEM.tif","configuration":{"bands":[1],"bounds":[90,27,91,28],"license":null,"size_bytes":41915667,"attribution":"Copernicus DEM / ESA / Airbus","service_kind":"cog","reference_metadata":{"scope":"bounded study-area tile","custody":"referenced","validation":{"provider_head":200,"browser_rendering":"unverified"},"source_metadata":{"units":"m","surface":"DSM","vertical_datum":"EGM2008"}}},"license":"LicenseRef-Copernicus-DEM","rights_url":"https://registry.opendata.aws/copernicus-dem/"},{"key":"era5-land-bhutan-2025","name":"ERA5-Land · Bhutan temperature, 2025","description":"Retained 2025 reanalysis point and monthly mean air temperatures at 27.5°N, 90.5°E. Inspect feature properties for values and valid-day counts. This is one grid location, not a continuous temperature surface. Source terms: https://open-meteo.com/en/docs/historical-weather-api","source_type":"geojson","source_url":"https://studio.opengeo.tools/data-examples/era5-land-bhutan-2025.geojson","configuration":{"bounds":[90.495,27.495,90.505,27.505],"license":"CC BY 4.0; see provider terms","rights_url":"https://open-meteo.com/en/docs/historical-weather-api","size_bytes":1497,"attribution":"Copernicus Climate Change Service / ECMWF ERA5-Land; Open-Meteo; retained OpenGeo.Tools calculation","feature_count":1,"geometry_type":"Point","object_sha256":"b7b055d53bc7f867e469effa505652016f041c0d573bed94c71aad0aa355028c","decoded_sha256":"b7b055d53bc7f867e469effa505652016f041c0d573bed94c71aad0aa355028c","content_encoding":"identity","authoritative_url":"https://open-meteo.com/en/docs/historical-weather-api","decoded_size_bytes":1497},"license":"CC-BY-4.0","rights_url":"https://open-meteo.com/en/terms"},{"key":"worldpop-bhutan-totals","name":"WorldPop · Bhutan study-area totals, 2020–2025","description":"The 4.3798 km² rectangle has modeled totals of 2,119.84 (2020) and 2,221.02 (2025), a 4.77% difference. This is not an observed migration count or household inventory. Area totals only; the polygon does not show individual cells or settlements. Source terms: https://api.worldpop.org/v3/about","source_type":"geojson","source_url":"https://studio.opengeo.tools/data-examples/worldpop-bhutan-2025.geojson","configuration":{"bounds":[90.49,27.49,90.51,27.51],"license":"CC BY 4.0","rights_url":"https://api.worldpop.org/v3/about","size_bytes":453,"attribution":"WorldPop / University of Southampton; retained OpenGeo.Tools polygon calculation","feature_count":1,"geometry_type":"Polygon","object_sha256":"cefed6bcdb67604a42c85aeb2431be58d097728f32a99c5c7fea12e8ca8cb5b7","decoded_sha256":"cefed6bcdb67604a42c85aeb2431be58d097728f32a99c5c7fea12e8ca8cb5b7","content_encoding":"identity","authoritative_url":"https://api.worldpop.org/v3/about","decoded_size_bytes":453},"license":"CC-BY-4.0","rights_url":"https://api.worldpop.org/v3/about"},{"key":"temane-roads","name":"Infrastructure · Temane roads","description":"Retained OpenStreetMap study-area extract used in the OpenGeo.Tools Temane example. Coverage is incomplete; missing mapped features do not establish absence. Source terms: https://www.openstreetmap.org/copyright","source_type":"geojson","source_url":"https://studio.opengeo.tools/data-examples/temane-roads.geojson","configuration":{"bounds":[35.028961,-21.8954943,35.2505385,-21.5724539],"license":"ODbL 1.0","rights_url":"https://www.openstreetmap.org/copyright","size_bytes":50960,"attribution":"© OpenStreetMap contributors; OpenGeo.Tools retained Temane extract","feature_count":80,"geometry_type":"LineString","object_sha256":"ebf4d407647098668c891d618c462629f353a76555079bba1ad5bce7c66ca3ee","decoded_sha256":"ebf4d407647098668c891d618c462629f353a76555079bba1ad5bce7c66ca3ee","content_encoding":"identity","authoritative_url":"https://www.openstreetmap.org/copyright","decoded_size_bytes":50960},"license":"ODbL-1.0","rights_url":"https://www.openstreetmap.org/copyright"},{"key":"temane-power-lines","name":"Infrastructure · Temane power network","description":"Retained OpenStreetMap study-area extract used in the OpenGeo.Tools Temane example. Coverage is incomplete; missing mapped features do not establish absence. Source terms: https://www.openstreetmap.org/copyright","source_type":"geojson","source_url":"https://studio.opengeo.tools/data-examples/temane-power-lines.geojson","configuration":{"bounds":[33.8997799,-21.9543153,35.1023483,-20.1681926],"license":"ODbL 1.0","rights_url":"https://www.openstreetmap.org/copyright","size_bytes":17725,"attribution":"© OpenStreetMap contributors; OpenGeo.Tools retained Temane extract","feature_count":2,"geometry_type":"LineString","object_sha256":"caa0cc3f5659efb1359f1b9e859b40993ce10b82ab3e608e2ae9322523493dde","decoded_sha256":"caa0cc3f5659efb1359f1b9e859b40993ce10b82ab3e608e2ae9322523493dde","content_encoding":"identity","authoritative_url":"https://www.openstreetmap.org/copyright","decoded_size_bytes":17725},"license":"ODbL-1.0","rights_url":"https://www.openstreetmap.org/copyright"},{"key":"temane-power-structures","name":"Infrastructure · Temane power structures","description":"118 mapped power structures from the retained OpenStreetMap Temane extract. Two line features are available as the separate power-lines Layer. Missing mapped structures do not establish absence. Source terms: https://www.openstreetmap.org/copyright","source_type":"geojson","source_url":"https://studio.opengeo.tools/data-examples/temane-power-points.geojson","configuration":{"bounds":[35.0261199,-21.9543153,35.1020801,-21.552443],"license":"ODbL 1.0","rights_url":"https://www.openstreetmap.org/copyright","size_bytes":19610,"attribution":"© OpenStreetMap contributors; OpenGeo.Tools retained Temane extract","feature_count":118,"geometry_type":"Point","object_sha256":"842e20f1b62fecd21e4edd41abad5f25cca48614e4e0cfd7165197402593f62a","decoded_sha256":"842e20f1b62fecd21e4edd41abad5f25cca48614e4e0cfd7165197402593f62a","content_encoding":"identity","authoritative_url":"https://www.openstreetmap.org/copyright","decoded_size_bytes":19610},"license":"ODbL-1.0","rights_url":"https://www.openstreetmap.org/copyright"},{"key":"jrc-water-occurrence","name":"JRC Global Surface Water — occurrence 1984–2024","description":"GSWv1.5 global RGB map display only; native percent-occurrence values must be acquired separately. Collection1/2 co-registration and release corrections apply. Not a monthly history series. https://global-surface-water.appspot.com/download","source_type":"xyz","source_url":"https://storage.googleapis.com/water-world/tiles2024/occurrence/{z}/{x}/{y}.png","configuration":{"scheme":"xyz","max_zoom":13,"min_zoom":0,"tile_size":256,"attribution":"Source: EC JRC/Google; Pekel et al.2016; GSWv1.5 1984–2024"},"license":"LicenseRef-Copernicus-Open-Data","rights_url":"https://global-surface-water.appspot.com/download"}]'::jsonb) AS x(key text,name text,description text,source_type text,source_url text,configuration jsonb,license text,rights_url text);

-- Backfill existing memberships exactly once. Per-user opt-outs are not reset.
DO $$ DECLARE member record; BEGIN
  FOR member IN SELECT organization_id,user_id FROM app.organization_memberships ORDER BY organization_id,user_id LOOP
    PERFORM app.initialize_user_catalog_defaults(member.organization_id,member.user_id);
  END LOOP;
END $$;


COMMIT;
