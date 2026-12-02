import {wmsTileUrl} from "./wmsSource.js";
import {mapServerTileUrl} from "./mapServer.js";
import {imageServerTileUrl} from "./imageServer.js";
import {initialCogView} from "./cogInitialView.js";
import {publicSourceUrl} from "./apiResponseContracts.js";

export function publicSourceCatalog(examples) {
  return examples.map(example => {
    publicSourceUrl(example.sourceUrl,"public reference");
    const preview=example.preview, kind=preview.cog?"cog":preview.wms?"wms":preview.xyz?"xyz":preview.imageServer.configuration.serviceKind;
    const spec=preview.cog??preview.wms??preview.xyz??preview.imageServer;
    const configuration=structuredClone(spec.configuration), url=spec.sourceUrl??spec.endpoint, id=`public-source-${example.id}`;
    const initial=kind==="cog"?initialCogView({sourceUrl:url,configuration}):null;
    const bounds=initial?.bounds, view=preview.initialView??{center:[(bounds[0]+bounds[2])/2,(bounds[1]+bounds[3])/2],zoom:13,pitch:0,bearing:0};
    const tileUrl=kind==="wms"?wmsTileUrl(url,configuration):kind==="mapserver"?mapServerTileUrl(url,configuration):kind==="imageserver"?imageServerTileUrl(url,configuration):kind==="xyz"?url:undefined;
    const source={url,sourceUrl:url,format:kind,attribution:example.attribution,termsUrl:example.termsUrl,description:example.description};
    const layer={layerId:`source_${example.id}`,datasetId:id,title:example.title,sourceType:`${kind}-raster`,
      sourceUrl:url,sourceConfiguration:configuration,sourceVersion:1,tileUrl,tileSize:configuration.tileSize,
      scheme:configuration.scheme,minZoom:configuration.minZoom,maxZoom:configuration.maxZoom,
      attribution:example.attribution,bbox:configuration.bounds,geometryType:"Raster",visible:true,opacity:1,order:0,
      governedSource:false,browserCatalogId:id,style:initial?.display.displayRange?{cogDisplay:initial.display}:{},labels:{enabled:false},
      metadata:{source,curated:{previewView:structuredClone(view),...(bounds?{previewBounds:[...bounds]}:{})}}};
    return {id,title:example.title,description:`${example.description} ${example.region}.`,source,
      publicSourceExample:example,layer,view,load:async()=>({layer:structuredClone(layer),source:structuredClone(source)})};
  });
}

// Reopen trusted Catalog references without accepting replacement endpoints from
// a portable file. Analyst title, visibility, order and appearance remain saved.
export function restoreCatalogReference(layer, canonical) {
  if(layer.datasetId!==canonical.datasetId||layer.sourceType!==canonical.sourceType)throw Error("Catalog identity or source type changed.");
  for(const key of ["sourceUrl","sourceConfiguration","sourceVersion","tileUrl","tileSize","scheme","minZoom","maxZoom","attribution","bbox","governedSource"]){
    if(canonical[key]===undefined)delete layer[key];else layer[key]=structuredClone(canonical[key]);
  }
  layer.metadata={...layer.metadata,source:structuredClone(canonical.metadata.source)};return layer;
}
