import assert from "node:assert/strict";
import {it} from "node:test";
import {JSDOM} from "jsdom";
import {nativeProjectViewRuntime} from "../scripts/build-maplibre-render-bundle.mjs";

it("native grouped controls follow queued/programmatic visibility and apply checkbox changes consistently", async () => {
  const payload = {style: {version: 8, sources: {}, layers: [
    {id: "fill", type: "fill", source: "areas"}, {id: "outline", type: "line", source: "areas"}
  ]}, view: {center: [0,0], zoom: 5, pitch: 0, bearing: 0}, images: [], controls: [{title: "Study areas", ids: ["fill", "outline"], visible: true}]};
  const text = `const artifact={attribution:'Synthetic',license:'CC0'};const publication=${JSON.stringify(payload)};` + await nativeProjectViewRuntime();
  const {createView} = await import(`data:text/javascript;base64,${Buffer.from(text).toString("base64")}`);
  const dom = new JSDOM("<!doctype html><body></body>");
  class MapPeer {
    constructor(options) {this.options = options;this.events = new Map();this.visibility = new Map();}
    on(type, fn) {this.events.set(type, fn);}off(type) {this.events.delete(type);}addLayer() {}
    setLayoutProperty(id, _key, value) {this.visibility.set(id, value);}remove() {this.removed = true;}
    getCenter() {return {toArray: () => [0,0]};}getZoom() {return 5;}getPitch() {return 0;}getBearing() {return 0;}
  }
  try {
    const view = createView({maplibre: {Map: MapPeer}, document: dom.window.document});dom.window.document.body.append(view);
    const control = view.querySelector('input[type="checkbox"]');assert.equal(control.checked, true);
    view.setLayerVisibility("fill", false);assert.equal(view.map.visibility.size, 0);
    view.map.events.get("load")();assert.equal(control.checked, false);assert.equal(control.indeterminate, true);
    view.setLayerVisibility("outline", false);assert.equal(control.indeterminate, false);assert.equal(control.checked, false);
    // Synchronization during the first paint change must not change the
    // checkbox intent subsequently applied to the rest of the group.
    control.checked = true;control.dispatchEvent(new dom.window.Event("change"));
    assert.deepEqual([...view.map.visibility.values()], ["visible", "visible"]);assert.equal(control.checked, true);assert.equal(control.indeterminate, false);
    control.checked = false;control.dispatchEvent(new dom.window.Event("change"));
    assert.deepEqual([...view.map.visibility.values()], ["none", "none"]);assert.equal(control.checked, false);
    view.setLayerVisibility("fill", true);assert.equal(control.indeterminate, true);
    view.dispose();assert.equal(view.map.removed, true);assert.equal(view.map.events.size, 0);
    assert.throws(() => view.setLayerVisibility("fill", false), /disposed/);
  } finally {dom.window.close();}
});

it("native ready/update/resize address stable logical Layers and preserve paint methods", async () => {
  const payload={style:{version:8,sources:{},layers:[{id:"fill",type:"fill",source:"areas"},{id:"edge",type:"line",source:"areas"}]},
    view:{center:[0,0],zoom:3,pitch:0,bearing:0},images:[],controls:[{logicalId:"districts",title:"Districts",ids:["fill","edge"],visible:true}]};
  const text=`const artifact={attribution:'Synthetic',license:'CC0',layerSelections:[{layerId:'districts',reusableLayer:{layerId:'canonical-1',revision:2}}]};const publication=${JSON.stringify(payload)};`+await nativeProjectViewRuntime();
  const {createView}=await import(`data:text/javascript;base64,${Buffer.from(text).toString("base64")}`);
  const dom=new JSDOM("<!doctype html><body></body>");
  class Peer {
    constructor(){this.events=new Map();this.visibility=new Map();this.filters=new Map();this.removes=0;}
    on(type,fn){this.events.set(type,fn);}off(type){this.events.delete(type);}addLayer(){}
    setLayoutProperty(id,key,value){this.visibility.set(id,value);}setFilter(id,value){this.filters.set(id,value);}
    jumpTo(view){this.camera=view;}resize(){this.resized=true;}remove(){this.removes++;}
    getCenter(){return {toArray:()=>[0,0]};}getZoom(){return 3;}getPitch(){return 0;}getBearing(){return 0;}
  }
  let view;
  try {
    view=createView({maplibre:{Map:Peer},document:dom.window.document});let ready=false;
    view.ready.then(()=>{ready=true;});
    assert.equal(view.capabilities.layers,true);
    assert.equal(view.getLogicalLayers()[0].binding.layerId,"canonical-1");
    view.update({layers:[{id:"districts",visible:false,filter:["==",1,1]}],width:320,height:240});
    assert.equal(view.map.visibility.size,0);assert.equal(ready,false);
    view.map.events.get("load")();assert.equal(await view.ready,view);
    assert.deepEqual([...view.map.visibility.values()],["none","none"]);
    assert.equal(view.map.filters.size,2);assert.equal(view.firstElementChild.style.height,"240px");
    assert.throws(()=>view.update({layers:[{id:"paint-not-logical",visible:true}]}),/logical/);
    assert.throws(()=>view.update({sourceUrl:"https://untrusted.test"}),/Unsupported/);
    view.dispose();view.dispose();assert.equal(view.map.removes,1);
    assert.throws(()=>view.resize(),/disposed/);
  } finally {view?.dispose();dom.window.close();}
});

it("isolated viewer waits for its private port, acknowledges updates and releases pending work", async () => {
  const {createView}=await import("../src/lib/portableMapView.js");
  const dom=new JSDOM("<!doctype html><body></body>");let transferred;
  class Channel {
    constructor(){this.port1={close(){this.closed=true;},postMessage(data){queueMicrotask(()=>this.peer?.onmessage?.({data}));}};
      this.port2={close(){this.closed=true;},postMessage(data){queueMicrotask(()=>this.peer?.onmessage?.({data}));}};
      this.port1.peer=this.port2;this.port2.peer=this.port1;}
  }
  dom.window.MessageChannel=Channel;
  const view=createView({html:'<script>const protocol="opengeo.viewer.connect.1";</script>',document:dom.window.document});
  const frame=view.querySelector("iframe");
  Object.defineProperty(frame,"contentWindow",{value:{postMessage(data,origin,ports){
    assert.equal(data.type,"opengeo.viewer.connect.1");assert.equal(origin,"*");transferred=ports[0];
  }}});
  try {
    assert.equal(frame.getAttribute("sandbox"),"allow-scripts");let ready=false;view.ready.then(()=>{ready=true;});
    frame.dispatchEvent(new dom.window.Event("load"));await Promise.resolve();assert.equal(ready,false);
    transferred.postMessage({type:"ready",layers:[{id:"districts",title:"Districts"}]});await view.ready;
    assert.equal(view.getLogicalLayers()[0].id,"districts");
    let update;
    transferred.onmessage=({data})=>{update=data;if(data.type==="update")transferred.postMessage({type:"updated",id:data.id});};
    await view.update({layers:[{id:"districts",visible:false}],height:400});
    assert.equal(update.options.layers[0].id,"districts");assert.equal(frame.style.height,"400px");
    transferred.onmessage=()=>{};
    const waiting=view.update({camera:{zoom:8}});await Promise.resolve();
    const rejected=assert.rejects(waiting,/disposed/);view.dispose();view.dispose();await rejected;
    assert.equal(frame.srcdoc,"");assert.throws(()=>view.update({}),/disposed/);
  } finally {view.dispose();dom.window.close();}
});

it('configurable isolated viewers apply consumer defaults after readiness and retain acknowledged state', async () => {
  const {createView} = await import('../src/lib/portableMapView.js');
  const dom = new JSDOM('<body></body>'); let transferred;
  class Channel {
    constructor() {
      this.port1 = {close() {}, postMessage(data) {queueMicrotask(() => this.peer.onmessage?.({data}));}};
      this.port2 = {close() {}, postMessage(data) {queueMicrotask(() => this.peer.onmessage?.({data}));}};
      this.port1.peer = this.port2; this.port2.peer = this.port1;
    }
  }
  dom.window.MessageChannel = Channel;
  const view = createView({html: '<script>const protocol="opengeo.viewer.connect.2";</script>', title: 'Consumer title',
    layout: 'map-first', components: {legend: false}, document: dom.window.document});
  const frame = view.querySelector('iframe');
  Object.defineProperty(frame, 'contentWindow', {value: {postMessage(message, origin, ports) {
    assert.equal(message.type, 'opengeo.viewer.connect.2'); assert.equal(origin, '*'); transferred = ports[0];
  }}});
  try {
    frame.dispatchEvent(new dom.window.Event('load'));
    let state = {title: 'Saved title', layout: 'balanced', components: {legend: 'auto'}};
    transferred.onmessage = ({data}) => {
      if (data.options?.components?.sources === false) {transferred.postMessage({type: 'rejected', id: data.id}); return;}
      state = {...state, ...data.options};
      transferred.postMessage({type: 'updated', id: data.id, presentation: state, layout: {effective: {sources: true}}});
    };
    transferred.postMessage({type: 'ready', layers: [{id: 'sites', title: 'Sites'}], presentation: state, layout: {effective: {sources: true}}});
    await view.ready;
    assert.equal(view.capabilities.presentation, true); assert.equal(view.getPresentation().title, 'Consumer title');
    assert.equal(view.getPresentation().layout, 'map-first'); assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
    await assert.rejects(view.update({components: {sources: false}}), /rejected/);
    assert.equal(view.getLayoutState().effective.sources, true);
    assert.throws(() => view.update({sourceUrl: 'https://invalid'}), /Unsupported/);
  } finally {view.dispose(); dom.window.close();}
});
