const THEME="urn:opengeo:knowledge:es-theme", USE="urn:opengeo:knowledge:potential-use";
const ATTRIBUTES="urn:opengeo:knowledge:attribute-schema";
const el=(tag,text="")=>{const node=document.createElement(tag);node.textContent=text;return node;};

// One metadata draft and save boundary; raw source fields are never rewritten.
export function ResourceSemantics({record, vocabulary, appendClaim, review}) {
  const root=el("section");root.className="resource-semantics";
  root.append(el("h3","Topics, potential uses and field meanings"));
  const label=value=>vocabulary?.concepts?.find(c=>c.id===value||c.uri===value||c.notation===value)?.labels.en ?? value;
  const claims=record.document.metadata;
  for(const tier of ["normalized","curated","inferred"]){
    for(const [index,item] of claims[tier].entries()){
      if([THEME,USE].includes(item.property)&&item.value){
        const row=el("p",`${item.property===THEME?"Content topic":"Potential use"}: ${label(item.value.conceptId)} · ${tier}`);
        if(item.value.qualification)row.append(el("span",` · ${item.value.qualification}`));
        const decision=tier==="inferred"?record.suggestionReviews?.find(r=>r.index===index)?.decision:null;
        if(decision)row.append(el("span",` · ${decision} by curator`));
        if(tier==="inferred"&&!decision&&record.canEdit&&review){
          for(const [title,decision]of [["Accept suggestion","accepted"],["Reject suggestion","rejected"]]){
            const button=el("button",title);button.type="button";
            button.addEventListener("click",()=>review(index,decision));row.append(button);
          }
        }
        root.append(row);
      }
      if(item.property===ATTRIBUTES&&item.value){
        const details=el("details");details.append(el("summary",`Field definitions · ${tier} · ${item.value.sourceSchemaIdentity}`));
        if(item.value.complete===false)details.append(el("p","This is a partial field summary. The retained source schema describes the full inventory."));
        const table=el("table"),head=el("tr");
        for(const name of ["Source field","Meaning","Type","Unit","Period / geography","Codes and missing values"])head.append(el("th",name));
        const thead=el("thead");thead.append(head);table.append(thead);const body=el("tbody");
        for(const field of item.value.fields??[]){
          const row=el("tr");
          for(const value of [field.sourcePath??field.sourceName,field.definition??"Unknown",field.nativeType??"Unknown",
            field.unit?.code??"Unknown",[field.referencePeriod,field.geographicGrain,field.denominator].filter(Boolean).join(" · ")||"Unknown",
            (field.nullSentinelDefinitions??[]).map(v=>`${JSON.stringify(v.sourceValue)}: ${v.meaning}`).join("; ")||"Unknown"]){row.append(el("td",String(value)));}
          body.append(row);
        }
        table.append(body);details.append(table);root.append(details);
      }
    }
  }
  if(!record.canEdit||!vocabulary||!appendClaim)return root;
  for(const [kind,property,title]of [["theme",THEME,"Content topic"],["potential_use",USE,"Potential use"]]){
    const group=el("fieldset"),legend=el("legend",`Add ${title.toLowerCase()}`),select=el("select");select.ariaLabel=title;
    for(const concept of vocabulary.concepts.filter(c=>c.kind===kind)){
      const option=el("option",concept.labels.en);option.value=concept.uri;select.append(option);
    }
    const qualification=el("input");qualification.ariaLabel=`${title} qualification`;qualification.maxLength=2000;
    const button=el("button","Add to metadata draft");button.type="button";
    button.addEventListener("click",()=>appendClaim({subject:"resource",property,provenance:"curator_asserted",
      value:{conceptId:select.value,vocabularyVersion:vocabulary.vocabularyVersion,
        ...(qualification.value.trim()?{qualification:qualification.value.trim()}: {})}}));
    group.append(legend,select,qualification,button);root.append(group);
  }
  root.append(el("p","A topic or potential use does not establish impact, suitability, rights or access."));
  return root;
}
