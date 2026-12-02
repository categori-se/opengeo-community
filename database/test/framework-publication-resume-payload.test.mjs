import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {PGlite} from '@electric-sql/pglite';

test('sealed publication resumes fit the transport limit without changing initial proof or call authority', async () => {
  const db=new PGlite();
  try {
    // Isolate the real SQL rewrite against PostgreSQL function/security metadata.
    // Payload sizes reproduce the observed production response-size failure.
    await db.exec(`CREATE SCHEMA app;
      CREATE ROLE opengeo_framework_publisher NOLOGIN;
      CREATE ROLE publication_viewer NOLOGIN;
      GRANT USAGE ON SCHEMA app TO opengeo_framework_publisher,publication_viewer;
      CREATE TABLE app.resume_fixture(authorized boolean,plan jsonb);
      INSERT INTO app.resume_fixture VALUES(true,NULL);
      CREATE TABLE app.framework_publication_jobs(organization_id uuid,origin_id uuid,stage text,plan jsonb,updated_at timestamptz);
      INSERT INTO app.framework_publication_jobs VALUES(
        '10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','deployed',
        jsonb_build_object('targetPrefix','releases/previous','retained',repeat('p',448000)),clock_timestamp());
      CREATE FUNCTION app.claim_framework_publication(p_review uuid,p_token uuid)
      RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app SET row_security=off AS $body$
      DECLARE j record; r record; o record; allowed boolean;
      BEGIN
        SELECT authorized INTO allowed FROM app.resume_fixture;
        SELECT plan INTO j FROM app.resume_fixture;
        IF NOT allowed OR p_review IS NULL OR p_token IS NULL THEN RETURN jsonb_build_object('status','unavailable'); END IF;
        SELECT '10000000-0000-4000-8000-000000000001'::uuid AS organization_id,'releases/previous'::text AS previous_release_prefix INTO r;
        SELECT '20000000-0000-4000-8000-000000000001'::uuid AS id INTO o;
        RETURN jsonb_build_object('status','claimed','build_result',repeat('b',109138),'source_manifest',repeat('s',80304),
          'previous_release_plan', (SELECT prior.plan FROM app.framework_publication_jobs prior
          WHERE prior.organization_id=r.organization_id AND prior.origin_id=o.id AND prior.stage='deployed'
          AND prior.plan->>'targetPrefix'=r.previous_release_prefix ORDER BY prior.updated_at DESC LIMIT 1), 'plan', j.plan);
      END;
      $body$;
      REVOKE ALL ON FUNCTION app.claim_framework_publication(uuid,uuid) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION app.claim_framework_publication(uuid,uuid) TO opengeo_framework_publisher;`);
    const call=async()=> (await db.query(`SELECT app.claim_framework_publication(
      '30000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001') AS value`)).rows[0].value;
    const security=async()=> (await db.query(`SELECT proowner,proacl,prosecdef,proconfig,provolatile,proisstrict,proparallel,proleakproof
      FROM pg_proc WHERE oid='app.claim_framework_publication(uuid,uuid)'::regprocedure`)).rows[0];
    const initial=await call(),beforeSecurity=await security();
    await db.exec(`UPDATE app.resume_fixture SET plan=jsonb_build_object('sealed',repeat('c',412883));`);
    const oversized=await call();assert.ok(Buffer.byteLength(JSON.stringify(oversized))>1048576);
    await db.exec(await readFile(new URL('../migrations/0198_framework_publication_resume_payload.sql',import.meta.url),'utf8'));
    const resumed=await call();assert.ok(Buffer.byteLength(JSON.stringify(resumed))<1048576);
    assert.equal(resumed.previous_release_plan,null);
    assert.deepEqual({...resumed,previous_release_plan:oversized.previous_release_plan},oversized);
    assert.deepEqual(await security(),beforeSecurity);
    await db.exec('UPDATE app.resume_fixture SET plan=NULL');assert.deepEqual(await call(),initial);
    await db.exec('UPDATE app.resume_fixture SET authorized=false');assert.deepEqual(await call(),{status:'unavailable'});
    await db.exec('SET ROLE publication_viewer');await assert.rejects(call,/permission denied/);await db.exec('RESET ROLE');
    await db.exec('SET ROLE opengeo_framework_publisher');assert.deepEqual(await call(),{status:'unavailable'});await db.exec('RESET ROLE');
    // Unexpected installed function definitions fail closed without modifying it.
    await assert.rejects(db.exec(await readFile(new URL('../migrations/0198_framework_publication_resume_payload.sql',import.meta.url),'utf8')),/Unexpected publication claim/);
    await db.exec('ROLLBACK');
  } finally {await db.close();}
});
