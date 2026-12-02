import {publicSourceUrl} from "./apiResponseContracts.js";
import {wmsTileUrl} from "./wmsSource.js";
import {mapServerTileUrl} from "./mapServer.js";
import {imageServerTileUrl} from "./imageServer.js";
import {initialCogView} from "./cogInitialView.js";
import {cogDisplayOptions} from "./cogDisplay.js";

const types=new Set(["xyz-raster","wms-raster","mapserver-raster","imageserver-raster","cog-raster"]);
export function canvasRasterSource(layer) {
  if(!types.has(layer?.sourceType))return null;
  const c=layer.sourceConfiguration??{},kind=layer.sourceType.replace(/-raster$/,"");
  publicSourceUrl(layer.sourceUrl,kind);
  if(kind==="cog"){
    if(!Array.isArray(c.bounds)||c.bounds.length!==4||!c.bounds.every(Number.isFinite))throw Error("The raster extent is unavailable.");
    const source={sourceUrl:layer.sourceUrl,configuration:c};return {kind,source,initial:initialCogView(source),display:cogDisplayOptions(layer)};
  }
  const template=kind==="wms"?wmsTileUrl(layer.sourceUrl,c):kind==="mapserver"?mapServerTileUrl(layer.sourceUrl,c):kind==="imageserver"?imageServerTileUrl(layer.sourceUrl,c):layer.sourceUrl;
  return {kind:"tiles",tileSize:c.tileSize??256,minZoom:c.minZoom??0,maxZoom:c.maxZoom??18,
    tileUrl:coordinate=>{const [z,x,y]=coordinate,half=20037508.342789244,width=2*half/2**z;
      const bbox=[x*width-half,half-(y+1)*width,(x+1)*width-half,half-y*width];
      return template.replaceAll("{bbox-epsg-3857}",bbox.join(",")).replaceAll("{z}",z).replaceAll("{x}",x).replaceAll("{y}",c.scheme==="tms"?2**z-y-1:y);}};
}
