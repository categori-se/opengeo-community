import {layerHref} from "../lib/applicationRoutes.js";

const el=(tag,text="")=>{const node=document.createElement(tag);node.textContent=text;return node;};

export function SemanticCatalogSearch({adapter}) {
  const root=el("details");root.className="semantic-catalog-search";
  root.append(el("summary","Find data by topic, potential use or provider"));
  const form=el("form"),query=el("input"),provider=el("input"),theme=el("select"),use=el("select"),reviewed=el("input");
  query.maxLength=provider.maxLength=200;reviewed.type="checkbox";theme.multiple=use.multiple=true;
  const field=(title,input)=>{const label=el("label",title+" ");label.append(input);input.setAttribute("aria-label",title);form.append(label);};
  field("Words or Dataset ID",query);field("Producer, publisher or host",provider);field("Content topics",theme);field("Potential uses",use);field("Reviewed metadata only",reviewed);
  const submit=el("button","Search topics"),more=el("button","Load more topic results");submit.type="submit";more.type="button";more.hidden=true;
  const status=el("p"),results=el("div");status.role="status";let disposed=false,generation=0,nextOffset=null,loaded=false;
  form.append(submit);root.append(el("p","Choose several values to match any within a topic or use filter. Different filters are combined. Potential uses require a separate suitability assessment."),form,status,results,more);
  root.addEventListener("toggle",async()=>{
    if(!root.open||loaded||disposed)return;loaded=true;
    try{
      const vocabulary=await adapter.getOntologyRegistry();if(disposed)return;
      for(const c of vocabulary.concepts){const option=el("option",c.labels.en);option.value=c.uri;(c.kind==="theme"?theme:use).append(option);}
    }catch{if(!disposed)status.textContent="Topic definitions could not load. Close and reopen this section to retry.";loaded=false;}
  });
  async function search(offset=0){
    const current=++generation;submit.disabled=more.disabled=true;status.textContent="Searching authorized Catalog metadata…";
    try{
      const page=await adapter.searchSemanticCatalog({query:query.value.trim(),provider:provider.value.trim(),
        themes:[...theme.selectedOptions].map(o=>o.value),uses:[...use.selectedOptions].map(o=>o.value),reviewedOnly:reviewed.checked,offset});
      if(disposed||current!==generation)return;if(!offset)results.replaceChildren();
      for(const row of page.results){
        const article=el("article"),link=el("a",row.title);link.href=layerHref(row.datasetId,{adapterKind:adapter.kind});article.append(link);
        if(row.description)article.append(el("p",row.description));
        const reasons=el("ul");for(const match of row.matches)reasons.append(el("li",`${match.label} · ${match.tier}`));
        article.append(reasons);results.append(article);
      }
      nextOffset=page.nextOffset;more.hidden=nextOffset===null;
      status.textContent=`${page.totalDatasets} matching Datasets. ${page.indexComplete===false?"Some existing metadata awaits indexing; results may be incomplete.":""}`;
    }catch{if(!disposed&&current===generation){results.replaceChildren();status.textContent="Topic search is unavailable in this account or server. Source browsing remains available.";more.hidden=true;}}
    finally{if(!disposed&&current===generation)submit.disabled=more.disabled=false;}
  }
  form.addEventListener("submit",event=>{event.preventDefault();void search();});more.addEventListener("click",()=>{if(nextOffset!==null)void search(nextOffset);});
  root.dispose=()=>{disposed=true;generation++;};return root;
}
