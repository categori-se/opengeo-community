import assert from "node:assert/strict";
import {afterEach, it} from "node:test";
import {JSDOM} from "jsdom";
import {parseIntakeSeeds, validateIntakeInventory} from "../src/lib/sourceIntake.js";
import {SourceIntake} from "../src/components/SourceIntake.js";
import {OpenGeoApiClient} from "../src/lib/apiClient.js";

const org="10000000-0000-4000-8000-000000000001", library="40000000-0000-4000-8000-000000000001", run="70000000-0000-4000-8000-000000000001";
const result=()=>({schema_version:"opengeo.source-intake-run.1",organization_id:org,access_container_id:library,run_id:run,state:"succeeded",lease_expired:false,resumable:false,created_at:"2026-12-15T12:00:00Z",action:"register_references",
  limits:{operations:20,worker_seconds:300,provider_requests:150,provider_bytes:10000000},usage:{operations:1,worker_seconds:60,provider_requests:0,provider_bytes:0},limitations:["Live source"],result:{schema_version:"opengeo.source-intake-result.1",complete:true,items:[{register_id:"pasted",input_id:"001",input_identity:[run,"pasted","001"],state:"registered",dataset_id:"80000000-0000-4000-8000-000000000001",data_mode:"live_unpinned"}]}});

it("CSV preserves original field values and namespaces identical row IDs across registers",()=>{
  const a=parseIntakeSeeds('input_id,url\n001,https://example.test/rest/FeatureServer/0',{registerId:"register-a",format:"csv"});
  const b=parseIntakeSeeds('input_id,url\n001,https://example.test/rest/FeatureServer/1',{registerId:"register-b",format:"csv"});
  assert.equal(a[0].input_id,"001");assert.equal(JSON.parse(a[0].original).input_id,"001");
  assert.equal(a[0].inspection.collection_ref,"0"); assert.equal(b[0].inspection.collection_ref,"1");
  assert.equal(validateIntakeInventory([...a,...b]).length,2);
  assert.throws(()=>validateIntakeInventory([...a,...a]),/unique/);
});

it("partial sources remain unresolved, query selectors survive, and WFS requires an explicit type",()=>{
  const [query]=parseIntakeSeeds("https://example.test/rest/FeatureServer/1?where=year%3D2020");
  assert.equal(query.inspection,undefined);assert.match(query.original,/where=year%3D2020/);
  const [wfs]=parseIntakeSeeds('input_id,url,source_type,collection_ref\nG01,https://example.test/wfs,wfs,ns:roads',{format:"csv"});
  assert.equal(wfs.inspection.collection_ref,"ns:roads");
  assert.equal(parseIntakeSeeds("A road inventory, provider unknown")[0].inspection,undefined);
});

it("JSON source definitions and explicit capture authority survive normalization without inferred geography",()=>{
  const row={input_id:"G01",source:{type:"wms",url:"https://example.test/wms",layers:["roads"]},capture:{source_revision:2,prior_job_id:run}};
  const [seed]=parseIntakeSeeds(JSON.stringify([row]));
  assert.deepEqual(seed.registration.source,row.source);assert.deepEqual(seed.capture,row.capture);
  assert.equal(seed.geometry,undefined);
  assert.throws(()=>parseIntakeSeeds("x".repeat(65537)),/64 KiB/);
  assert.throws(()=>validateIntakeInventory(Array.from({length:51},(_,i)=>({register_id:"a",input_id:String(i)}))),/50/);
});

it("SDK guards run, library, account and namespaced identities before delivering results",async()=>{
  let value=result(),calls=[];
  const client=new OpenGeoApiClient({tokenProvider:()=>"fixture",organizationProvider:()=>org,
    fetchImplementation:async(url,options)=>{calls.push({url,options});return new Response(JSON.stringify(value),{status:200,headers:{"content-type":"application/json"}});}});
  assert.equal((await client.getSourceIntake(library,run)).run_id,run);
  assert.match(calls[0].url,/access_container_id=/);
  value={...result(),access_container_id:run};await assert.rejects(client.getSourceIntake(library,run),/identity changed/);
  value={...result(),organization_id:library};await assert.rejects(client.getSourceIntake(library,run),/account changed/);
  value=result();value.result.items[0].input_identity=[run,"another-register","001"];
  await assert.rejects(client.getSourceIntake(library,run),/input identity changed/);
  value=result();value.usage.operations=21;await assert.rejects(client.getSourceIntake(library,run),/budget/);
});

let dom, previous;
afterEach(()=>{if(dom){if(previous)Object.defineProperty(globalThis,"document",previous);else delete globalThis.document;dom.window.close();dom=null;}});

it("Catalog intake freezes an uncertain request and only advances through explicit user actions",async()=>{
  previous=Object.getOwnPropertyDescriptor(globalThis,"document");dom=new JSDOM("<!doctype html><body>");globalThis.document=dom.window.document;
  const starts=[],reads=[],resumes=[];
  const adapter={kind:"api",startSourceIntake:async request=>{starts.push(structuredClone(request));throw new Error("lost response");},
    getSourceIntake:async(lib,id)=>{reads.push([lib,id]);const row=result();row.run_id=id;row.result.items[0].input_identity[0]=id;row.result.complete=false;return row;},
    listSourceIntakes:async()=>[],resumeSourceIntake:async(lib,id)=>{resumes.push([lib,id]);return null;},cancelSourceIntake:async()=>null};
  const node=SourceIntake({adapter,projects:[{id:library,name:"Library",status:"active",callerRole:"editor"}],organization:{callerRole:"member"}});document.body.append(node);
  node.querySelector("textarea").value="https://example.test/rest/FeatureServer/0";
  node.querySelector("form").dispatchEvent(new dom.window.Event("submit",{cancelable:true}));
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(starts.length,1);assert.equal(node.querySelector("textarea").disabled,true);
  const frozen=starts[0];assert.equal(frozen.access_container_id,library);assert.equal(frozen.composition_id,undefined);
  node.querySelector("form").dispatchEvent(new dom.window.Event("submit",{cancelable:true}));await new Promise(resolve=>setTimeout(resolve,0));
  assert.deepEqual(starts[1],frozen,"uncertain retry uses the same request ID and inventory");
  [...node.querySelectorAll("button")].find(button=>button.textContent==="Read run").click();await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(reads.length,1);assert.equal(resumes.length,0,"GET and rendering never resume work");
  assert.match(node.textContent,/unpinned reference/);
  node.dispose();assert.equal(starts.length,2);
});
