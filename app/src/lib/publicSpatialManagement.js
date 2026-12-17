import {UUID_PATTERN} from "./apiResponseContracts.js";
import {parsePublicWmsService, parseResourceCapabilities} from "./apiClient.js";

const uuid = value => {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) throw new TypeError("Invalid public connection scope");
  return value.toLowerCase();
};

export function publicSpatialManager({client, projectId, organizationId, serviceId, binding,
  stillCurrent = () => true, origin = globalThis.location?.href}) {
  projectId=uuid(projectId);organizationId=uuid(organizationId);serviceId=uuid(serviceId);
  const bindingId=uuid(binding.id),resourceId=uuid(binding.resourceId),baseUrl=client.baseUrl;
  const base=new URL(baseUrl || "/api",origin);
  if (base.username || base.password || base.search || base.hash
    || !(base.protocol==="https:" || base.protocol==="http:" && ["localhost","127.0.0.1","[::1]"].includes(base.hostname)))
    throw new TypeError("Public connections require HTTPS or local loopback");
  const project=`/projects/${projectId}`,service=`${project}/spatial-services/${serviceId}`;
  const publications=`${service}/collections/${bindingId}/publications`;
  const scope=async()=>{
    if(!stillCurrent() || client.baseUrl!==baseUrl || await client.organizationProvider()!==organizationId)
      throw Object.assign(new Error("The selected account or project changed. Reopen Services."),{code:"connection_scope_changed"});
  };
  async function request(path,{signal,...options}={}) {
    await scope();
    const value=await client.request(path,{...options,signal:signal??AbortSignal.timeout(20000),
      organizationId,beforeDispatch:scope});
    await scope();return value;
  }
  function publication(value) {
    if(!value || typeof value!=="object" || uuid(value.project_id)!==projectId
      || uuid(value.service_id)!==serviceId || uuid(value.binding_id)!==bindingId
      || !Object.hasOwn(value,"disabled_at") || !Object.hasOwn(value,"disabled_by")
      || value.disabled_at!==null && (typeof value.disabled_at!=="string" || !Number.isFinite(Date.parse(value.disabled_at)))
      || (value.disabled_at===null)!==(value.disabled_by===null))throw new TypeError("Public connection response scope mismatch");
    return {id:uuid(value.publication_id),projectId,serviceId,bindingId,wmsServiceId:uuid(value.wms_service_id),
      disabledAt:value.disabled_at,disabledBy:value.disabled_by===null?null:uuid(value.disabled_by)};
  }
  return {
    async load({signal}={}) {
      const [records,maps,capabilities,resource]=await Promise.all([
        request(publications,{signal}),request(`${project}/public-wms-services`,{signal}),
        request(`${project}/resources/${resourceId}/capabilities`,{signal}),request(`${project}/resources/${resourceId}`,{signal})]);
      if(!Array.isArray(records) || records.length>100 || !Array.isArray(maps)
        || uuid(resource.id)!==resourceId)throw new TypeError("Invalid public connection inventory");
      // The legacy WMS list includes retained disabled history. Only its one
      // active project service is relevant to a new public connection.
      const currentMaps=maps.filter(item=>item?.disabled_at===null);
      if(currentMaps.length>1)throw new TypeError("Multiple active project map services");
      const mapServices=currentMaps.map(parsePublicWmsService);
      if(mapServices.some(item=>item.projectId!==projectId))throw new TypeError("Public map service scope mismatch");
      return {publications:records.map(publication),mapServices:mapServices.filter(item=>!item.disabledAt),
        capabilities:parseResourceCapabilities(capabilities),resource};
    },
    async create(wmsServiceId) {
      return publication(await request(publications,{method:"POST",body:{wms_service_id:uuid(wmsServiceId)}}));
    },
    async disable(publicationId) {
      publicationId=uuid(publicationId);
      const result=publication(await request(`${service}/publications/${publicationId}/disable`,{method:"POST"}));
      if(result.id!==publicationId || result.disabledAt===null)throw new TypeError("Public connection disable was not confirmed");
      return result;
    },
    async enableMaps() {
      const result=parsePublicWmsService(await request(`${project}/public-wms-services`,{method:"POST",body:{title:"Public maps"}}));
      if(result.projectId!==projectId || result.disabledAt!==null)throw new TypeError("Public map service was not enabled");
      return result;
    },
    url(publicationId,format="geojson") {
      publicationId=uuid(publicationId);
      const name=binding.collectionName;
      if(!/^[a-z0-9][a-z0-9-]{0,99}$/.test(name))throw new TypeError("Invalid public collection name");
      const root=`${base.href.replace(/\/$/,"")}/public/organizations/${organizationId}/projects/${projectId}/services/${publicationId}`;
      const suffix={geojson:`/ogc/collections/${name}/items?limit=100`,wfs:`/wfs/${name}`,
        xyz:`/xyz/${name}/{z}/{x}/{y}.png`,arcgis:`/arcgis/rest/services/${name}/FeatureServer/0`,
        image:`/arcgis/rest/services/${name}/MapServer`}[format];
      if(!suffix)throw new TypeError("Unsupported public connection format");
      return root+suffix;
    }
  };
}
