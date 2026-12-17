import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {after, before, it} from "node:test";
import {PGlite} from "@electric-sql/pglite";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {fileURLToPath} from "node:url";

let db;
const org="10000000-0000-4000-8000-000000000001", other="10000000-0000-4000-8000-000000000002";
const user="20000000-0000-4000-8000-000000000001", dataset="30000000-0000-4000-8000-000000000001";
const second="30000000-0000-4000-8000-000000000002";
before(async()=>{
  db=new PGlite();
  for(const file of ["0001_platform_foundation.sql","0002_membership_invitations.sql","0003_managed_ingestion_foundation.sql","0004_worker_execution_boundary.sql","0005_catalog_access.sql","0006_governed_external_sources.sql"]){
    const sql=await readFile(new URL("../migrations/"+file,import.meta.url),"utf8");
    await db.exec(sql.replace(/^CREATE EXTENSION IF NOT EXISTS (?:pgcrypto|postgis);\n/gm,""));
  }
  const governance=await readFile(new URL("../migrations/0009_governed_resources.sql",import.meta.url),"utf8");
  await db.exec(governance.match(/CREATE FUNCTION app.reject_governed_resource_history_mutation\(\)[\s\S]+?\$\$;/)[0]);
  await db.exec(await readFile(new URL("../migrations/0105_dataset_knowledge.sql",import.meta.url),"utf8"));
  await db.exec(`INSERT INTO app.users(id,cognito_subject,email,display_name)VALUES('${user}','canonical-owner','canonical@example.test','Owner');
    INSERT INTO app.organizations(id,name,slug,created_by)VALUES('${org}','Canonical','canonical','${user}'),('${other}','Other','canonical-other','${user}');
    INSERT INTO app.organization_memberships(organization_id,user_id,role)VALUES('${org}','${user}','admin');
    SELECT set_config('app.organization_id','${org}',false),set_config('app.user_id','${user}',false);`);
  for (const file of ["0203_canonical_dataset_layers.sql","0207_source_query_identity.sql","0208_curated_source_relationships.sql","0209_catalog_search_vector.sql"]) await db.exec(await readFile(new URL("../migrations/"+file,import.meta.url),"utf8"));
});
after(()=>db.close());

async function searchStatements(filters={}) {
  const python=String.raw`
import asyncio,json,sys
from uuid import UUID
from opengeo_api.canonical_resources import CanonicalResourceRepository
from opengeo_api.source_identity import source_candidates, sync_source_identities
from opengeo_api.framework_publisher import _jsonb_checksum
from opengeo_api.tenant_database import TenantContext
filters=json.loads(sys.argv[3])
sync=filters.get('_sync',False)
identity={'identityVersion':1,'protocol':'xyz','endpoint':'https://mirror.example.test/{z}/{x}/{y}.png','selectors':{}}
class Tx:
 def __init__(self): self.calls=[]
 async def execute(self,sql,args=()): self.calls.append([sql,list(args)]); return 1
 async def fetch_all(self,sql,args=()): self.calls.append([sql,list(args)]); return []
 async def fetch_one(self,sql,args=()):
  self.calls.append([sql,list(args)])
  if sync and 'SELECT document,encode' in sql: return (identity,_jsonb_checksum(identity))
  if sync: return None
  return (False,) if 'catalog_search_dirty dirty' in sql else (0,'')
class Executor:
 async def run(self,context,operation): return await operation(tx)
class Ingestion:
 async def _run(self,context,operation): return await operation(tx)
tx=Tx();repo=CanonicalResourceRepository(Executor(),Ingestion())
filters=json.loads(sys.argv[3]);context=TenantContext(UUID(sys.argv[1]),UUID(sys.argv[2]))
if filters.pop('_sync',False):
 document={'metadata':{'curated':[{'subject':'resource','property':'urn:opengeo:knowledge:source-identity',
  'provenance':'curator_asserted','evidence':['urn:evidence:mirror'], 'value':{'profileVersion':'1.0.0',
   'relation':'mirror','sourceRevision':1,'selector':{'kind':'endpoint','protocol':'xyz',
    'url':identity['endpoint'],'configuration':{}}}}]}}
 asyncio.run(sync_source_identities(tx,context,UUID('30000000-0000-4000-8000-000000000001'),1,document))
elif filters.pop('_source',False):
 asyncio.run(source_candidates(tx,context,UUID('50000000-0000-4000-8000-000000000001'),'xyz',filters.pop('_url','https://example.test/{z}/{x}/{y}.png'),{}))
else:
 asyncio.run(repo.search(context,**filters))
print(json.dumps(tx.calls,default=lambda value: value.obj if hasattr(value,"obj") else str(value)))
`;
  const {stdout}=await promisify(execFile)(fileURLToPath(new URL("../../services/api/.venv/bin/python",import.meta.url)),
    ["-c",python,user,org,JSON.stringify(filters)],{cwd:fileURLToPath(new URL("../../",import.meta.url)),
      env:{...process.env,PYTHONPATH:`services/api/src${process.env.PYTHONPATH?":"+process.env.PYTHONPATH:""}`},encoding:"utf8"});
  return JSON.parse(stdout);
}

async function runSearch(filters={}){
  const output=[];
  for(const [statement,parameters]of await searchStatements(filters)){
    let index=0;output.push((await db.query(statement.replaceAll(/%s/g,()=>"$"+(++index)),parameters)).rows);
  }
  return output;
}

it("source identity preserves layers, query selections and paths but excludes display choices",async()=>{
  const key=async(type,url,config={})=>(await db.query("SELECT app.source_identity_document($1,$2,$3) AS id",[type,url,config])).rows[0].id;
  assert.deepEqual(await key("xyz","https://EXAMPLE.test/Tile/{z}/{x}/{y}",{attribution:"A",max_zoom:8}),await key("xyz","https://example.test/Tile/{z}/{x}/{y}",{attribution:"B",max_zoom:9}));
  assert.notDeepEqual(await key("wfs","https://example.test/wfs",{type_name:"ns:Road"}),await key("wfs","https://example.test/wfs",{type_name:"ns:road"}));
  assert.notDeepEqual(await key("arcgis","https://example.test/FeatureServer/1"),await key("arcgis","https://example.test/FeatureServer/2"));
  assert.notDeepEqual(await key("xyz","https://example.test/tile?edition=1"),await key("xyz","https://example.test/tile?edition=2"));
  assert.equal(await key("xyz","https://example.test/tile?token=secret"),null);
});

it("new sources have independent persistent Layers and source writes enforce canonical uniqueness",async()=>{
  for(const id of [dataset,second])await db.query(`INSERT INTO app.datasets(id,organization_id,name,classification,format,source_type,status,owner_user_id,created_by,updated_by)VALUES($1,$2,'Tiles','internal','xyz','xyz','active',$3,$3,$3)`,[id,org,user]);
  for(const id of [dataset,second])await db.query("INSERT INTO app.external_sources(organization_id,dataset_id,source_type,created_by)VALUES($1,$2,'xyz',$3)",[org,id,user]);
  const insert="INSERT INTO app.external_source_revisions(organization_id,dataset_id,version_number,source_url,configuration,created_by)VALUES($1,$2,1,'https://example.test/{z}/{x}/{y}.png','{}',$3)";
  await db.query(insert,[org,dataset,user]);
  await assert.rejects(db.query(insert,[org,second,user]),/Source registration unavailable/);
  const layer=(await db.query("SELECT * FROM app.dataset_layers WHERE dataset_id=$1",[dataset])).rows[0];
  assert.notEqual(layer.id,dataset);assert.equal(layer.is_default,true);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.dataset_layer_revisions WHERE layer_id=$1",[layer.id])).rows[0].n,1);
  assert.equal((await db.query("SELECT descriptor->>'dataMode' mode FROM app.dataset_distributions WHERE dataset_id=$1",[dataset])).rows[0].mode,"live_unpinned");
  await assert.rejects(db.exec("UPDATE app.dataset_layer_revisions SET version_number=3"),/immutable/);
});

it("composite foreign keys and RLS fence Layer, distribution and identity storage",async()=>{
  const layer=(await db.query("SELECT id FROM app.dataset_layers WHERE dataset_id=$1",[dataset])).rows[0].id;
  await assert.rejects(db.query("INSERT INTO app.dataset_layer_revisions(organization_id,layer_id,dataset_id,version_number,definition,created_by)VALUES($1,$2,$3,2,'{}',$4)",[org,layer,second,user]),/foreign key/);
  await db.exec("SET ROLE opengeo_runtime");
  assert.equal((await db.query("SELECT count(*)::int n FROM app.dataset_layers")).rows[0].n,2);
  await db.query("SELECT set_config('app.organization_id',$1,false)",[other]);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.dataset_layers")).rows[0].n,0);
  await assert.rejects(db.query("INSERT INTO app.dataset_layers(organization_id,id,dataset_id,created_by)VALUES($1,gen_random_uuid(),$2,$3)",[org,dataset,user]),/row-level security/);
  await db.exec("RESET ROLE");await db.query("SELECT set_config('app.organization_id',$1,false)",[org]);
});

it("actual repository SQL filters facets and counts under current authority without map expansion",async()=>{
  await db.exec("CREATE FUNCTION app.catalog_default_visible(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$");
  await db.exec("CREATE FUNCTION app.effective_project_role(project uuid) RETURNS text LANGUAGE sql AS $$ SELECT role::text FROM app.project_memberships WHERE project_id=project AND user_id=app.current_user_id() $$");
  const [resolved]=await runSearch({_source:true});
  assert.equal(resolved.length,1);assert.equal(resolved[0].id,dataset);assert.equal(resolved[0].visible,true);
  const document={claims:[{subject:"resource",property:"urn:opengeo:knowledge:es-theme",tier:"curated",
    label:"Habitats",conceptUri:"urn:opengeo:es-theme:biodiversity.habitats",broader:"urn:opengeo:es-theme:biodiversity",
    fingerprint:"a".repeat(64),evidence:[]}],reviewedText:"Habitats"};
  await db.query("INSERT INTO app.catalog_search_projection(organization_id,dataset_id,knowledge_revision,document,search_text)VALUES($1,$2,1,$3,'Habitats')",[org,dataset,document]);
  const [rows,count,facets]=await runSearch({themes:["biodiversity"],reviewed_only:true});
  assert.equal(rows.length,1);assert.equal(rows[0].id,dataset);assert.equal(Number(count[0].count),1);
  assert.equal(Number(facets[0].count),1,"one Dataset, not its Layer occurrences");
  document.claims[0].tier="inferred";document.reviewedText="";
  await db.query("UPDATE app.catalog_search_projection SET document=$1 WHERE dataset_id=$2",[document,dataset]);
  assert.equal((await runSearch({themes:["biodiversity"],reviewed_only:true}))[0].length,0);
  assert.equal((await runSearch({themes:["biodiversity"],reviewed_only:false}))[0].length,1);
  const reader="20000000-0000-4000-8000-000000000003";
  await db.query("INSERT INTO app.users(id,cognito_subject,email,display_name)VALUES($1,'canonical-reader','reader@example.test','Reader')",[reader]);
  await db.query("INSERT INTO app.organization_memberships(organization_id,user_id,role)VALUES($1,$2,'member')",[org,reader]);
  await db.query("SELECT set_config('app.user_id',$1,false)",[reader]);
  assert.equal((await runSearch({themes:["biodiversity"]}))[0].length,0);
  const deniedText=await runSearch({query:"Tiles habitats"});
  assert.equal(deniedText[0].length,0);assert.equal(Number(deniedText[1][0].count),0);assert.equal(deniedText[2].length,0,
    "indexed candidates do not expose unauthorized result counts or facets");
  await db.query("INSERT INTO app.dataset_permissions(organization_id,dataset_id,user_id,role,granted_by)VALUES($1,$2,$3,'view',$4)",[org,dataset,reader,user]);
  assert.equal((await runSearch({themes:["biodiversity"]}))[0].length,1);
  assert.equal((await runSearch({query:"Tiles habitats"}))[0].length,1);
  await db.query("DELETE FROM app.dataset_permissions WHERE dataset_id=$1 AND user_id=$2",[dataset,reader]);
  const after=await runSearch({themes:["biodiversity"]});assert.equal(after[0].length,0);assert.equal(Number(after[1][0].count),0);assert.equal(after[2].length,0);
  await db.query("SELECT set_config('app.user_id',$1,false)",[user]);
  document.claims[0].tier="curated";
  document.claims[0].searchText="Habitats Biodiversity and habitats";
  document.reviewedText="Habitats Biodiversity and habitats";
  document.claims.unshift(...Array.from({length:9},(_,i)=>({subject:"resource",property:"urn:other:"+i,
    tier:"normalized",label:"Unrelated metadata",fingerprint:"b".repeat(64),evidence:[]})));
  await db.query("UPDATE app.catalog_search_projection SET document=$1,search_text=$2 WHERE dataset_id=$3",[document,document.reviewedText,dataset]);
  const [explained]=await runSearch({query:"biodiversity",reviewed_only:true});
  assert.equal(explained.length,1);
  assert.equal(explained[0].jsonb_build_object.claims.length,1,"select matching explanations before bounding the summary");
  assert.equal(explained[0].jsonb_build_object.claims[0].conceptUri,"urn:opengeo:es-theme:biodiversity.habitats");
  assert.equal(Object.hasOwn(explained[0].jsonb_build_object.claims[0],"searchText"),false,"full indexing text stays off result summaries");
  assert.equal((await runSearch({query:"Tiles biodiversity",reviewed_only:true}))[0].length,1,
    "indexed candidates retain conjunctions split across record and knowledge text");
  assert.equal((await runSearch({query:"Tiles absentword"}))[0].length,0,
    "any-word candidates do not weaken the final full-text conjunction");
  assert.equal((await runSearch({query:dataset}))[0].length,1,"exact Dataset IDs remain searchable");
  document.reviewedText="";document.claims.at(-1).tier="inferred";
  await db.query("UPDATE app.catalog_search_projection SET document=$1 WHERE dataset_id=$2",[document,dataset]);
  assert.equal((await runSearch({query:"Tiles biodiversity",reviewed_only:true}))[0].length,0,
    "candidate metadata never bypasses reviewed-only filtering");
});

it("deterministic intake has an independent bounded account reservation and actor RLS", async () => {
  for (const file of ["0202_ai_assistance.sql", "0204_durable_source_intake.sql"]) await db.exec(await readFile(new URL("../migrations/" + file, import.meta.url), "utf8"));
  const library = "50000000-0000-4000-8000-000000000001", reader = "20000000-0000-4000-8000-000000000003";
  await db.query("INSERT INTO app.projects(id,organization_id,name,created_by)VALUES($1,$2,'Intake library',$3)", [library,org,user]);
  await db.exec("SET ROLE opengeo_runtime");
  const reserve = async () => (await db.query("SELECT app.reserve_source_intake_run($1,$2) AS allowed",[org,library])).rows[0].allowed;
  assert.equal(await reserve(), true, "no AI connection, model key or authored map exists");
  await db.query("SELECT set_config('app.user_id',$1,false)",[reader]);
  assert.equal(await reserve(), false,"account membership alone cannot write a library");
  await db.exec("RESET ROLE");
  await db.query("INSERT INTO app.project_memberships(organization_id,project_id,user_id,role)VALUES($1,$2,$3,'editor')",[org,library,reader]);
  await db.exec("SET ROLE opengeo_runtime");
  assert.equal(await reserve(),true);
  await db.query("SELECT set_config('app.user_id',$1,false)",[user]);
  const run = "70000000-0000-4000-8000-000000000001";
  const insert = `INSERT INTO app.ai_runs(id,organization_id,user_id,project_id,request_hash,request,context,evidence,connection_revision)
    VALUES($1,$2,$3,$4,repeat('a',64),'{"workflow_kind":"source_intake","seeds":[]}','{}','{}',0)`;
  await db.query(insert,[run,org,user,library]);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.ai_runs")).rows[0].n,1);
  await db.query("SELECT set_config('app.user_id',$1,false)",[reader]);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.ai_runs")).rows[0].n,0,"library editors cannot read another actor's seed text");
  await assert.rejects(db.query(insert,["70000000-0000-4000-8000-000000000002",org,user,library]),/row-level security/);
  await db.query("SELECT set_config('app.user_id',$1,false)",[user]);
  for(let n=2;n<=40;n++) await db.query(insert,[`70000000-0000-4000-8000-${String(n).padStart(12,"0")}`,org,user,library]);
  assert.equal(await reserve(),false,"all actor reservations count toward the same daily cap");
  await db.exec("RESET ROLE");
  await db.query("INSERT INTO app.ai_connections(organization_id,revision,settings,secret_reference,secret_version_id,updated_by)VALUES($1,1,'{\"enabled\":true,\"limits\":{\"max_runs_per_day\":1}}','opaque',$2,$3)",[org,run,user]);
  assert.equal((await db.query("SELECT app.reserve_ai_run($1,1) AS allowed",[org])).rows[0].allowed,true,"deterministic reservations do not consume the independent model cap");
});

it("existing Artifact releases keep an immutable legacy viewer pin across additive migration", async()=>{
  const {createHash}=await import("node:crypto");
  await db.exec("CREATE TABLE app.project_artifact_versions(organization_id uuid,artifact_id uuid,version_number integer,PRIMARY KEY(organization_id,artifact_id,version_number))");
  await db.exec(await readFile(new URL("../migrations/0125_project_artifact_releases.sql",import.meta.url),"utf8"));
  await db.query("INSERT INTO app.project_artifact_versions VALUES($1,$2,1)",[org,dataset]);
  const insert="INSERT INTO app.project_artifact_releases(organization_id,artifact_id,version_number,title,license,attribution,created_by)VALUES($1,$2,1,'Snapshot','CC0-1.0','Synthetic',$3) RETURNING id";
  const old=(await db.query(insert,[org,dataset,user])).rows[0].id;
  await db.exec(await readFile(new URL("../migrations/0205_artifact_viewer_versions.sql",import.meta.url),"utf8"));
  const row=(await db.query("SELECT viewer_version,viewer_runtime_sha256 FROM app.project_artifact_releases WHERE id=$1",[old])).rows[0];
  const legacy=await readFile(new URL("../../services/api/src/opengeo_api/project_module_v1.py",import.meta.url));
  assert.equal(row.viewer_version,1);assert.equal(row.viewer_runtime_sha256,createHash("sha256").update(legacy).digest("hex"));
  await assert.rejects(db.query("UPDATE app.project_artifact_releases SET viewer_version=2 WHERE id=$1",[old]),/only release revocation/);
  await db.exec("SET ROLE opengeo_runtime");await db.query("SELECT set_config('app.organization_id',$1,false)",[other]);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.project_artifact_releases")).rows[0].n,0);
  await db.exec("RESET ROLE");await db.query("SELECT set_config('app.organization_id',$1,false)",[org]);
});

it("graph withdrawal migration permits the one managed manifest while retaining finite bounds",async()=>{
  const sql=await readFile(new URL("../migrations/0182_framework_publication_withdrawal_delivery.sql",import.meta.url),"utf8");
  await db.exec(sql.match(/CREATE FUNCTION app\.framework_publication_withdrawal_plan\([\s\S]+?\$\$;/)[0]);
  const originals=await readFile(new URL("../migrations/0199_publication_original_assets.sql",import.meta.url),"utf8");
  await db.exec(originals.match(/DO \$\$\nDECLARE definition text; anchor text:='  IF jsonb_array_length\(files\) > 8 THEN';[\s\S]+?\$\$;/)[0]);
  const document=n=>({files:Array.from({length:n},(_,i)=>({path:`file-${i}.html`,kind:"copy"}))});
  const run=async n=>db.query("SELECT app.framework_publication_withdrawal_plan($1,'/','[\"/\"]',false)",[document(n)]);
  await assert.rejects(run(9),/limit exceeded/);
  await db.exec(await readFile(new URL("../migrations/0206_publication_graph_withdrawal.sql",import.meta.url),"utf8"));
  await run(9);await assert.rejects(run(10),/limit exceeded/);
});

it("encoded source selectors stay distinct while decoded credential names are excluded",async()=>{
  const key=async url=>(await db.query("SELECT app.source_identity_document('xyz',$1,'{}') identity",[url])).rows[0].identity;
  const base="https://example.test/Case/{z}/{x}/{y}.png";
  const a=await key(base+"?filter=code%3D001%26year%3D2020");
  assert.equal(a.endpoint,base+"?filter=code%3D001%26year%3D2020");
  assert.notDeepEqual(a,await key(base+"?filter=code%3D002%26year%3D2020"));
  for(const name of ["token","%74oken","%2574oken","API%5fKey","X-Amz-Signature"])
    assert.equal(await key(base+"?"+name+"=synthetic"),null);
});

it("reviewed aliases use the actual projection/resolver SQL and remain explicit after source changes",async()=>{
  const url="https://mirror.example.test/{z}/{x}/{y}.png";
  await db.query("INSERT INTO app.dataset_knowledge_revisions(organization_id,dataset_id,version_number,document,created_by)VALUES($1,$2,1,'{\"schemaVersion\":\"1.0.0\"}',$3)",[org,dataset,user]);
  for(const [sql,args]of await searchStatements({_sync:true})){
    let i=0;await db.query(sql.replaceAll(/%s/g,()=>"$"+(++i)),args);
  }
  const [matched]=await runSearch({_source:true,_url:url});
  assert.equal(matched.length,1);assert.equal(matched[0].id,dataset);assert.equal(matched[0].current_identity,true);
  await db.query("INSERT INTO app.external_source_revisions(organization_id,dataset_id,version_number,source_url,configuration,created_by)VALUES($1,$2,2,'https://example.test/{z}/{x}/{y}.png','{}',$3)",[org,dataset,user]);
  const [historical]=await runSearch({_source:true,_url:url});
  assert.equal(historical.length,1);assert.equal(historical[0].id,dataset);assert.equal(historical[0].current_identity,false);
  await assert.rejects(db.query("INSERT INTO app.external_source_revisions(organization_id,dataset_id,version_number,source_url,configuration,created_by)VALUES($1,$2,1,$3,'{}',$4)",[org,second,url,user]),/Source registration unavailable/);
  await db.exec("SET ROLE opengeo_runtime");await db.query("SELECT set_config('app.organization_id',$1,false)",[other]);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.dataset_source_aliases")).rows[0].n,0);
  await db.exec("RESET ROLE");await db.query("SELECT set_config('app.organization_id',$1,false)",[org]);
});

it("operational paging/schema changes and omitted XYZ defaults do not duplicate logical resources",async()=>{
  const key=async(type,url,config)=>(await db.query("SELECT app.source_identity_document($1,$2,$3) identity",[type,url,config])).rows[0].identity;
  const xyz="https://example.test/{z}/{x}/{y}.png",arcgis="https://example.test/rest/FeatureServer/0";
  assert.deepEqual(await key("xyz",xyz,{}),await key("xyz",xyz,{scheme:"xyz"}));
  assert.notDeepEqual(await key("xyz",xyz,{}),await key("xyz",xyz,{scheme:"tms"}));
  assert.deepEqual(await key("arcgis",arcgis,{page_size:100,fields:["ID"],object_id_field:"ID"}),await key("arcgis",arcgis,{page_size:2000,fields:["ID","NEW"],object_id_field:"ID"}));
  assert.notDeepEqual(await key("wfs","https://example.test/wfs",{type_name:"ns:roads"}),await key("wfs","https://example.test/wfs",{type_name:"ns:rivers"}));
});

it("identity migration preserves newly ambiguous legacy Dataset records instead of merging them",async()=>{
  const initial=await readFile(new URL("../migrations/0203_canonical_dataset_layers.sql",import.meta.url),"utf8");
  const oldFunction=initial.match(/CREATE FUNCTION app\.source_identity_document\([\s\S]+?\$\$;/)[0];
  await db.exec(oldFunction.replace("CREATE FUNCTION","CREATE OR REPLACE FUNCTION"));
  const ids=["30000000-0000-4000-8000-0000000000a1","30000000-0000-4000-8000-0000000000a2"];
  const url="https://legacy-default.example.test/{z}/{x}/{y}.png";
  for(const [index,id] of ids.entries()){
    await db.query("INSERT INTO app.datasets(id,organization_id,name,classification,format,source_type,status,owner_user_id,created_by,updated_by)VALUES($1,$2,'Legacy','internal','xyz','xyz','active',$3,$3,$3)",[id,org,user]);
    await db.query("INSERT INTO app.external_sources(organization_id,dataset_id,source_type,created_by)VALUES($1,$2,'xyz',$3)",[org,id,user]);
    await db.query("INSERT INTO app.external_source_revisions(organization_id,dataset_id,version_number,source_url,configuration,created_by)VALUES($1,$2,1,$3,$4,$5)",[org,id,url,index?{scheme:"xyz"}:{},user]);
  }
  const snapshot=async()=>(await db.query("SELECT dataset.id,owner_user_id,layer.id layer_id FROM app.datasets dataset JOIN app.dataset_layers layer ON layer.dataset_id=dataset.id WHERE dataset.id=ANY($1::uuid[]) ORDER BY dataset.id",[ids])).rows;
  const before=await snapshot();
  const upgrade=await readFile(new URL("../migrations/0207_source_query_identity.sql",import.meta.url),"utf8");
  await db.exec("BEGIN;"+upgrade.slice(upgrade.indexOf("CREATE OR REPLACE FUNCTION app.source_identity_document")));
  assert.deepEqual(await snapshot(),before);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.dataset_source_identities WHERE dataset_id=ANY($1::uuid[])",[ids])).rows[0].n,0);
  const [candidates]=await runSearch({_source:true,_url:url});
  assert.deepEqual(candidates.map(row=>row.id).sort(),ids);
});
