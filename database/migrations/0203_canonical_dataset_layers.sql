BEGIN;

-- Additive domain identities. Existing Dataset UUIDs and access containers stay.
CREATE TABLE app.dataset_distributions (
  organization_id uuid NOT NULL,
  dataset_id uuid NOT NULL,
  id text NOT NULL CHECK (length(id) BETWEEN 1 AND 2048),
  descriptor jsonb NOT NULL CHECK (jsonb_typeof(descriptor)='object'),
  origin text NOT NULL CHECK (origin IN ('source','knowledge','capture')),
  revision integer NOT NULL CHECK (revision>0),
  PRIMARY KEY (organization_id,dataset_id,id),
  FOREIGN KEY (organization_id,dataset_id) REFERENCES app.datasets(organization_id,id)
);
CREATE TABLE app.dataset_layers (
  organization_id uuid NOT NULL,
  id uuid NOT NULL,
  dataset_id uuid NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  created_by uuid NOT NULL REFERENCES app.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id,id),
  UNIQUE (organization_id,dataset_id,id),
  FOREIGN KEY (organization_id,dataset_id) REFERENCES app.datasets(organization_id,id)
);
CREATE UNIQUE INDEX dataset_default_layer ON app.dataset_layers(organization_id,dataset_id)
  WHERE is_default;
CREATE TABLE app.dataset_layer_revisions (
  organization_id uuid NOT NULL,
  layer_id uuid NOT NULL,
  dataset_id uuid NOT NULL,
  version_number integer NOT NULL CHECK(version_number>0),
  distribution_id text,
  definition jsonb NOT NULL CHECK(jsonb_typeof(definition)='object' AND octet_length(definition::text)<=49152),
  created_by uuid NOT NULL REFERENCES app.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id,layer_id,version_number),
  FOREIGN KEY (organization_id,dataset_id,layer_id) REFERENCES app.dataset_layers(organization_id,dataset_id,id),
  FOREIGN KEY (organization_id,dataset_id,distribution_id) REFERENCES app.dataset_distributions(organization_id,dataset_id,id)
);
CREATE TRIGGER dataset_layer_revision_immutable BEFORE UPDATE OR DELETE
  ON app.dataset_layer_revisions FOR EACH ROW
  EXECUTE FUNCTION app.reject_governed_resource_history_mutation();

-- Canonicalization is shared by resolution, migration and all source writes.
-- Preserve selectors and case-sensitive paths. No title or hostname-only merges.
CREATE FUNCTION app.source_identity_document(kind text, endpoint text, configuration jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE authority text; address text; selectors jsonb;
BEGIN
  IF kind='postgis' OR endpoint !~ '^https://[^/@[:space:]]+/'
    OR endpoint ~ '#' OR endpoint ~* '[?&](token|access_token|key|api_key|sig|signature|x-amz-[^=]+)='
    OR endpoint ~* '%(2f|40|3f|23|26|3d)' THEN RETURN NULL; END IF;
  authority:=substring(endpoint from '^https://([^/]+)');
  address:='https://'||lower(authority)||substring(endpoint from length('https://'||authority)+1);
  IF kind IN ('wfs','arcgis','mapserver','imageserver','wms') THEN
    address:=regexp_replace(address,'/+$','');
  END IF;
  selectors:=configuration-ARRAY['attribution','license','reference_metadata','bounds',
    'coverage_bounds','min_zoom','max_zoom','tile_size','image_format','transparent',
    'bands','band_ids','interpolation','geometry_type','size_bytes','presentation_role',
    'coordinate_behavior','styles'];
  RETURN jsonb_build_object('identityVersion',1,'protocol',kind,'endpoint',address,'selectors',selectors);
END $$;
CREATE TABLE app.dataset_source_identities (
  organization_id uuid NOT NULL,
  identity_sha256 text NOT NULL CHECK(identity_sha256 ~ '^[a-f0-9]{64}$'),
  identity_document jsonb NOT NULL,
  dataset_id uuid NOT NULL,
  source_revision integer NOT NULL,
  PRIMARY KEY (organization_id,identity_sha256),
  FOREIGN KEY (organization_id,dataset_id) REFERENCES app.datasets(organization_id,id)
);
CREATE INDEX dataset_source_identity_dataset ON app.dataset_source_identities(organization_id,dataset_id);
CREATE FUNCTION app.record_canonical_source_identity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE identity jsonb; key text; conflict_id uuid;
BEGIN
  identity:=app.source_identity_document(
    (SELECT source_type::text FROM app.external_sources
      WHERE organization_id=NEW.organization_id AND dataset_id=NEW.dataset_id),
    NEW.source_url,NEW.configuration);
  IF identity IS NULL THEN RETURN NEW; END IF;
  key:=encode(sha256(convert_to(identity::text,'UTF8')),'hex');
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.organization_id::text||key,0));
  SELECT s.dataset_id INTO conflict_id FROM app.external_sources s
    JOIN LATERAL (SELECT source_url,configuration FROM app.external_source_revisions r
      WHERE r.organization_id=s.organization_id AND r.dataset_id=s.dataset_id
      ORDER BY version_number DESC LIMIT 1) r ON true
    WHERE s.organization_id=NEW.organization_id AND s.dataset_id<>NEW.dataset_id
      AND app.source_identity_document(s.source_type::text,r.source_url,r.configuration)=identity
    LIMIT 1;
  IF conflict_id IS NOT NULL THEN
    RAISE EXCEPTION 'Source registration unavailable in this scope' USING ERRCODE='23505';
  END IF;
  DELETE FROM app.dataset_source_identities WHERE organization_id=NEW.organization_id
    AND dataset_id=NEW.dataset_id;
  INSERT INTO app.dataset_source_identities VALUES(
    NEW.organization_id,key,identity,NEW.dataset_id,NEW.version_number);
  INSERT INTO app.dataset_distributions VALUES(
    NEW.organization_id,NEW.dataset_id,'urn:opengeo:distribution:'||NEW.dataset_id||':source',
    jsonb_build_object('id','urn:opengeo:distribution:'||NEW.dataset_id||':source',
      'custody','referenced','accessUrl',NEW.source_url,'sourceRevision',NEW.version_number,
      'dataMode','live_unpinned'), 'source',NEW.version_number)
    ON CONFLICT(organization_id,dataset_id,id) DO UPDATE
    SET descriptor=EXCLUDED.descriptor,revision=EXCLUDED.revision;
  RETURN NEW;
END $$;
CREATE TRIGGER canonical_source_identity AFTER INSERT ON app.external_source_revisions
  FOR EACH ROW EXECUTE FUNCTION app.record_canonical_source_identity();

-- Deterministic default presentation IDs; no change to saved map definitions.
CREATE FUNCTION app.default_dataset_layer_id(dataset uuid) RETURNS uuid
LANGUAGE sql IMMUTABLE AS $$
 SELECT (substr(h,1,8)||'-'||substr(h,9,4)||'-5'||substr(h,14,3)||'-a'||substr(h,18,3)||'-'||substr(h,21,12))::uuid
 FROM (SELECT md5('opengeo.default-layer.v1:'||dataset::text) h) value
$$;
CREATE FUNCTION app.initialize_default_dataset_layer() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE layer uuid;
BEGIN
  -- Spatial references only; joinable tables and documents need no fake Layer.
  IF NEW.source_type::text NOT IN ('xyz','wms','wfs','arcgis','cog','geojson','pmtiles','imageserver','mapserver','postgis')
    AND NOT (NEW.source_type::text='upload' AND EXISTS(SELECT 1 FROM app.dataset_versions v
      WHERE v.organization_id=NEW.organization_id AND v.dataset_id=NEW.id AND v.id=NEW.current_version_id
      AND v.geometry_type IS NOT NULL AND v.geometry_type NOT IN ('table','none','document','image')))
    THEN RETURN NEW; END IF;
  layer:=app.default_dataset_layer_id(NEW.id);
  INSERT INTO app.dataset_layers(organization_id,id,dataset_id,is_default,created_by)
    VALUES(NEW.organization_id,layer,NEW.id,true,NEW.created_by) ON CONFLICT DO NOTHING;
  INSERT INTO app.dataset_layer_revisions(organization_id,layer_id,dataset_id,version_number,definition,created_by)
    VALUES(NEW.organization_id,layer,NEW.id,1,jsonb_build_object('schemaVersion','opengeo.layer.1.0.0',
      'title',NEW.name,'dataMode',CASE WHEN NEW.source_type::text='upload' THEN 'retained' ELSE 'live_unpinned' END,
      'datasetVersionId',CASE WHEN NEW.source_type::text='upload' THEN NEW.current_version_id ELSE NULL END,
      'presentation','{}'::jsonb),NEW.created_by) ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER default_dataset_layer AFTER INSERT OR UPDATE OF current_version_id ON app.datasets FOR EACH ROW
  EXECUTE FUNCTION app.initialize_default_dataset_layer();

CREATE TABLE app.catalog_search_projection (
  organization_id uuid NOT NULL,
  dataset_id uuid NOT NULL,
  knowledge_revision integer NOT NULL CHECK(knowledge_revision>=0),
  document jsonb NOT NULL,
  search_text text NOT NULL,
  generated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(organization_id,dataset_id),
  FOREIGN KEY(organization_id,dataset_id) REFERENCES app.datasets(organization_id,id)
);
CREATE INDEX catalog_search_projection_text ON app.catalog_search_projection USING gin(
  to_tsvector('simple',search_text));
CREATE TABLE app.catalog_search_dirty (
  organization_id uuid NOT NULL,
  dataset_id uuid NOT NULL,
  knowledge_revision integer NOT NULL,
  PRIMARY KEY(organization_id,dataset_id),
  FOREIGN KEY(organization_id,dataset_id) REFERENCES app.datasets(organization_id,id)
);
CREATE FUNCTION app.mark_catalog_knowledge_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO app.catalog_search_dirty VALUES(NEW.organization_id,NEW.dataset_id,NEW.version_number)
    ON CONFLICT(organization_id,dataset_id) DO UPDATE SET knowledge_revision=
      greatest(app.catalog_search_dirty.knowledge_revision,EXCLUDED.knowledge_revision);
  RETURN NEW;
END $$;
CREATE TRIGGER catalog_knowledge_dirty AFTER INSERT ON app.dataset_knowledge_revisions
  FOR EACH ROW EXECUTE FUNCTION app.mark_catalog_knowledge_dirty();

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['dataset_distributions','dataset_layers','dataset_layer_revisions',
    'dataset_source_identities','catalog_search_projection','catalog_search_dirty'] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY tenant_scope ON app.%I USING(organization_id=app.current_organization_id()) WITH CHECK(organization_id=app.current_organization_id())',t);
    EXECUTE format('GRANT SELECT,INSERT ON app.%I TO opengeo_runtime',t);
    EXECUTE format('REVOKE ALL ON app.%I FROM opengeo_worker',t);
  END LOOP;
END $$;
GRANT UPDATE ON app.dataset_distributions,app.catalog_search_projection,app.catalog_search_dirty TO opengeo_runtime;
GRANT DELETE ON app.dataset_source_identities,app.catalog_search_dirty TO opengeo_runtime;

-- No provider work. Retain duplicates as exceptions instead of merging them.
INSERT INTO app.dataset_source_identities
SELECT organization_id,encode(sha256(convert_to(identity::text,'UTF8')),'hex'),identity,
  (array_agg(dataset_id))[1],max(version_number)
FROM (SELECT s.organization_id,s.dataset_id,r.version_number,
  app.source_identity_document(s.source_type::text,r.source_url,r.configuration) identity
  FROM app.external_sources s JOIN LATERAL (SELECT * FROM app.external_source_revisions r
    WHERE r.organization_id=s.organization_id AND r.dataset_id=s.dataset_id
    ORDER BY version_number DESC LIMIT 1) r ON true) known
WHERE identity IS NOT NULL GROUP BY organization_id,identity HAVING count(*)=1;
INSERT INTO app.dataset_distributions
SELECT s.organization_id,s.dataset_id,'urn:opengeo:distribution:'||s.dataset_id||':source',
  jsonb_build_object('id','urn:opengeo:distribution:'||s.dataset_id||':source','custody','referenced',
    'accessUrl',r.source_url,'sourceRevision',r.version_number,'dataMode','live_unpinned'),
  'source',r.version_number
FROM app.external_sources s JOIN LATERAL (SELECT * FROM app.external_source_revisions r
  WHERE r.organization_id=s.organization_id AND r.dataset_id=s.dataset_id
  ORDER BY version_number DESC LIMIT 1) r ON true;
INSERT INTO app.dataset_layers(organization_id,id,dataset_id,is_default,created_by)
SELECT organization_id,app.default_dataset_layer_id(id),id,true,created_by FROM app.datasets
WHERE source_type::text IN ('xyz','wms','wfs','arcgis','cog','geojson','pmtiles','imageserver','mapserver','postgis')
  OR (source_type::text='upload' AND EXISTS(SELECT 1 FROM app.dataset_versions v
    WHERE v.organization_id=datasets.organization_id AND v.dataset_id=datasets.id AND v.id=datasets.current_version_id
      AND v.geometry_type IS NOT NULL AND v.geometry_type NOT IN ('table','none','document','image')));
INSERT INTO app.dataset_layer_revisions(organization_id,layer_id,dataset_id,version_number,definition,created_by)
SELECT l.organization_id,l.id,l.dataset_id,1,jsonb_build_object('schemaVersion','opengeo.layer.1.0.0',
  'title',d.name,'dataMode',CASE WHEN d.source_type::text='upload' THEN 'retained' ELSE 'live_unpinned' END,
  'datasetVersionId',CASE WHEN d.source_type::text='upload' THEN d.current_version_id ELSE NULL END,
  'presentation','{}'::jsonb),l.created_by FROM app.dataset_layers l
JOIN app.datasets d ON d.organization_id=l.organization_id AND d.id=l.dataset_id;
INSERT INTO app.catalog_search_dirty
SELECT organization_id,dataset_id,max(version_number) FROM app.dataset_knowledge_revisions
GROUP BY organization_id,dataset_id;

COMMIT;
