// Source folders are provenance/browsing identities, distinct from access workspaces.
export function catalogSourceTree(groups, datasets, projects) {
  const names=new Map(projects.map(p=>[p.id,p.name])),roots=new Map(),leaves=new Map();
  const add=(key,source,workspaceId,count,updatedAt)=>{
    const rootKey=source?'provider:'+source.providerKey:'unrecorded';
    let root=roots.get(rootKey);
    if(!root){root={key:rootKey,label:source?.provider??'Files without a recorded source',source:source?{...source,key:rootKey,url:rootKey}:null,children:[],count:0,updatedAt:null,level:0};roots.set(rootKey,root);}
    let leaf=leaves.get(key);
    if(!leaf){leaf={key,label:source?.label??names.get(workspaceId)??'Shared files',source,workspaceId,children:[],count:0,updatedAt:null,level:1,parent:root};root.children.push(leaf);leaves.set(key,leaf);}
    leaf.count+=count;root.count+=count;
    if(updatedAt&&(!leaf.updatedAt||updatedAt>leaf.updatedAt))leaf.updatedAt=updatedAt;
    if(updatedAt&&(!root.updatedAt||updatedAt>root.updatedAt))root.updatedAt=updatedAt;
    return leaf;
  };
  for(const g of groups)add(g.key,g.source,g.workspaceId,g.count,g.updatedAt);
  for(const d of datasets){const key=d.catalogSource?.key??'workspace:'+d.projectId;let leaf=leaves.get(key);if(!leaf)leaf=add(key,d.catalogSource,d.projectId,0,d.updatedAt);leaf.children.push(d);if(!groups.length){leaf.count++;leaf.parent.count++;}}
  const order=(a,b)=>a.label.localeCompare(b.label,undefined,{numeric:true,sensitivity:'base'});
  for(const root of roots.values())root.children.sort(order);
  return [...roots.values()].sort(order);
}
