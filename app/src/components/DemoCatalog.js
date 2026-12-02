import {CatalogResourceTable} from "./CatalogResourceTable.js";
import {StudioNavigation} from "./StudioNavigation.js";

const text=(tag,value,className)=>{const e=document.createElement(tag);e.textContent=value;if(className)e.className=className;return e;};
export function DemoCatalog({entries, onOpenLayer}) {
  const root=text("main",null,"platform-surface platform-directory demo-catalog");
  root.append(StudioNavigation({active:"data",items:[{id:"home",label:"Home",href:"/"},
    {id:"projects",label:"Projects",href:"/?view=local-projects"},{id:"data",label:"Catalog",href:"/?view=catalog"},
    {id:"publishing",label:"Publications",href:"/?view=publications"},{id:"credits",label:"Credits",href:"/credits"}]}),
    text("p","OpenGeo.Tools","platform-eyebrow"),text("h1","Catalog"),
    text("p","Browse source data and layers. Use Projects to work on maps and Publications to write articles."),
    text("p","Public demo · save Projects on this device to keep your work.","platform-note"),text("h2","Layers, datasets and files"));
  const form=document.createElement("form");form.className="platform-controls";
  const query=document.createElement("input");query.type="search";query.placeholder="Search all accessible data";query.ariaLabel="Search all accessible data";
  const submit=text("button","Search catalog","platform-button");submit.type="submit";form.append(query,submit);
  const status=text("p","");status.setAttribute("role","status");const target=document.createElement("div");let table;
  const href=entry=>`/?layer=${encodeURIComponent(entry.id)}`;
  const libraries=[{id:"demo-starter",name:"Public starter data"},{id:"demo-massgis",name:"MassGIS — MassEnviroScreen"},{id:"demo-references",name:"Environmental and social reference data"}];
  const records=entries.map(entry=>({id:entry.id,name:entry.title,format:entry.layer?.sourceType?.replace(/-raster$/,"")??"geojson",
    projectId:entry.publicSourceExample?"demo-references":entry.id.startsWith("massgis-")?"demo-massgis":"demo-starter",
    classification:"public",updatedAt:entry.updatedAt,spatialSearchAvailable:false,
    sourceType:entry.layer?.sourceType,entry}));
  const open=(event,entry)=>{if(event.button===0&&!event.metaKey&&!event.ctrlKey&&!event.shiftKey&&!event.altKey){event.preventDefault();void onOpenLayer(entry);}};
  const render=()=>{table?.dispose();const value=query.value.trim().toLowerCase();const matches=records.filter(r=>`${r.name} ${r.entry.description}`.toLowerCase().includes(value));
    status.textContent=`${matches.length} matching records · ${matches.length} loaded`;
    table=CatalogResourceTable(matches,libraries,{datasetHref:r=>href(r.entry),mapActionFactory:({dataset})=>{
      const button=text("a","Open map","platform-button secondary platform-catalog-open-map");button.href=href(dataset.entry);button.onclick=e=>open(e,dataset.entry);
      return {button,panel:document.createElement("div"),dispose(){}};
    },preservationView:({dataset})=>{const entry=dataset.entry,details=document.createElement("details");details.className="catalog-preservation-status";
      details.append(text("summary",entry.publicSourceExample?"Referenced source":"Retained demo data"),text("p",entry.description));
      if(entry.source?.attribution)details.append(text("p",entry.source.attribution));
      for(const [label,url]of [["Source",entry.source?.sourceUrl],["Terms",entry.source?.termsUrl]])if(url){const a=text("a",label);a.href=url;a.target="_blank";a.rel="noopener noreferrer";details.append(a);}
      return details;
    }});target.replaceChildren(table);
  };
  form.onsubmit=e=>{e.preventDefault();render();};query.oninput=render;render();root.append(form,status,target);
  root.addEventListener("click",event=>{const a=event.target.closest?.("td:first-child>a:not(.platform-catalog-open-map)");if(a){const id=new URL(a.href).searchParams.get("layer"),entry=entries.find(e=>e.id===id);if(entry)open(event,entry);}});
  root.dispose=()=>table?.dispose();return root;
}
