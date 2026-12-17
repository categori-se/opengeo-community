BEGIN;

-- Decode parameter names for credential detection. Values and wire selectors
-- remain untouched in the identity document; encoded '='/'&' are meaningful data.
CREATE FUNCTION app.source_query_has_credentials(endpoint text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,app AS $$
DECLARE pair text; key text; decoded text; position integer; round integer; octet integer;
BEGIN
 IF strpos(endpoint,'?')=0 THEN RETURN false; END IF;
 FOREACH pair IN ARRAY string_to_array(substring(endpoint from strpos(endpoint,'?')+1),'&') LOOP
  key:=replace(split_part(pair,'=',1),'+',' ');
  FOR round IN 1..4 LOOP
   decoded:=''; position:=1;
   WHILE position<=length(key) LOOP
    IF substring(key from position for 3) ~ '^%[0-9A-Fa-f]{2}$' THEN
     octet:=('x'||substring(key from position+1 for 2))::bit(8)::integer;
     IF octet<32 OR octet=127 THEN RETURN true; END IF;
     decoded:=decoded||chr(octet); position:=position+3;
    ELSE decoded:=decoded||substring(key from position for 1); position:=position+1;
    END IF;
   END LOOP;
   EXIT WHEN decoded=key;
   key:=decoded;
  END LOOP;
  IF key LIKE '%\%%' ESCAPE '\' OR lower(regexp_replace(key,'[-_ .]','','g')) ~
   '^(token|accesstoken|apikey|apitoken|key|keyid|accesskey|accesskeyid|auth|authkey|authtoken|authorization|password|secret|clientsecret|credential|signature|sig|tk|appkey|appid|xamz.*)$'
  THEN RETURN true; END IF;
 END LOOP;
 RETURN false;
END $$;

CREATE OR REPLACE FUNCTION app.source_identity_document(kind text, endpoint text, configuration jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE authority text; address text; selectors jsonb;
BEGIN
 IF kind='postgis' OR endpoint !~ '^https://[^/@[:space:]]+/' OR endpoint ~ '#'
   OR app.source_query_has_credentials(endpoint) THEN RETURN NULL; END IF;
 authority:=substring(endpoint from '^https://([^/]+)');
 IF authority !~ '^[A-Za-z0-9.-]+(:443)?$' THEN RETURN NULL; END IF;
 address:='https://'||lower(authority)||substring(endpoint from length('https://'||authority)+1);
 IF kind IN ('wfs','arcgis','mapserver','imageserver','wms') THEN
  address:=regexp_replace(address,'/+$','');
 END IF;
 selectors:=configuration-ARRAY['attribution','license','reference_metadata','bounds',
   'coverage_bounds','min_zoom','max_zoom','tile_size','image_format','transparent',
   'bands','band_ids','interpolation','geometry_type','size_bytes','presentation_role',
   'coordinate_behavior','styles'];
 -- Pagination and discovery schema descriptions do not change the data resource.
 IF kind IN ('arcgis','wfs') THEN
  selectors:=selectors-ARRAY['page_size','fields','available_fields','object_id_field'];
 END IF;
 -- An omitted XYZ scheme already means xyz in the existing renderer.
 IF kind='xyz' AND COALESCE(selectors->>'scheme','xyz')='xyz' THEN selectors:=selectors-'scheme'; END IF;
 RETURN jsonb_build_object('identityVersion',1,'protocol',kind,'endpoint',address,'selectors',selectors);
END $$;
-- Rebuild this derived index offline. Preserve all Dataset IDs and keep
-- newly recognized ambiguous duplicates unindexed for explicit review.
DELETE FROM app.dataset_source_identities;
INSERT INTO app.dataset_source_identities
SELECT organization_id,encode(sha256(convert_to(identity::text,'UTF8')),'hex'),identity,
  (array_agg(dataset_id))[1],(array_agg(source_revision))[1]
FROM(SELECT source.organization_id,source.dataset_id,revision.version_number AS source_revision,
 app.source_identity_document(source.source_type::text,revision.source_url,revision.configuration) identity
 FROM app.external_sources source JOIN LATERAL(
  SELECT * FROM app.external_source_revisions revision WHERE revision.organization_id=source.organization_id
   AND revision.dataset_id=source.dataset_id ORDER BY version_number DESC LIMIT 1) revision ON true) known
WHERE identity IS NOT NULL GROUP BY organization_id,identity HAVING count(*)=1;
COMMIT;
