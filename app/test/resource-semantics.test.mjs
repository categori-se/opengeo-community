import assert from "node:assert/strict";
import {it} from "node:test";
import {JSDOM} from "jsdom";
import {ResourceSemantics} from "../src/components/ResourceSemantics.js";
import {applyReusableLayer,bindReusableLayer} from "../src/lib/reusableLayers.js";

it("field meanings preserve raw identifiers and suggestions keep their authority",()=>{
  const dom=new JSDOM("<!doctype html>");const before=globalThis.document;globalThis.document=dom.window.document;
  try{
    const reviews=[],claims=[],record={canEdit:true,document:{metadata:{curated:[],normalized:[{
      property:"urn:opengeo:knowledge:attribute-schema",value:{sourceSchemaIdentity:"urn:census:2020",fields:[{
        fieldId:"ward",sourceName:"WARD_CODE",nativeType:"text",definition:null,nullSentinelDefinitions:[{sourceValue:"000",meaning:"unknown ward"}]
      }]}}],inferred:[{property:"urn:opengeo:knowledge:potential-use",value:{conceptId:"urn:use:screening",qualification:"Needs verified footprint"}}]}}};
    const vocabulary={vocabularyVersion:"draft-2026-12-14",concepts:[{kind:"theme",uri:"urn:theme:water",labels:{en:"Water"}}]};
    const node=ResourceSemantics({record,vocabulary,appendClaim:c=>claims.push(c),review:(...args)=>reviews.push(args)});
    assert.match(node.textContent,/WARD_CODE/);assert.match(node.textContent,/"000": unknown ward/);assert.match(node.textContent,/Unknown/);
    assert.match(node.textContent,/Needs verified footprint · inferred|inferred.*Needs verified footprint/);
    [...node.querySelectorAll("button")].find(b=>b.textContent==="Reject suggestion").click();assert.deepEqual(reviews,[[0,"rejected"]]);
    [...node.querySelectorAll("button")].find(b=>b.textContent==="Add to metadata draft").click();
    assert.equal(claims[0].provenance,"curator_asserted");assert.equal(claims[0].value.conceptId,"urn:theme:water");
  }finally{globalThis.document=before;dom.window.close();}
});

it("a reusable Layer applies presentation without replacing Dataset or occurrence identity",()=>{
  const datasetId="30000000-0000-4000-8000-000000000001",layerId="40000000-0000-5000-a000-000000000001";
  const original={layerId:"occurrence-a",datasetId,sourceUrl:"https://example.test/roads",style:{color:"blue"}};
  const record={layerId,datasetId,revision:2,definition:{title:"Reviewed roads",dataMode:"live_unpinned",presentation:{opacity:0.6}}};
  const applied=applyReusableLayer(original,record);assert.equal(applied.layerId,"occurrence-a");assert.equal(applied.datasetId,datasetId);assert.equal(applied.opacity,0.6);
  assert.equal(original.opacity,undefined);
  const map={layers:[applied],extensions:{existing:{keep:true}}};bindReusableLayer(map,applied.layerId,record);
  assert.deepEqual(map.extensions.opengeoLayerBindings[applied.layerId],{layerId,datasetId,revision:2});assert.equal(map.extensions.existing.keep,true);
  assert.throws(()=>applyReusableLayer({...original,datasetId:layerId},record),/different Dataset/);
  assert.throws(()=>applyReusableLayer(original,{...record,definition:{...record.definition,dataMode:"retained",datasetVersionId:layerId}}),/exact Dataset version/);
});
