BEGIN;

-- A rebuildable identity projection of curator knowledge, never a new resource
-- registry or grant. Evidence and all former decisions remain in knowledge history.
CREATE TABLE app.dataset_source_aliases (
 organization_id uuid NOT NULL,
 identity_sha256 text NOT NULL CHECK(identity_sha256 ~ '^[a-f0-9]{64}$'),
 identity_document jsonb NOT NULL CHECK(jsonb_typeof(identity_document)='object'),
 dataset_id uuid NOT NULL,
 source_revision integer,
 dataset_version_id uuid,
 knowledge_revision integer NOT NULL,
 relation text NOT NULL CHECK(relation IN ('equivalent_source','mirror','identifier','edition_reference')),
 assertion_fingerprint text NOT NULL CHECK(assertion_fingerprint ~ '^[a-f0-9]{64}$'),
 PRIMARY KEY(organization_id,identity_sha256),
 FOREIGN KEY(organization_id,dataset_id) REFERENCES app.datasets(organization_id,id),
 FOREIGN KEY(organization_id,dataset_id,source_revision)
   REFERENCES app.external_source_revisions(organization_id,dataset_id,version_number),
 FOREIGN KEY(organization_id,dataset_id,dataset_version_id)
   REFERENCES app.dataset_versions(organization_id,dataset_id,id),
 FOREIGN KEY(organization_id,dataset_id,knowledge_revision)
   REFERENCES app.dataset_knowledge_revisions(organization_id,dataset_id,version_number)
);
CREATE INDEX dataset_source_alias_dataset ON app.dataset_source_aliases(organization_id,dataset_id);
ALTER TABLE app.dataset_source_aliases ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.dataset_source_aliases FORCE ROW LEVEL SECURITY;
CREATE POLICY dataset_source_alias_account ON app.dataset_source_aliases
 USING(organization_id=app.current_organization_id())
 WITH CHECK(organization_id=app.current_organization_id());
GRANT SELECT,INSERT,UPDATE,DELETE ON app.dataset_source_aliases TO opengeo_runtime;

-- Every legacy/new source write shares the same identity lock with curated aliases.
-- A historical alias remains known and blocks blind duplicate registration; it
-- must be resolved explicitly rather than silently serving another edition.
DO $$
DECLARE definition text; anchor text:='  DELETE FROM app.dataset_source_identities WHERE organization_id=NEW.organization_id';
BEGIN
 definition:=pg_get_functiondef('app.record_canonical_source_identity()'::regprocedure);
 IF strpos(definition,anchor)=0 THEN RAISE EXCEPTION 'Unexpected canonical source trigger'; END IF;
 EXECUTE replace(definition,anchor,
 '  IF EXISTS(SELECT 1 FROM app.dataset_source_aliases alias WHERE alias.organization_id=NEW.organization_id
     AND alias.identity_sha256=key AND alias.identity_document=identity AND alias.dataset_id<>NEW.dataset_id)
   THEN RAISE EXCEPTION ''Source registration unavailable in this scope'' USING ERRCODE=''23505''; END IF;
'||anchor);
END $$;
COMMIT;
