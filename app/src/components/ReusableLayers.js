import {CatalogResourceMapAction} from "./CatalogResourceMapAction.js";
const el=(tag,text="")=>{const node=document.createElement(tag);node.textContent=text;return node;};

export function ReusableLayers({adapter,dataset}) {
  const root=el("section"),status=el("p"),list=el("div"),load=el("button","Load reusable Layers");
  load.type="button";status.role="status";let disposed=false,busy=false,previews=[];
  root.append(el("h2","Reusable Layers"),el("p","A Dataset identifies the data. Reusable Layers retain independent presentation choices; adding one to a Project keeps the same Dataset."),load,status,list);
  async function refresh(){
    if(disposed||busy)return;busy=true;load.disabled=true;
    try{
      const rows=await adapter.listReusableLayers(dataset.id);if(disposed)return;
      previews.forEach(p=>p.dispose());previews=[];list.replaceChildren();
      for(const row of rows){
        const item=el("article");item.append(el("h3",row.definition.title),el("p",`Layer ${row.layerId} · revision ${row.revision} · ${row.definition.dataMode==="retained"?"retained data edition":"live source reference"}`));
        const preview=CatalogResourceMapAction({adapter,dataset,reusableLayer:row});
        if(preview){item.append(preview.button,preview.panel);previews.push(preview);}
        list.append(item);
      }
      status.textContent=rows.length?`${rows.length} reusable Layers.`:"No reusable spatial Layer is recorded. Tables can remain Datasets without a map presentation.";
    }catch{if(!disposed)status.textContent="Reusable Layers could not load. Existing Dataset inspection remains available.";}
    finally{busy=false;if(!disposed)load.disabled=false;}
  }
  load.addEventListener("click",refresh);
  if(dataset.capabilities?.edit&&typeof adapter.saveReusableLayer==="function"){
    const form=el("form"),label=el("label","Layer title "),title=el("input"),save=el("button","Create reusable Layer");title.required=true;title.maxLength=300;title.value=dataset.name;
    label.append(title);form.append(label,save);
    form.addEventListener("submit",async event=>{
      event.preventDefault();if(disposed||busy)return;busy=true;save.disabled=true;
      try{
        await adapter.saveReusableLayer({datasetId:dataset.id,definition:{schemaVersion:"opengeo.layer.1.0.0",title:title.value.trim(),
          dataMode:dataset.currentVersionId?"retained":"live_unpinned",datasetVersionId:dataset.currentVersionId??null,presentation:{}}});
        if(!disposed){busy=false;await refresh();}
      }catch{if(!disposed)status.textContent="The Layer save was not confirmed. Reload the list before trying again.";}
      finally{busy=false;if(!disposed)save.disabled=false;}
    });root.append(form);
  }
  root.dispose=()=>{disposed=true;previews.forEach(p=>p.dispose());};return root;
}
