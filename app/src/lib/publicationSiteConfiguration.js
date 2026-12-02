// Source-versioned settings. Studio parses this JSON; it never evaluates project JS.
const BEGIN = '/* opengeo:site-settings:start */', END = '/* opengeo:site-settings:end */';
export const SITE_CONFIGURATION_SCHEMA = 'opengeo.publication-site.1';
const SECTIONS = [['data','Data','/datasets/'],['techniques','Techniques','/methods/'],
  ['projects','Projects','/projects/'],['guides','Guides','/playbooks/']];
function label(value, max, name, optional = false) {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f]/.test(value) || (!optional && !value.trim())) throw TypeError(`Enter a valid ${name}.`);
  return value.trim();
}
export function siteNavigationPath(value) {
  const path = label(value,500,'page URL');
  if (!/^\/[a-zA-Z0-9/_~.\-]*$/.test(path) || path.includes('//') || path.split('/').some(x => x === '.' || x === '..')) throw TypeError('Use a site-relative URL with letters, numbers, hyphens and slashes.');
  return path;
}
export function siteRouteKey(path) {return siteNavigationPath(path).replace(/(?:\/index)?\.html$/,'').replace(/\/$/,'') || '/';}
export function normalizeSiteConfiguration(value) {
  if (!value || value.schemaVersion !== SITE_CONFIGURATION_SCHEMA) throw TypeError('Unsupported site settings.');
  if (!Array.isArray(value.sections) || !value.sections.length || value.sections.length > 12) throw TypeError('Choose 1–12 navigation sections.');
  const sections = value.sections.map(s => ({id:label(s.id,40,'section ID'),label:label(s.label,100,'section label'),path:siteNavigationPath(s.path),listed:s.listed!==false}));
  if (new Set(sections.map(s=>s.id)).size !== sections.length) throw TypeError('Choose distinct section IDs.');
  if (!Array.isArray(value.pages) || value.pages.length > 128) throw TypeError('Use at most 128 navigation entries.');
  const pages = value.pages.map((p,index) => {
    const page={name:label(p.name,200,'page title'),path:siteNavigationPath(p.path),section:label(p.section,40,'section'),listed:p.listed===true,draft:p.draft===true,order:Number.isFinite(p.order)?p.order:index};
    if (p.sourcePath) {
      page.sourcePath=label(p.sourcePath,500,'source path');
      if (!/^[a-zA-Z0-9_~./\-]+\.md$/.test(page.sourcePath) || page.sourcePath.startsWith('/') || page.sourcePath.split('/').some(x=>!x||x==='.'||x==='..')) throw TypeError('Choose a Markdown source file.');
    }
    return page;
  });
  if (pages.some(p=>!sections.some(s=>s.id===p.section))) throw TypeError('Choose a section for each page.');
  if (new Set(pages.map(p=>siteRouteKey(p.path))).size !== pages.length) throw TypeError('Each page URL must be distinct.');
  const sources=pages.filter(p=>p.sourcePath).map(p=>p.sourcePath.toLowerCase());
  if (new Set(sources).size!==sources.length) throw TypeError('Each source file can have only one page entry.');
  return {schemaVersion:SITE_CONFIGURATION_SCHEMA,title:label(value.title,300,'site title'),tagline:label(value.tagline??'',500,'tagline',true),description:label(value.description??'',4000,'description',true),appearance:['auto','light','dark'].includes(value.appearance)?value.appearance:'auto',sections,pages};
}
export function siteNavigationPages(value) {
  const site=normalizeSiteConfiguration(value);
  return [{name:'Home',path:'/'},...site.sections.filter(s=>s.listed).map(section=>({name:section.label,pages:site.pages.filter(p=>p.section===section.id&&p.listed&&!p.draft&&siteRouteKey(p.path)!=='/').sort((a,b)=>a.order-b.order).map(p=>({name:p.name,path:p.path}))}))];
}
export function readManagedSiteConfiguration(source) {
  const start=source.indexOf(BEGIN),end=source.indexOf(END,start);
  if(start<0&&end<0)return null;
  if(start<0||end<0||source.indexOf(BEGIN,start+BEGIN.length)>=0||source.indexOf(END,end+END.length)>=0)throw TypeError('The managed site settings block needs repair in Files.');
  return normalizeSiteConfiguration(JSON.parse(source.slice(start+BEGIN.length,end)));
}
// Ignore comments and quoted examples. Indirect/default re-exports stay in Files.
function defaultExportOffset(source) {
  let state='code',escaped=false,depth=0,result=-1;
  for(let i=0;i<source.length;++i){
    const c=source[i],next=source[i+1];
    if(state==='line'){if(c==='\n')state='code';continue;}
    if(state==='comment'){if(c==='*'&&next==='/'){state='code';++i;}continue;}
    if(state!=='code'){if(escaped){escaped=false;continue;}if(c==='\\'){escaped=true;continue;}if(c===state)state='code';continue;}
    if(c==='/'&&next==='/'){state='line';++i;continue;}if(c==='/'&&next==='*'){state='comment';++i;continue;}
    if(c==='"'||c==="'"||c==='`'){state=c;continue;}
    if('{[('.includes(c))++depth;if('}])'.includes(c))--depth;
    if(depth===0&&source.slice(source.lastIndexOf('\n',i-1)+1,i).replace(/^\ufeff/,'').trim()===''&&/^export\s+default\s+/.test(source.slice(i))){if(result>=0)throw TypeError('The configuration has multiple default exports.');result=i;}
  }
  if(result<0)throw TypeError('Site controls require a direct export default configuration. Keep other configuration forms in Files.');
  return result;
}
export function updateManagedSiteSource(source,value){
  const site=normalizeSiteConfiguration(value);
  const literal=JSON.stringify(site,null,2).replaceAll('/','\\u002f').replaceAll('\u2028','\\u2028').replaceAll('\u2029','\\u2029');
  const block=BEGIN+'\n'+literal+'\n'+END;
  if(readManagedSiteConfiguration(source)){const start=source.indexOf(BEGIN),end=source.indexOf(END,start);return source.slice(0,start)+block+source.slice(end+END.length);}
  if(source.includes('__opengeoSite')||source.includes('__opengeoAuthoredConfiguration'))throw TypeError('The configuration already uses reserved site-control names.');
  const offset=defaultExportOffset(source),match=source.slice(offset).match(/^export\s+default\s+/)[0];
  const authored=source.slice(0,offset)+'const __opengeoAuthoredConfiguration = '+source.slice(offset+match.length);
  return authored+'\n;\n// Managed by Studio Site & pages. Authored options above remain available.\nconst __opengeoSite = '+block+`;
const __opengeoEscape = value => String(value ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const __opengeoSections = __opengeoSite.sections.filter(s => s.listed);
const __opengeoLinks = __opengeoSections.map(s => '<a href="' + __opengeoEscape(s.path) + '">' + __opengeoEscape(s.label) + '</a>').join(' ');
export default {...__opengeoAuthoredConfiguration, title:__opengeoSite.title, sitePresentation:__opengeoSite,
  sidebar:true, theme:__opengeoSite.appearance==="auto"?["air","near-midnight","wide"]:[__opengeoSite.appearance==="dark"?"near-midnight":"air","wide"],
  header:'<nav aria-label="Primary">' + __opengeoLinks + '</nav>',
  footer:context => '<strong>' + __opengeoEscape(__opengeoSite.title) + '</strong><p>' + __opengeoEscape(__opengeoSite.description) + '</p>'
    + ((typeof __opengeoAuthoredConfiguration.footer === "function" ? __opengeoAuthoredConfiguration.footer(context) : __opengeoAuthoredConfiguration.footer) ?? ""),
  pages:[{name:"Home",path:"/"},...__opengeoSections.map(section => ({name:section.label,
    pages:__opengeoSite.pages.filter(p => p.section===section.id && p.listed && !p.draft && p.path!=="/")
      .sort((a,b) => a.order-b.order).map(p => ({name:p.name,path:p.path}))}))]};
`;
}
export function defaultSiteConfiguration({title='Publication',pages=[]}={}){return normalizeSiteConfiguration({schemaVersion:SITE_CONFIGURATION_SCHEMA,title,appearance:'auto',sections:SECTIONS.map(([id,name,path])=>({id,label:name,path})),pages});}
export function pageRoute(path,sourceRoot='src'){let route=sourceRoot&&path.startsWith(sourceRoot+'/')?path.slice(sourceRoot.length+1):path;route=route.replace(/\.(md|html|ipynb)$/,'').replace(/(?:^|\/)index$/,'');return'/'+route.replace(/^\/+|\/+$/g,'');}
export function markdownDraft(source){const match=source.replace(/^\ufeff/,'').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);return Boolean(match&&/^draft\s*:\s*(true|yes)\s*(?:#.*)?$/m.test(match[1]));}
export function setMarkdownDraft(source,draft){
  const bom=source.startsWith('\ufeff')?'\ufeff':'',text=bom?source.slice(1):source,nl=text.includes('\r\n')?'\r\n':'\n',value='draft: '+String(Boolean(draft));
  const match=text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if(!match)return bom+'---'+nl+value+nl+'---'+nl+nl+text;
  const front=/^draft\s*:/m.test(match[1])?match[1].replace(/^draft\s*:[^\r\n]*/m,value):match[1]+nl+value;
  return bom+'---'+nl+front+nl+'---'+nl+text.slice(match[0].length);
}
/** Same-folder moves preserve relative imports/attachments. Keep an old-URL
 * redirect. Cross-folder moves require deliberate dependency editing in Files. */
export function pageRenamePlan({sourcePath,path,sourceRoot,paths,entryPath}){
  const target=siteRouteKey(path),old=siteRouteKey(pageRoute(sourcePath,sourceRoot));if(target===old)return null;
  if(sourcePath===entryPath||target==='/')throw TypeError('The home page keeps its root URL.');
  const next=(sourceRoot?sourceRoot+'/':'')+target.slice(1)+'.md',folder=p=>p.slice(0,p.lastIndexOf('/')+1);
  if(folder(next)!==folder(sourcePath))throw TypeError('Keep this URL in the same folder to preserve data and imports. Use Files for moves between folders.');
  if(paths.some(p=>p.toLowerCase()===next.toLowerCase()||p.toLowerCase()===next.replace(/\.md$/,'/index.md').toLowerCase()))throw TypeError('That URL already has a source page.');
  return{from:sourcePath,to:next,redirect:'---\nindex: false\n---\n\n<meta http-equiv="refresh" content="0;url='+target+'">\n\n[This page has moved]('+target+').\n'};
}
