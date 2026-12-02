import {defaultSiteConfiguration, normalizeSiteConfiguration, pageRoute, markdownDraft,
  readManagedSiteConfiguration, siteNavigationPages, siteRouteKey} from '../lib/publicationSiteConfiguration.js';

/** Uses the existing working tree and Save draft. Opening this panel neither
 * builds nor publishes, and reads only config plus a deliberately selected page. */
export function PublicationSiteSettings({getContext, apply, onAddresses}) {
  const root = document.createElement('section'); root.className = 'publication-site-settings';
  const el = (tag, value) => {const node = document.createElement(tag); if(value)node.textContent=value; return node;};
  const button = (value, action) => {const node=el('button',value);node.type='button';node.className='platform-button secondary';node.onclick=action;return node;};
  const field = (name, value='', type='text') => {
    const input=el('input');input.type=type;input.ariaLabel=name;
    if(type==='checkbox')input.checked=Boolean(value);else input.value=value;
    const label=el('label');label.append(el('span',name),input);return{input,label};
  };
  root.append(el('h3','Site & pages'),el('p','Manage the website title, navigation and page visibility in this draft. Save and preview the draft, then choose an approved address in Publish. Your current public edition stays unchanged until you publish its replacement.'));
  const addresses=button('Choose publishing address…',onAddresses);
  const load=button('Open site controls',()=>void open());
  const status=el('p');status.role='status';status.setAttribute('aria-live','polite');
  const form=el('div');form.hidden=true;
  let context=null, model=null, busy=false, generation=0, changed=false, selected=-1;
  const editedDrafts=new Set();
  const siteTitle=field('Website title'),tagline=field('Website tagline'),description=field('Website description');
  const appearance=el('select');appearance.ariaLabel='Default appearance';
  for(const [value,name]of [['auto','Match device'],['light','Light'],['dark','Dark']]){const option=el('option',name);option.value=value;appearance.append(option);}
  const appearanceLabel=el('label');appearanceLabel.append(el('span','Default appearance'),appearance);
  const sections=el('div');sections.className='publication-site-sections';
  const pageSelect=el('select');pageSelect.ariaLabel='Website page';
  const pageName=field('Navigation label'),pagePath=field('Page URL'),listed=field('List in navigation',false,'checkbox'),draft=field('Keep page as draft',false,'checkbox');
  const section=el('select');section.ariaLabel='Navigation section';const sectionLabel=el('label');sectionLabel.append(el('span','Navigation section'),section);
  const pageNote=el('p');const pageForm=el('div');pageForm.className='publication-page-properties';
  const move=(delta)=>{const page=model.pages[selected],same=model.pages.filter(p=>p.section===page.section).sort((a,b)=>a.order-b.order),index=same.indexOf(page),other=same[index+delta];if(!other)return;same.forEach((p,i)=>p.order=i);[page.order,other.order]=[other.order,page.order];dirty();renderPages();};
  const up=button('Move page up',()=>move(-1)),down=button('Move page down',()=>move(1));
  const preview=el('nav');preview.ariaLabel='Draft navigation preview';
  const previewBox=el('details');previewBox.append(el('summary','Preview navigation'),preview);
  const applyButton=button('Apply site changes to draft',()=>void commit());
  applyButton.disabled=true;
  const add=button('Add a website link',()=>{
    let n=1;while(model.pages.some(p=>p.path==='/new-page-'+n))++n;
    model.pages.push({name:'New page',path:'/new-page-'+n,section:model.sections[0].id,listed:false,draft:false,order:model.pages.length});
    selected=model.pages.length-1;dirty();renderPages();void selectPage();
  });
  const remove=button('Remove navigation entry',()=>{model.pages.splice(selected,1);selected=Math.min(selected,model.pages.length-1);dirty();renderPages();void selectPage();});
  pageForm.append(pageName.label,pagePath.label,sectionLabel,listed.label,draft.label,pageNote,up,down,remove);
  const addSection=button('Add navigation section',()=>{
    if(model.sections.length>=12){status.textContent='Use at most 12 navigation sections.';return;}
    let n=model.sections.length+1;while(model.sections.some(s=>s.id==='section-'+n))++n;
    model.sections.push({id:'section-'+n,label:'New section',path:'/section-'+n+'/',listed:false});dirty();renderSections();
  });
  form.append(siteTitle.label,tagline.label,description.label,appearanceLabel,el('h4','Navigation sections'),sections,addSection,
    el('h4','Pages and links'),el('p','Unlisted pages still have public URLs when published. Draft Markdown pages are excluded from the next build. Hiding a navigation link does not withdraw another publication or change its permissions.'),
    pageSelect,add,pageForm,previewBox,applyButton);
  const reset=button('Reset site controls',()=>{changed=false;++generation;void open();});
  root.append(addresses,load,reset,status,form);
  function dirty(){changed=true;applyButton.disabled=false;status.textContent='Site changes have not been applied to the working draft.';renderPreview();}
  for(const control of [siteTitle.input,tagline.input,description.input,appearance])control.addEventListener('input',dirty);
  function readBrand(){model.title=siteTitle.input.value;model.tagline=tagline.input.value;model.description=description.input.value;model.appearance=appearance.value;}
  function renderPreview(){
    preview.replaceChildren();if(!model)return;
    try{readBrand();for(const group of siteNavigationPages(model)){const block=el('div');block.append(el('strong',group.name));for(const page of group.pages??[])block.append(el('p',page.name+' · '+page.path));preview.append(block);}}
    catch(error){preview.append(el('p',error.message));}
  }
  function renderSections(){
    sections.replaceChildren();section.replaceChildren();
    model.sections.forEach((item,index)=>{
      const row=el('fieldset'),name=field('Section label '+(index+1),item.label),path=field('Section URL '+(index+1),item.path),shown=field('Show section '+(index+1),item.listed,'checkbox');
      for(const [control,key]of [[name.input,'label'],[path.input,'path'],[shown.input,'listed']])control.oninput=()=>{item[key]=control.type==='checkbox'?control.checked:control.value;dirty();};
      const shift=delta=>{const other=index+delta;if(other<0||other>=model.sections.length)return;[model.sections[index],model.sections[other]]=[model.sections[other],model.sections[index]];dirty();renderSections();};
      row.append(el('legend','Section '+(index+1)),name.label,path.label,shown.label,button('Move section up',()=>shift(-1)),button('Move section down',()=>shift(1)));sections.append(row);
      const option=el('option',item.label);option.value=item.id;section.append(option);
    });
    if(model.pages[selected])section.value=model.pages[selected].section;
  }
  function renderPages(){
    pageSelect.replaceChildren();model.pages.forEach((page,index)=>{const option=el('option',page.name+' · '+page.path+(page.draft?' · draft':!page.listed?' · unlisted':''));option.value=String(index);pageSelect.append(option);});
    if(selected<0&&model.pages.length)selected=0;pageSelect.value=String(selected);pageForm.hidden=selected<0;
    renderPreview();
  }
  async function selectPage(){
    const token=++generation,page=model.pages[selected];if(!page){pageForm.hidden=true;return;}
    pageForm.hidden=false;pageName.input.value=page.name;pagePath.input.value=page.path;section.value=page.section;listed.input.checked=page.listed;
    draft.input.checked=page.draft;draft.input.disabled=true;pageNote.textContent=page.sourcePath?'Reading page status…':'This link points to a separately managed page. Its owner controls publication and draft status.';
    if(page.sourcePath){
      try{const source=await context.readText(page.sourcePath);if(token!==generation)return;context.assertCurrent();
        if(!editedDrafts.has(page.sourcePath)){page.draft=markdownDraft(source);draft.input.checked=page.draft;renderPages();}
        draft.input.disabled=false;pageNote.textContent='Source: '+page.sourcePath+'. URL changes within this folder retain an old-URL redirect. Use Files for moves between folders.';
      }catch(error){if(token===generation)pageNote.textContent=error.message;}
    }
  }
  pageSelect.onchange=()=>{selected=Number(pageSelect.value);void selectPage();};
  for(const [control,key]of [[pageName.input,'name'],[pagePath.input,'path'],[section,'section'],[listed.input,'listed'],[draft.input,'draft']])control.oninput=()=>{
    const page=model.pages[selected];page[key]=control.type==='checkbox'?control.checked:control.value;
    if(key==='draft'&&page.sourcePath)editedDrafts.add(page.sourcePath);dirty();renderPages();
  };
  async function open(){
    if(busy)return;if(changed){status.textContent='Apply your site changes before reopening the controls.';return;}
    busy=true;load.disabled=true;status.textContent='Opening site settings…';
    try{
      context=await getContext();context.assertCurrent();
      if(!context.framework)throw Error('This publication uses HTML or a notebook entry. Manage its public address in Publish; its source remains in Files. Site controls currently require a Framework Markdown entry.');
      const config=await context.readText('observablehq.config.js',{optional:true});context.assertCurrent();
      model=readManagedSiteConfiguration(config??'')??defaultSiteConfiguration({title:context.title,pages:context.paths.filter(p=>p.endsWith('.md')&&(context.sourceRoot?p.startsWith(context.sourceRoot+'/'):true)).map((path,index)=>({name:path.split('/').at(-1).replace(/\.md$/,''),path:pageRoute(path,context.sourceRoot),sourcePath:path,section:'data',listed:false,draft:false,order:index}))});
      // Keep unlisted source pages discoverable in Studio, without listing them
      // publicly or assuming their existing draft flag is false.
      for(const path of context.paths.filter(p=>p.endsWith('.md')&&(context.sourceRoot?p.startsWith(context.sourceRoot+'/'):true))){
        const route=pageRoute(path,context.sourceRoot);
        const existing=model.pages.find(p=>p.sourcePath===path||siteRouteKey(p.path)===siteRouteKey(route));
        if(existing){
          // A listed URL may have been authored before source bindings existed.
          // Resolve aliases without adding a second entry or changing its listing.
          if(!existing.sourcePath)existing.sourcePath=path;
          continue;
        }
        model.pages.push({name:path.split('/').at(-1).replace(/\.md$/,''),path:route,sourcePath:path,section:model.sections[0].id,listed:false,draft:false,order:model.pages.length});
      }
      siteTitle.input.value=model.title;tagline.input.value=model.tagline;description.input.value=model.description;appearance.value=model.appearance;
      selected=model.pages.length?0:-1;editedDrafts.clear();renderSections();renderPages();form.hidden=false;
      status.textContent=config&&readManagedSiteConfiguration(config)?'Opened saved site controls.':'Existing authored settings remain until you apply site controls. Review the navigation before applying; source pages start unlisted.';
      await selectPage();
    }catch(error){status.textContent=error.message;form.hidden=true;}
    finally{busy=false;load.disabled=false;}
  }
  async function commit(){
    if(busy||!changed)return;busy=true;applyButton.disabled=true;form.inert=true;
    try{readBrand();context.assertCurrent();const next=normalizeSiteConfiguration(model);await apply({context,settings:next,editedDrafts:[...editedDrafts]});
      changed=false;editedDrafts.clear();status.textContent='Applied to the working draft. Save draft, preview, then publish when ready.';form.hidden=true;model=null;
    }catch(error){status.textContent='Changes were not applied: '+error.message;applyButton.disabled=false;}
    finally{busy=false;form.inert=false;}
  }
  root.openSiteControls=()=>{if(!form.hidden)return;void open();};
  root.hasPendingChanges=()=>changed||busy;
  return root;
}
