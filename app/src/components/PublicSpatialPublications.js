import {publicSpatialManager} from "../lib/publicSpatialManagement.js";

export function PublicSpatialPublications({state, service, binding}) {
  const panel=document.createElement("details");panel.className="service-connection";
  const summary=document.createElement("summary");summary.textContent="Public data connection";
  const content=document.createElement("div"),feedback=document.createElement("p");
  feedback.setAttribute("role","status");feedback.setAttribute("aria-live","polite");
  panel.append(summary,content,feedback);
  const projectId=state.project.id,organizationId=state.organization.id,client=state.adapter;
  const stillCurrent=()=>!disposed && state.project.id===projectId && state.organization.id===organizationId && state.adapter===client;
  const manager=publicSpatialManager({client,projectId,organizationId,serviceId:service.id,binding,stillCurrent,
    origin:document.defaultView.location.href});
  let snapshot=null,busy=false,disposed=false,needsRefresh=false,loadController=null;
  const canManage=()=>state.organization.callerRole==="admin" || ["owner","editor"].includes(state.project.callerRole);
  const eligible=()=>snapshot?.resource.state==="published" && snapshot.resource.visibility==="public"
    && !binding.stale && binding.withdrawnAt===null && !service.disabledAt;
  function text(value,tag="p") {const node=document.createElement(tag);node.textContent=value;return node;}
  function button(label,action) {
    const node=document.createElement("button");node.type="button";node.className="platform-button secondary";
    node.textContent=label;node.disabled=busy;node.addEventListener("click",action);return node;
  }
  function message(error,{write=false}={}) {
    if(error?.code==="connection_scope_changed")return "The account or project changed. Reopen Services.";
    if(error?.status===401)return "Sign in again to manage public connections.";
    if(error?.status===403)return "You do not have permission to manage this public connection.";
    if(error?.status===409)return "Public access needs a current public resource and WMS publication. Review WMS map publishing, then refresh access.";
    return write ? "Public access could not be updated. Refresh access to check whether the change completed."
      : "Public connection details could not be loaded. Try loading access again.";
  }
  async function load() {
    if(busy || !stillCurrent())return;
    busy=true;loadController=new AbortController();panel.setAttribute("aria-busy","true");
    content.replaceChildren(text("Loading public access…"));feedback.textContent="";
    try {
      snapshot=await manager.load({signal:loadController.signal});needsRefresh=false;
    } catch(error) {
      if(error?.name!=="AbortError" && stillCurrent())feedback.textContent=message(error);
      snapshot=null;
    } finally {
      busy=false;panel.removeAttribute("aria-busy");
      if(stillCurrent() && panel.open)render();
    }
  }
  async function change(action,done) {
    if(busy || needsRefresh || !stillCurrent())return;
    busy=true;panel.setAttribute("aria-busy","true");render();feedback.textContent="Updating public access…";
    try {
      await action();feedback.textContent=done;
    } catch(error) {
      needsRefresh=true;feedback.textContent=message(error,{write:true});
    } finally {
      busy=false;panel.removeAttribute("aria-busy");
      if(stillCurrent())render();
    }
  }
  function render() {
    content.replaceChildren();
    if(!snapshot) {content.append(button("Try loading access again",load));return;}
    const active=snapshot.publications.find(record=>record.disabledAt===null);
    const mapActive=active && snapshot.mapServices.some(record=>record.id===active.wmsServiceId);
    if(active) {
      content.append(text(eligible() && mapActive && !needsRefresh
        ? "Anyone with this connection can read the published collection's geometry and attributes."
        : "A public connection is saved. Access depends on the resource, map service and collection remaining public and current."));
      const formatLabel=text("Connection format","label"),format=document.createElement("select");
      format.setAttribute("aria-label","Public connection format");
      for(const [value,label] of [["geojson","GeoJSON"],["wfs","Configured WFS client"],["xyz","XYZ images"],["arcgis","GeoMoose ArcGIS vector source"],["image","ArcGIS raster source"]]) {
        const option=document.createElement("option");option.value=value;option.textContent=label;format.append(option);
      }
      formatLabel.append(format);
      const addressLabel=text("Public connection URL","label"),address=document.createElement("input");
      address.readOnly=true;address.setAttribute("aria-label","Public connection URL");
      const help=text("");
      const updateAddress=()=>{
        address.value=needsRefresh?"":manager.url(active.id,format.value);
        help.textContent={geojson:"GeoJSON is paged. Follow the response's next link to read additional features.",
          wfs:"Use a GetFeature client with type opengeo:features. Public WFS discovery is not yet available.",
          xyz:"Only prepared PNG tiles are available; reading a tile does not start preparation.",
          arcgis:"Use this as a GeoMoose ArcGIS vector source. Layer metadata discovery is not yet available.",
          image:"Use a configured ArcGIS raster client. Only prepared images are available."}[format.value];
      };updateAddress();
      format.addEventListener("change",updateAddress);addressLabel.append(address);
      const copy=button("Copy public URL",async()=>{
        if(!stillCurrent() || !address.value)return;
        try {await document.defaultView.navigator.clipboard.writeText(address.value);feedback.textContent="Public URL copied.";}
        catch {address.focus();address.select();feedback.textContent="Public URL selected. Copy it to continue.";}
      });copy.disabled=busy || needsRefresh;
      const disable=button("Disable public connection",()=>change(async()=>{
        const disabled=await manager.disable(active.id);
        snapshot.publications=snapshot.publications.map(record=>record.id===disabled.id?disabled:record);
      },"Public connection disabled. Private project access is unchanged."));
      disable.disabled=busy || needsRefresh || !canManage();
      content.append(formatLabel,addressLabel,help,copy,disable);
    } else {
      content.append(text("No public data connection is enabled for this collection."));
      if(!eligible())content.append(text("Publish the resource with public visibility and keep its collection current before enabling public data access."));
      if(!snapshot.capabilities.canPublish)content.append(text("A resource publisher must enable public data access."));
      if(!snapshot.mapServices.length) {
        content.append(text("A project public map service is also required. Enabling it exposes the project's published public WMS layers; it does not grant feature access."));
        const maps=button("Enable project public map service",()=>change(async()=>{
          snapshot.mapServices.push(await manager.enableMaps());
        },"Public map service enabled. Review feature access separately."));
        maps.disabled=busy || needsRefresh || !canManage() || !snapshot.capabilities.canPublish || !eligible();
        content.append(maps);
      } else {
        const label=text("Public map service","label"),maps=document.createElement("select");
        maps.setAttribute("aria-label","Public map service");
        for(const record of snapshot.mapServices) {const option=document.createElement("option");option.value=record.id;option.textContent=record.title;maps.append(option);}
        label.append(maps);
        const reviewLabel=document.createElement("label"),review=document.createElement("input");
        review.type="checkbox";reviewLabel.append(review,document.createTextNode(" Allow anyone to read this collection's geometry and attributes."));
        const publish=button("Enable public data connection",()=>{
          if(!review.checked || !snapshot.capabilities.canPublish || !canManage() || !eligible())return;
          const mapId=maps.value;
          void change(async()=>{snapshot.publications.unshift(await manager.create(mapId));},"Public data connection enabled.");
        });
        const update=()=>{publish.disabled=busy || needsRefresh || !review.checked || !snapshot.capabilities.canPublish || !canManage() || !eligible();};
        review.addEventListener("change",update);update();content.append(label,reviewLabel,publish);
      }
    }
    content.append(button("Refresh access",load));
  }
  panel.addEventListener("toggle",()=>{
    if(!panel.open)loadController?.abort();
    else if(!snapshot)void load();
  });
  panel.dispose=()=>{disposed=true;loadController?.abort();snapshot=null;content.replaceChildren();feedback.textContent="";};
  return panel;
}
