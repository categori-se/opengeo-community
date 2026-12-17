BEGIN;
-- Existing release URLs retain the exact historical generator. A rollback API
-- also creates v1; new code explicitly chooses and seals its supported version.
ALTER TABLE app.project_artifact_releases
 ADD COLUMN viewer_version integer NOT NULL DEFAULT 1 CHECK(viewer_version IN (1,2)),
 ADD COLUMN viewer_runtime_sha256 text NOT NULL DEFAULT '72ddf55574c0130eb78b85f73c23df466d4a2beb57ba488b4ed709b211a67658'
   CHECK(viewer_runtime_sha256 ~ '^[a-f0-9]{64}$');
COMMENT ON COLUMN app.project_artifact_releases.viewer_runtime_sha256 IS
 'SHA-256 of the retained viewer generator source, verified before serving a module; release history trigger makes the pin immutable.';
COMMIT;
