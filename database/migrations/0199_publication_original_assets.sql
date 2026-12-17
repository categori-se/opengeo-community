BEGIN;

-- Production adopted the native distribution contract in 0181 without replaying
-- 0162/0166. Only 0182 withdrawal delivery is an additional prerequisite. Accept
-- those two known current-approval implementations; never backfill their ledger.
DO $$
BEGIN
 IF to_regprocedure('app.framework_publication_withdrawn_mounts(uuid,boolean)') IS NULL
  OR to_regprocedure('app.pending_framework_publication_revocation(uuid,uuid)') IS NULL
  OR to_regprocedure('app.framework_publication_withdrawal_plan(jsonb,text,jsonb,boolean)') IS NULL
 THEN RAISE EXCEPTION 'Original assets require 0182 framework publication withdrawal delivery'; END IF;
 IF (SELECT md5(prosrc) FROM pg_proc
   WHERE oid=to_regprocedure('app.observable_distribution_approval_current_for_org(uuid,uuid)'))
   IS NULL OR (SELECT md5(prosrc) FROM pg_proc
   WHERE oid=to_regprocedure('app.observable_distribution_approval_current_for_org(uuid,uuid)'))
   NOT IN ('d1e6ab73e62fb02d2b046b67cab45887','5985dcd8cc1c26d81da5db5cc0406827')
 THEN RAISE EXCEPTION 'Unexpected native distribution contract; original asset migration stopped'; END IF;
END;
$$;

-- An exact original is a publication asset, never an Observable compiler input.
-- Resolve upload aliases to their single stored object and retain the requested
-- original path. This private helper also serves background approval checks.
CREATE FUNCTION app.observable_original_asset_pin_for_actor(
 p_org uuid,p_project uuid,p_actor uuid,p_session uuid,p_ordinal integer
) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,app SET row_security=off AS $$
DECLARE pin jsonb;
BEGIN
 IF p_ordinal IS NULL OR p_ordinal NOT BETWEEN 0 AND 99999 THEN RETURN NULL; END IF;
 -- Hold the current authority and custody facts through the caller's decision.
 PERFORM 1 FROM app.projects project
  JOIN app.organizations organization ON organization.id=project.organization_id
  JOIN app.organization_memberships member ON member.organization_id=organization.id AND member.user_id=p_actor
  WHERE project.organization_id=p_org AND project.id=p_project FOR SHARE OF project,organization,member;
 PERFORM 1 FROM app.project_memberships WHERE organization_id=p_org AND project_id=p_project AND user_id=p_actor FOR SHARE;
 PERFORM 1 FROM app.project_team_grants grant_row
  JOIN app.teams team ON team.organization_id=grant_row.organization_id AND team.id=grant_row.team_id
  JOIN app.team_memberships member_row ON member_row.organization_id=team.organization_id AND member_row.team_id=team.id
  WHERE grant_row.organization_id=p_org AND grant_row.project_id=p_project AND member_row.user_id=p_actor
  FOR SHARE OF grant_row,team,member_row;
 IF NOT EXISTS(SELECT 1 FROM app.projects project
   JOIN app.organizations organization ON organization.id=project.organization_id AND organization.status='active'
   JOIN app.organization_memberships member ON member.organization_id=organization.id AND member.user_id=p_actor
   WHERE project.organization_id=p_org AND project.id=p_project AND project.status='active'
    AND (member.role='admin' OR app.background_project_role(p_org,p_project,p_actor)::text IN ('owner','editor')))
 THEN RETURN NULL; END IF;
 SELECT jsonb_build_object('sessionId',session.id,'ordinal',file.ordinal,'originalPath',file.relative_path,
   'bucket',object.bucket,'key',object.object_key,'versionId',object.receipt->>'version_id',
   'expectedBucketOwner',object.expected_bucket_owner,'region',object.region,
   'checksumSha256',file.sha256,'sizeBytes',file.size_bytes,'contentType','application/x-tar') INTO pin
 FROM app.archive_upload_sessions session
 JOIN app.archive_upload_files file ON file.organization_id=session.organization_id
  AND file.project_id=session.project_id AND file.session_id=session.id AND file.ordinal=p_ordinal
 JOIN app.archive_upload_files canonical ON canonical.organization_id=file.organization_id
  AND canonical.project_id=file.project_id AND canonical.session_id=file.session_id
  AND canonical.destination_id=file.destination_id AND canonical.sha256=file.sha256 AND canonical.size_bytes=file.size_bytes
  AND canonical.ordinal=(SELECT min(alias.ordinal) FROM app.archive_upload_files alias
   WHERE alias.organization_id=file.organization_id AND alias.project_id=file.project_id
    AND alias.session_id=file.session_id AND alias.destination_id=file.destination_id
    AND alias.sha256=file.sha256 AND alias.size_bytes=file.size_bytes)
 JOIN app.archive_upload_objects object ON object.organization_id=canonical.organization_id
  AND object.project_id=canonical.project_id AND object.session_id=canonical.session_id AND object.ordinal=canonical.ordinal
 JOIN app.archive_upload_destinations destination ON destination.organization_id=canonical.organization_id
  AND destination.project_id=canonical.project_id AND destination.id=canonical.destination_id
 WHERE session.organization_id=p_org AND session.project_id=p_project AND session.id=p_session
  AND session.created_by=p_actor AND session.state='complete' AND object.state='complete'
  AND file.size_bytes BETWEEN 1 AND 268435456
  AND char_length(file.relative_path) BETWEEN 1 AND 512
  AND file.relative_path ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(?:/[A-Za-z0-9][A-Za-z0-9._-]{0,99}){0,7}$'
  AND file.relative_path ~ '\.tar$'
  AND char_length(canonical.relative_path) BETWEEN 1 AND 512
  AND canonical.relative_path ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(?:/[A-Za-z0-9][A-Za-z0-9._-]{0,99}){0,7}$'
  AND canonical.relative_path ~ '\.tar$'
  AND destination.enabled AND object.region='us-east-1' AND object.region=destination.region
  AND object.bucket=destination.bucket AND object.object_prefix=destination.object_prefix
  AND object.expected_bucket_owner=destination.expected_bucket_owner
  AND object.object_key=object.object_prefix||'uploads/'||session.id::text||'/originals/'||canonical.relative_path
  AND jsonb_typeof(object.receipt)='object'
  AND object.receipt->>'bucket'=object.bucket AND object.receipt->>'key'=object.object_key
  AND jsonb_typeof(object.receipt->'version_id')='string'
  AND length(object.receipt->>'version_id') BETWEEN 1 AND 1024 AND object.receipt->>'version_id'<>'null'
  AND object.receipt->>'version_id' !~ '[[:cntrl:]]'
  AND object.receipt->>'sha256'=file.sha256
  AND object.receipt->'size_bytes'=to_jsonb(file.size_bytes)
 FOR SHARE OF session,file,canonical,object,destination;
 RETURN pin;
END;
$$;

-- Runtime can inspect only its own tenant/actor. Stored approving actors are
-- revalidated by the private helper, without borrowing a publisher's context.
CREATE FUNCTION app.observable_original_asset_pin(
 p_org uuid,p_project uuid,p_actor uuid,p_session uuid,p_ordinal integer
) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,app SET row_security=off AS $$
BEGIN
 IF p_org IS DISTINCT FROM app.current_organization_id() OR p_actor IS DISTINCT FROM app.current_user_id()
 THEN RETURN NULL; END IF;
 RETURN app.observable_original_asset_pin_for_actor(p_org,p_project,p_actor,p_session,p_ordinal);
END;
$$;

CREATE FUNCTION app.validate_observable_original_distribution(
 p_org uuid,p_project uuid,p_source uuid,p_revision uuid,p_actor uuid,p_manifest jsonb
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,app SET row_security=off AS $$
DECLARE revision app.observable_source_revisions%ROWTYPE; item jsonb; pin jsonb;
 seen_paths text[]:=ARRAY[]::text[]; seen_objects text[]:=ARRAY[]::text[]; identity text; total bigint:=0;
BEGIN
 SELECT revision_row.* INTO revision FROM app.observable_source_revisions revision_row
  JOIN app.observable_source_projects source ON source.organization_id=revision_row.organization_id
   AND source.project_id=revision_row.project_id AND source.id=revision_row.source_project_id
  WHERE revision_row.organization_id=p_org AND revision_row.project_id=p_project
   AND revision_row.source_project_id=p_source AND revision_row.id=p_revision FOR SHARE OF source;
 IF NOT FOUND OR jsonb_typeof(p_manifest) IS DISTINCT FROM 'object'
  OR p_manifest->>'schemaVersion' IS DISTINCT FROM 'opengeo.observable-input-distribution-approval.3.0.0'
  OR p_manifest-ARRAY['schemaVersion','organizationId','projectId','sourceProjectId','sourceRevisionId','sourceManifestChecksumSha256','compilerImageDigest','outputProfile','artifactInputsChecksumSha256','dataAttachments','archiveRights','artifacts','originalAssets']<>'{}'
  OR NOT p_manifest ?& ARRAY['schemaVersion','organizationId','projectId','sourceProjectId','sourceRevisionId','sourceManifestChecksumSha256','compilerImageDigest','outputProfile','artifactInputsChecksumSha256','dataAttachments','archiveRights','artifacts','originalAssets']
  OR p_manifest->>'organizationId' IS DISTINCT FROM p_org::text OR p_manifest->>'projectId' IS DISTINCT FROM p_project::text
  OR p_manifest->>'sourceProjectId' IS DISTINCT FROM p_source::text OR p_manifest->>'sourceRevisionId' IS DISTINCT FROM p_revision::text
  OR p_manifest->>'sourceManifestChecksumSha256' IS DISTINCT FROM revision.manifest_checksum_sha256
  OR p_manifest->>'compilerImageDigest' IS DISTINCT FROM app.observable_effective_compiler_digest(p_org,p_source)
  OR p_manifest->>'outputProfile' IS DISTINCT FROM 'default-32m'
  OR p_manifest->'artifactInputsChecksumSha256' IS DISTINCT FROM 'null'::jsonb
  OR p_manifest->'dataAttachments' IS DISTINCT FROM '[]'::jsonb
  OR p_manifest->'archiveRights' IS DISTINCT FROM '[]'::jsonb OR p_manifest->'artifacts' IS DISTINCT FROM '[]'::jsonb
  OR coalesce(revision.manifest->'dataAttachments','[]'::jsonb) IS DISTINCT FROM '[]'::jsonb
  OR coalesce(revision.manifest->'referencedFiles','[]'::jsonb) IS DISTINCT FROM '[]'::jsonb
  OR jsonb_typeof(p_manifest->'originalAssets') IS DISTINCT FROM 'array'
 THEN RETURN false; END IF;
 IF jsonb_array_length(p_manifest->'originalAssets') NOT BETWEEN 1 AND 4 THEN RETURN false; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(p_manifest->'originalAssets') LOOP
  IF jsonb_typeof(item) IS DISTINCT FROM 'object'
   OR item-ARRAY['sessionId','ordinal','originalPath','path','bucket','key','versionId','expectedBucketOwner','region','checksumSha256','sizeBytes','contentType','license','attribution','terms','acknowledgment']<>'{}'
   OR NOT item ?& ARRAY['sessionId','ordinal','originalPath','path','bucket','key','versionId','expectedBucketOwner','region','checksumSha256','sizeBytes','contentType','license','attribution','terms','acknowledgment']
   OR jsonb_typeof(item->'ordinal') IS DISTINCT FROM 'number' OR coalesce(item->>'ordinal','') !~ '^[0-9]{1,5}$'
   OR jsonb_typeof(item->'path') IS DISTINCT FROM 'string' OR char_length(item->>'path') NOT BETWEEN 1 AND 512
   OR item->>'path' !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(?:/[A-Za-z0-9][A-Za-z0-9._-]{0,99}){0,7}$'
   OR item->>'path' !~ '^data/.+\.tar$'
   OR item->>'acknowledgment' IS DISTINCT FROM 'publish-exact-archive-original'
   OR coalesce(item->>'license','') NOT IN ('ODbL-1.0','MIT','CC0-1.0','CC-BY-4.0','PDDL-1.0')
   OR jsonb_typeof(item->'attribution') IS DISTINCT FROM 'string' OR coalesce(char_length(item->>'attribution'),0) NOT BETWEEN 1 AND 2000
   OR char_length(trim(item->>'attribution'))=0
   OR jsonb_typeof(item->'terms') IS DISTINCT FROM 'string' OR coalesce(char_length(item->>'terms'),0) NOT BETWEEN 1 AND 8000
   OR char_length(trim(item->>'terms'))=0
   OR lower(item->>'path')=ANY(seen_paths)
  THEN RETURN false; END IF;
  pin:=app.observable_original_asset_pin_for_actor(p_org,p_project,p_actor,(item->>'sessionId')::uuid,(item->>'ordinal')::integer);
  IF pin IS NULL OR item-ARRAY['path','license','attribution','terms','acknowledgment'] IS DISTINCT FROM pin THEN RETURN false; END IF;
  total:=total+(pin->>'sizeBytes')::bigint;
  IF total>268435456 THEN RETURN false; END IF;
  identity:=jsonb_build_array(pin->>'bucket',pin->>'key',pin->>'versionId')::text;
  IF identity=ANY(seen_objects) OR EXISTS(SELECT 1 FROM unnest(seen_paths) path
    WHERE starts_with(lower(item->>'path'),path||'/') OR starts_with(path,lower(item->>'path')||'/'))
  THEN RETURN false; END IF;
  seen_paths:=array_append(seen_paths,lower(item->>'path')); seen_objects:=array_append(seen_objects,identity);
 END LOOP;
 RETURN true;
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR check_violation OR invalid_parameter_value THEN
 RETURN false;
END;
$$;

-- Add one closed schema branch without changing legacy validation or grants.
DO $$
DECLARE definition text; anchor text:='BEGIN
 SELECT * INTO revision FROM app.observable_source_revisions';
BEGIN
 definition:=pg_get_functiondef('app.validate_observable_distribution_manifest(uuid,uuid,uuid,uuid,uuid,jsonb)'::regprocedure);
 IF (length(definition)-length(replace(definition,anchor,'')))/length(anchor)<>1
 THEN RAISE EXCEPTION 'Unexpected distribution validator; original asset admission was not changed'; END IF;
 definition:=replace(definition,' STABLE',' VOLATILE');
 EXECUTE replace(definition,anchor,'BEGIN
 IF p_manifest->>''schemaVersion''=''opengeo.observable-input-distribution-approval.3.0.0'' THEN
  RETURN app.validate_observable_original_distribution(p_org,p_project,p_source,p_revision,p_actor,p_manifest);
 END IF;
 SELECT * INTO revision FROM app.observable_source_revisions');
 definition:=pg_get_functiondef('app.guard_observable_distribution_revocation()'::regprocedure);
 anchor:='WHERE approval.organization_id=NEW.organization_id AND approval.id=NEW.approval_id;';
 IF (length(definition)-length(replace(definition,anchor,'')))/length(anchor)=1 THEN
  EXECUTE replace(definition,anchor,'WHERE approval.organization_id=NEW.organization_id AND approval.id=NEW.approval_id FOR UPDATE;');
 ELSIF position('WHERE approval.organization_id=NEW.organization_id AND approval.id=NEW.approval_id FOR UPDATE;' IN definition)=0
 THEN RAISE EXCEPTION 'Unexpected distribution revocation lock'; END IF;
 definition:=pg_get_functiondef('app.observable_distribution_matches_build(uuid,uuid)'::regprocedure);
 anchor:='WHERE job.id=p_job AND approval.id=p_approval AND';
 IF (length(definition)-length(replace(definition,anchor,'')))/length(anchor)<>1
 THEN RAISE EXCEPTION 'Unexpected compiler distribution match'; END IF;
 EXECUTE replace(definition,anchor,anchor||' approval.manifest->>''schemaVersion''<>''opengeo.observable-input-distribution-approval.3.0.0'' AND');
 definition:=pg_get_functiondef('app.enforce_observable_build_job_insert()'::regprocedure);
 anchor:='AND app.observable_distribution_approval_is_current(approval.id)';
 IF (length(definition)-length(replace(definition,anchor,'')))/length(anchor)<>2
 THEN RAISE EXCEPTION 'Unexpected compiler distribution admission'; END IF;
 EXECUTE replace(definition,anchor,'AND approval.manifest->>''schemaVersion''<>''opengeo.observable-input-distribution-approval.3.0.0'' '||anchor);
END;
$$;

-- Schema 3 adds locking revalidation to the sparse 0181 contract. Existing
-- schema 1 decisions keep their validator, and the full schema 2 path retains
-- the same approval/revocation lock ordering introduced by 0166.
CREATE OR REPLACE FUNCTION app.observable_distribution_approval_current_for_org(p_org uuid,p_id uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,app SET row_security=off AS $$
DECLARE approval app.observable_input_distribution_approvals%ROWTYPE;
BEGIN
 SELECT * INTO approval FROM app.observable_input_distribution_approvals WHERE organization_id=p_org AND id=p_id;
 IF NOT FOUND THEN RETURN false; END IF;
 IF approval.manifest->>'schemaVersion' IN ('opengeo.observable-input-distribution-approval.2.0.0','opengeo.observable-input-distribution-approval.3.0.0') THEN
  SELECT * INTO approval FROM app.observable_input_distribution_approvals WHERE organization_id=p_org AND id=p_id FOR SHARE;
  IF NOT app.validate_observable_distribution_manifest(approval.organization_id,approval.project_id,
    approval.source_project_id,approval.source_revision_id,approval.created_by,approval.manifest)
  THEN RETURN false; END IF;
  RETURN NOT EXISTS(SELECT 1 FROM app.observable_distribution_approval_revocations revoked
    WHERE revoked.organization_id=p_org AND revoked.approval_id=p_id);
 END IF;
 RETURN NOT EXISTS(SELECT 1 FROM app.observable_distribution_approval_revocations revoked
   WHERE revoked.organization_id=p_org AND revoked.approval_id=p_id)
  AND app.validate_observable_distribution_manifest(approval.organization_id,approval.project_id,
   approval.source_project_id,approval.source_revision_id,approval.created_by,approval.manifest);
END;
$$;
ALTER FUNCTION app.observable_distribution_approval_is_current(uuid) VOLATILE;
ALTER FUNCTION app.observable_distribution_matches_build(uuid,uuid) VOLATILE;

CREATE FUNCTION app.observable_original_distribution_matches_review(p_job uuid,p_approval uuid)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,app SET row_security=off AS $$
 SELECT EXISTS(SELECT 1 FROM app.observable_build_jobs job
  JOIN app.observable_source_revisions revision ON revision.organization_id=job.organization_id
   AND revision.project_id=job.project_id AND revision.source_project_id=job.source_project_id AND revision.id=job.source_revision_id
  JOIN app.observable_input_distribution_approvals approval ON approval.organization_id=job.organization_id
   AND approval.project_id=job.project_id AND approval.source_project_id=job.source_project_id AND approval.source_revision_id=job.source_revision_id
  WHERE job.id=p_job AND approval.id=p_approval AND job.state='succeeded' AND job.result IS NOT NULL
   AND job.purpose IN ('preview','release_candidate') AND revision.rights_status='approved'
   AND approval.manifest->>'schemaVersion'='opengeo.observable-input-distribution-approval.3.0.0'
   AND ((job.request->>'schemaVersion'='opengeo.observable-build-request.4.0.0'
     AND job.request->>'outputRepresentation'='single-html' AND job.request->>'outputProfile'='default-32m'
     AND job.result->>'schemaVersion'='opengeo.observable-build-result.2.0.0'
     AND job.result->>'outputRepresentation'='single-html')
    OR (job.request->>'schemaVersion'='opengeo.observable-build-request.1.0.0'
     AND job.purpose='preview' AND job.request->>'purpose'='preview'
     AND job.request->>'frameworkVersion'='1.13.4' AND job.request->>'networkPolicy'='deny_all'
     AND NOT job.request ? 'outputRepresentation' AND NOT job.request ? 'outputProfile'
     AND (job.request#>>'{resourceLimits,maxOutputBytes}')::bigint BETWEEN 1 AND 33554432
     AND (job.request#>>'{resourceLimits,maxOutputFiles}')::integer BETWEEN 1 AND 512
     AND job.result->>'schemaVersion'='opengeo.observable-build-result.1.0.0'
     AND NOT job.result ? 'outputRepresentation'
     AND jsonb_typeof(job.result#>'{outputManifest,files}')='array'
     AND jsonb_array_length(job.result#>'{outputManifest,files}') BETWEEN 1 AND 512))
   AND NOT job.request ? 'artifactInputsChecksumSha256' AND job.request->>'distributionApprovalId' IS NULL
   AND job.request->>'distributionApprovalChecksumSha256' IS NULL
   AND job.request->>'sourceManifestChecksumSha256'=revision.manifest_checksum_sha256
   AND job.request->>'sourceManifestChecksumSha256'=approval.manifest->>'sourceManifestChecksumSha256'
   AND job.request->>'compilerImageDigest'=approval.manifest->>'compilerImageDigest'
   AND job.result->>'buildJobId'=job.id::text
   AND job.result->>'requestChecksumSha256'=job.request_checksum_sha256
   AND job.result->>'outputTreeChecksumSha256' ~ '^[0-9a-f]{64}$'
   AND job.result->>'inputManifestChecksumSha256'=revision.manifest_checksum_sha256
   AND job.result->>'compilerImageDigest'=job.request->>'compilerImageDigest'
   AND app.observable_distribution_approval_current_for_org(job.organization_id,approval.id));
$$;

CREATE OR REPLACE FUNCTION app.require_observable_review_distribution(p_job uuid,p_approval uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app SET row_security=off AS $$
DECLARE manifest jsonb; request jsonb;
BEGIN
 IF EXISTS(SELECT 1 FROM app.observable_input_distribution_approvals approval WHERE approval.id=p_approval
   AND approval.manifest->>'schemaVersion'='opengeo.observable-input-distribution-approval.3.0.0') THEN
  IF NOT app.observable_original_distribution_matches_review(p_job,p_approval)
  THEN RAISE EXCEPTION 'Exact original asset distribution approval required for publication' USING ERRCODE='23514'; END IF;
  RETURN p_approval;
 END IF;
 SELECT revision.manifest,job.request INTO manifest,request FROM app.observable_build_jobs job
  JOIN app.observable_source_revisions revision ON revision.organization_id=job.organization_id AND revision.id=job.source_revision_id WHERE job.id=p_job;
 IF coalesce(jsonb_array_length(manifest->'dataAttachments'),0)=0
  AND coalesce(jsonb_array_length(manifest->'referencedFiles'),0)=0 AND request->>'artifactInputsChecksumSha256' IS NULL THEN
  IF p_approval IS NOT NULL THEN RAISE EXCEPTION 'Unexpected input distribution approval' USING ERRCODE='23514'; END IF;
  RETURN NULL;
 END IF;
 IF p_approval IS NULL OR NOT app.observable_distribution_matches_build(p_job,p_approval)
 THEN RAISE EXCEPTION 'Exact input distribution approval required for publication' USING ERRCODE='23514'; END IF;
 RETURN p_approval;
END;
$$;

-- Standard Framework trees keep all their private source pins for withdrawal.
-- The larger projection applies only to a mount carrying approved originals;
-- historical plans retain the existing eight-file bound.
DO $$
DECLARE definition text; anchor text:='  IF jsonb_array_length(files) > 8 THEN';
BEGIN
 definition:=pg_get_functiondef('app.framework_publication_withdrawal_plan(jsonb,text,jsonb,boolean)'::regprocedure);
 IF (length(definition)-length(replace(definition,anchor,'')))/length(anchor)<>1
 THEN RAISE EXCEPTION 'Unexpected original asset withdrawal projection'; END IF;
 EXECUTE replace(definition,anchor,'  IF (CASE WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(files) entry WHERE entry->>''kind''=''original-asset'')
    THEN jsonb_array_length(files)>516
      OR (SELECT count(*) FROM jsonb_array_elements(files) entry WHERE entry->>''kind''=''original-asset'')>4
      OR (SELECT count(*) FROM jsonb_array_elements(files) entry WHERE entry->>''kind'' IS DISTINCT FROM ''original-asset'')>512
    ELSE jsonb_array_length(files)>8 END) THEN');
END;
$$;

CREATE FUNCTION app.observable_review_distribution_is_current(p_job uuid,p_approval uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,app SET row_security=off AS $$
BEGIN
 PERFORM app.require_observable_review_distribution(p_job,p_approval);
 RETURN EXISTS(SELECT 1 FROM app.observable_build_jobs WHERE id=p_job);
EXCEPTION WHEN check_violation THEN RETURN false;
END;
$$;

-- Sibling mounts retain their own original approval when a composed release is
-- copied forward. Recheck every retained proof, including after a lease resumes.
CREATE FUNCTION app.observable_publication_original_plan_is_current(p_review uuid,p_plan jsonb)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,app SET row_security=off AS $$
DECLARE organization uuid; file jsonb; source jsonb; proof jsonb; approval app.observable_input_distribution_approvals%ROWTYPE;
BEGIN
 IF p_plan IS NULL THEN RETURN true; END IF;
 SELECT organization_id INTO organization FROM app.framework_publication_reviews WHERE id=p_review;
 IF NOT FOUND OR jsonb_typeof(p_plan->'files') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
 FOR file IN SELECT value FROM jsonb_array_elements(p_plan->'files') WHERE value->>'kind'='original-asset' LOOP
  source:=file->'source'; proof:=source->'originalApproval';
  IF jsonb_typeof(proof) IS DISTINCT FROM 'object' OR proof-ARRAY['id','manifestChecksumSha256']<>'{}'
   OR NOT proof ?& ARRAY['id','manifestChecksumSha256'] OR jsonb_typeof(source->'originalAsset') IS DISTINCT FROM 'object'
  THEN RETURN false; END IF;
  SELECT * INTO approval FROM app.observable_input_distribution_approvals
   WHERE organization_id=organization AND id=(proof->>'id')::uuid;
  IF NOT FOUND OR approval.manifest_checksum_sha256 IS DISTINCT FROM proof->>'manifestChecksumSha256'
   OR approval.manifest->>'schemaVersion' IS DISTINCT FROM 'opengeo.observable-input-distribution-approval.3.0.0'
   OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(approval.manifest->'originalAssets') asset WHERE asset=source->'originalAsset')
   OR NOT app.observable_distribution_approval_current_for_org(organization,approval.id)
  THEN RETURN false; END IF;
 END LOOP;
 RETURN true;
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR check_violation OR invalid_parameter_value THEN RETURN false;
END;
$$;

-- A source-only build may now carry a review-only approval. Revalidate that
-- selected decision at every claim, resume, seal, checkpoint and activation.
-- The existing lease/revocation/withdrawal/resume payload code stays intact.
DO $$
DECLARE definition text;
 anchor text:='(coalesce(jsonb_array_length(revision.manifest->''dataAttachments''),0)=0 AND coalesce(jsonb_array_length(revision.manifest->''referencedFiles''),0)=0 AND build.request->>''artifactInputsChecksumSha256'' IS NULL OR app.observable_distribution_matches_build(build.id,(SELECT approval_id FROM app.observable_publication_input_approvals WHERE review_id=review.id)))';
 adopted_anchor text:='(coalesce(jsonb_array_length(revision.manifest->''dataAttachments''),0)=0 AND build.request->>''artifactInputsChecksumSha256'' IS NULL OR app.observable_distribution_matches_build(build.id,(SELECT approval_id FROM app.observable_publication_input_approvals WHERE review_id=review.id)))';
BEGIN
 definition:=pg_get_functiondef('app.framework_publisher_authorized(uuid)'::regprocedure);
 IF position(anchor IN definition)=0 THEN anchor:=adopted_anchor; END IF;
 IF (length(definition)-length(replace(definition,anchor,'')))/length(anchor)<>1
 THEN RAISE EXCEPTION 'Unexpected publisher distribution guard; original asset publication was not changed'; END IF;
 EXECUTE replace(definition,anchor,'app.observable_review_distribution_is_current(build.id,(SELECT approval_id FROM app.observable_publication_input_approvals WHERE review_id=review.id))');
 definition:=pg_get_functiondef('app.seal_framework_publication_plan(uuid,uuid,jsonb,jsonb)'::regprocedure);
 anchor:='  IF p_plan->>''reviewId'' IS DISTINCT FROM p_review::text';
 IF (length(definition)-length(replace(definition,anchor,'')))/length(anchor)<>1
 THEN RAISE EXCEPTION 'Unexpected original asset publication seal'; END IF;
 EXECUTE replace(definition,anchor,'  IF NOT app.observable_publication_original_plan_is_current(p_review,p_plan)
  THEN RAISE EXCEPTION ''Original asset publication approval unavailable or changed'' USING ERRCODE=''23514''; END IF;
'||anchor);
 definition:=pg_get_functiondef('app.authorize_framework_publication(uuid,uuid)'::regprocedure);
 anchor:='AND (job.plan IS NULL OR NOT EXISTS (';
 IF (length(definition)-length(replace(definition,anchor,'')))/length(anchor)<>1
 THEN RAISE EXCEPTION 'Unexpected original asset publication resume authority'; END IF;
 EXECUTE replace(definition,anchor,'AND app.observable_publication_original_plan_is_current(p_review,job.plan)
      '||anchor);
END;
$$;

REVOKE ALL ON FUNCTION app.observable_original_asset_pin_for_actor(uuid,uuid,uuid,uuid,integer),
 app.validate_observable_original_distribution(uuid,uuid,uuid,uuid,uuid,jsonb),
 app.observable_original_distribution_matches_review(uuid,uuid),app.observable_review_distribution_is_current(uuid,uuid),
 app.observable_publication_original_plan_is_current(uuid,jsonb),
 app.observable_original_asset_pin(uuid,uuid,uuid,uuid,integer)
 FROM PUBLIC,opengeo_runtime,opengeo_worker,opengeo_connector,opengeo_observable_coordinator,opengeo_framework_publisher;
GRANT EXECUTE ON FUNCTION app.observable_original_asset_pin(uuid,uuid,uuid,uuid,integer) TO opengeo_runtime;

COMMIT;
