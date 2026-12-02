import assert from "node:assert/strict";
import {it} from "node:test";
import {readFile} from "node:fs/promises";
import {JSDOM} from "jsdom";
import {wmsTileUrl} from "../src/lib/wmsSource.js";
import {mapServerTileUrl} from "../src/lib/mapServer.js";
import {imageServerTileUrl} from "../src/lib/imageServer.js";

const catalog=JSON.parse(await readFile(new URL("../src/data/public-source-examples.json",import.meta.url)));
const source=(await readFile(new URL("../src/components/PublicSourceLayerPreview.js",import.meta.url),"utf8"))
  .replace('import {MapView} from "./MapView.js";', 'const MapView = () => {throw Error("Unexpected default renderer");};');
const {PublicSourceLayerPreview}=await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

it("uses public provider identities without account registrations or gated services",()=>{
  assert.equal(catalog.entries.length,11);
  assert.ok(!catalog.entries.some(x=>/eox|ahocevar/.test(x.sourceUrl)));
  assert.doesNotMatch(JSON.stringify(catalog),/akdennis|categori\.se|Bearer |geospatial\.data|X-Amz-Signature/i);
  assert.equal(catalog.entries.find(x=>x.id==="sentinel2-bhutan-scene").preview.cog.configuration.referenceMetadata.curated.previewBounds.length,4);
});
it("renders the selected Catalog reference without changing source facts",()=>{
  const dom=new JSDOM("<!doctype html><body></body>"),old=globalThis.document;globalThis.document=dom.window.document;
  try {const calls=[],before=JSON.stringify(catalog);const example=catalog.entries.find(e=>e.id==="gebco-wms");
    const root=PublicSourceLayerPreview({example,renderMap:options=>{calls.push(options);return document.createElement("div");}});
    assert.equal(calls.length,1);assert.equal(calls[0].wms.configuration.imageFormat,"image/png");assert.equal(calls[0].initialView.zoom,2);
    assert.equal(root.dataset.publicSourcePreview,example.id);assert.equal(root.querySelector("a").href,example.termsUrl);assert.equal(JSON.stringify(catalog),before);
  } finally {globalThis.document=old;dom.window.close();}
});
it("uses supported display configurations for every curated service",()=>{
  for(const {preview} of catalog.entries){
    if(preview.wms) assert.match(wmsTileUrl(preview.wms.endpoint,preview.wms.configuration),/REQUEST=GetMap/);
    if(preview.imageServer){const s=preview.imageServer;
      assert.match((s.configuration.serviceKind==="mapserver"?mapServerTileUrl:imageServerTileUrl)(s.endpoint,s.configuration),/\/export/);}
  }
});
it("rejects credentials in a purported public endpoint before constructing a view",()=>{
  const example={...catalog.entries[0],sourceUrl:"https://user:secret@example.org/service"};
  assert.throws(()=>PublicSourceLayerPreview({example}),/credential-free/);
  assert.throws(()=>PublicSourceLayerPreview({example:{...example,sourceUrl:"https://example.org/service?token=secret"}}),/credential-free/);
});
