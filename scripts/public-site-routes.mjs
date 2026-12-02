import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
// Presentation routes for the public library. Resource IDs, source paths and
// immutable asset namespaces remain owned by their original publications.
export const publicSiteRoutes = {
  version: 1,
  prefixes: [
    ['/map-folio/temane','/projects/temane'],
    ['/noaa-coastal-imagery/reading-beyond-visible','/projects/noaa-coastal-imagery/reading-beyond-visible'],
    ['/noaa-coastal-imagery/project','/projects/noaa-coastal-imagery/project'],
    ['/datasets','/data'], ['/methods','/techniques'], ['/playbooks','/guides'],
    ['/toolkit','/techniques/toolkit'], ['/pipelines','/techniques/pipelines'], ['/field-labs','/techniques/field-labs'],
    ['/accessible-cartographic-design','/projects/accessible-cartographic-design'],
    ['/nepal-census-tables','/projects/nepal-census-tables'], ['/map-folio','/projects/map-folio'],
    ['/heat-islands','/projects/heat-islands'], ['/sea-level-rise','/projects/sea-level-rise'],
    ['/three-band-cir','/projects/three-band-cir'], ['/map-bounds-kba','/projects/map-bounds-kba'],
    ['/icimod-bhutan','/data/icimod-bhutan'], ['/icimod-nepal','/data/icimod-nepal'], ['/pad-us','/data/pad-us'],
    ['/noaa-coastal-imagery','/data/noaa-coastal-imagery'], ['/marine-data','/projects/marine-data'],
    ['/publisher-check','/projects/publisher-check']
  ],
  guides: ['climate-for-a-place','flood-evidence','livelihood-survey','cultivation-options','river-landscape-baseline','grid-extension','compare-changing-conditions'],
  exact: {'/learning':'/techniques/foundations','/public-demo':'/projects/studio-demo/'},
  // Alternative asset prefixes needed where one physical publication spans sections.
  assets: [
    ['/projects/studio-demo/','/'],
    ['/projects/temane/','/map-folio/temane/'],
    ['/projects/_','/map-folio/_'],
    ['/techniques/foundations/','/learning/'],
    ['/techniques/components/','/components/'], ['/techniques/styles/','/styles/'],
    ['/techniques/_','/_'], ['/guides/_','/learning/_'],
    ['/projects/noaa-coastal-imagery/','/noaa-coastal-imagery/']
  ]
};

export function normalizeDocument(path) {
  return path.replace(/\/index\.html$/,'').replace(/\.html$/,'').replace(/\/$/,'') || '/';
}
export function canonicalPath(path, routes=publicSiteRoutes) {
  const key=normalizeDocument(path);
  let result=routes.exact[key];
  if(!result&&key.startsWith('/learning/')) {
    const slug=key.slice(10);result=(routes.guides.includes(slug)?'/guides/':'/techniques/foundations/')+slug;
  }
  if(!result)for(const [from,to] of routes.prefixes)if(key===from||key.startsWith(from+'/')){result=to+key.slice(from.length);break;}
  result??=key;
  // Directory indexes retain a slash. Flat documents use extensionless URLs.
  return result+(result!=='/'&&(/\/$|\/index\.html$/.test(path))?'/':'');
}

export function routeInventory(publishedPaths) {
  const docs=new Map();
  for(const file of publishedPaths){
    if(!file.endsWith('.html') || /(^|\/)_[^/]*\//.test(file))continue;
    const key=normalizeDocument('/'+file),isIndex=file.endsWith('/index.html')||file==='index.html';
    const item=docs.get(key)??{physical:key,files:[],directory:false};item.files.push(file);item.directory||=isIndex;docs.set(key,item);
  }
  // The publisher also emits folder/index copies of flat pages. Infer actual
  // source directory indexes from the publication roots and known index sections.
  const dirs=['/','/about','/datasets','/methods','/playbooks','/projects','/toolkit','/pipelines','/field-labs','/learning','/publisher-check/framework','/publisher-check/html','/publisher-check/jupyter','/publisher-check/map','/publisher-check/notebook','/map-folio/temane','/noaa-coastal-imagery/reading-beyond-visible',...publicSiteRoutes.prefixes.filter(([p])=>!['/datasets','/methods','/playbooks','/toolkit','/pipelines','/field-labs','/publisher-check','/noaa-coastal-imagery/project'].includes(p)).map(([p])=>p)];
  return [...docs.values()].map(item=>({...item,directory:dirs.includes(item.physical),canonical:canonicalPath(item.physical+(dirs.includes(item.physical)&&item.physical!=='/'?'/':''))}));
}

export function cloudFrontFunction(inventory, {redirectLegacy=true}={}) {
  // The finite document map prevents treating unknown URLs or downloadable
  // HTML assets as articles. Marine is a real new root mount, not its old stub.
  const forward={},reverse={};
  for(const row of inventory){forward[row.physical]=row.canonical;reverse[normalizeDocument(row.canonical)]=row.physical==='/'?'/index.html':row.physical+(row.directory?'/index.html':'.html');}
  forward['/marine-data/data-sources']='/projects/marine-data/data-sources';
  reverse['/projects/marine-data']='/projects/marine-data/index.html';
  reverse['/projects/marine-data/data-sources']='/projects/marine-data/data-sources.html';
  const docPaths=inventory.map(row=>row.physical+(row.directory&&row.physical!=='/'?'/':''));
  const canonicalPaths=inventory.map(row=>row.canonical);
  const inversePrefixes=[...publicSiteRoutes.prefixes].sort((a,b)=>b[1].length-a[1].length);
  const common=`var legacyRedirects=${JSON.stringify(redirectLegacy)},docs=${JSON.stringify(docPaths.join('|'))}.split('|'),canon=${JSON.stringify(canonicalPaths.join('|'))}.split('|'),prefixes=${JSON.stringify(inversePrefixes)},assets=${JSON.stringify(publicSiteRoutes.assets)};
function normalizeDocument(p){if(p.slice(-11)==='/index.html')p=p.slice(0,-11);else if(p.slice(-5)==='.html')p=p.slice(0,-5);if(p.slice(-1)==='/')p=p.slice(0,-1);return p||'/';}
var forward={},reverse={},canonicalFor={};for(var d=0;d<docs.length;d++){var path=docs[d],key=normalizeDocument(path),c=canon[d];forward[key]=c;canonicalFor[normalizeDocument(c)]=c;reverse[normalizeDocument(c)]=key==='/'?'/index.html':key+(path.slice(-1)==='/'?'/index.html':'.html');}forward['/marine-data/data-sources']='/projects/marine-data/data-sources';reverse['/projects/marine-data']='/projects/marine-data/index.html';reverse['/projects/marine-data/data-sources']='/projects/marine-data/data-sources.html';canonicalFor['/projects/marine-data']='/projects/marine-data/';canonicalFor['/projects/marine-data/data-sources']='/projects/marine-data/data-sources';\n`;
  const code=common+`function normal(p){return normalizeDocument(p);}
function query(q){var parts=[];for(var k in q){var vs=q[k].multiValue||[q[k]];for(var i=0;i<vs.length;i++)parts.push(k+'='+vs[i].value);}return parts.length?'?'+parts.join('&'):'';}
function redirect(c,q){return {statusCode:301,statusDescription:'Moved Permanently',headers:{location:{value:c+query(q)},'cache-control':{value:'public, max-age=300'}}};}
function handler(event){var r=event.request,p=r.uri,k=normal(p),c=forward[k];
if(r.method!=='GET'&&r.method!=='HEAD')return r;
var host=r.headers.host&&r.headers.host.value;if(host==='pages.studio.opengeo.tools'){if(!legacyRedirects)return r;if(normal(p)==='/p/marine-data')return redirect('https://opengeo.tools/projects/marine-data/',r.querystring);if(normal(p)==='/p/marine-data/data-sources')return redirect('https://opengeo.tools/projects/marine-data/data-sources',r.querystring);return r;}
if(host!=='opengeo.tools')return r;
if(c&&p!==c){if(!legacyRedirects)return r;return redirect(c,r.querystring);}
if(reverse[k]){var expected=canonicalFor[k];if(expected&&p!==expected)return redirect(expected,r.querystring);r.uri=reverse[k];return r;}
if(/\\/(?:_[^/]+|styles|components)\\//.test(p)){for(var i=0;i<assets.length;i++){var a=assets[i];if(p.indexOf(a[0])===0){r.uri=a[1]+p.slice(a[0].length);return r;}}for(var j=0;j<prefixes.length;j++){var b=prefixes[j];if(b[0]!=='/marine-data'&&p.indexOf(b[1]+'/')===0){r.uri=b[0]+p.slice(b[1].length);return r;}}}
return r;}`;
  if(Buffer.byteLength(code)>10240)throw Error('Public route function exceeds CloudFront 10 KiB limit');
  return code;
}

// Generate reviewed code from a bounded release-file inventory. This command
// performs no AWS calls or publication writes.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const {readFile,writeFile} = await import('node:fs/promises');
  const [input,output,...flags]=process.argv.slice(2);
  if(!input||!output||flags.some(flag=>flag!=='--aliases-only'))throw Error('Usage: node scripts/public-site-routes.mjs published-pages.json output.js [--aliases-only]');
  const paths=JSON.parse(await readFile(input,'utf8'));
  if(!Array.isArray(paths)||paths.length>2048||paths.some(path=>typeof path!=='string'||!path.endsWith('.html')||path.includes('..')))throw Error('Expected a bounded public HTML path inventory');
  const inventory=routeInventory(paths),code=cloudFrontFunction(inventory,{redirectLegacy:!flags.includes('--aliases-only')});
  await writeFile(output,code);process.stdout.write(JSON.stringify({documents:inventory.length,bytes:Buffer.byteLength(code),redirectLegacy:!flags.includes('--aliases-only')})+'\n');
}
