import {validateMapFilter} from "./mapFilter.js";
import {validateLayerStyleReference} from "./layerStyleReference.js";

const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export function reusableLayerBinding(record) {
  if(!record||!UUID.test(record.layerId)||!UUID.test(record.datasetId)
    ||!Number.isSafeInteger(record.revision)||record.revision<1)throw Error("Reusable Layer identity is invalid");
  return {layerId:record.layerId,datasetId:record.datasetId,revision:record.revision};
}

export function applyReusableLayer(layer,record) {
  reusableLayerBinding(record);
  if(layer.datasetId!==record.datasetId)throw Error("Reusable Layer refers to a different Dataset");
  const definition=record.definition;
  if(definition.dataMode==="retained"&&definition.datasetVersionId!==layer.datasetVersionId)
    throw Error("The preview did not return the reusable Layer's exact Dataset version");
  const presentation=structuredClone(definition.presentation??{});
  if(Object.keys(presentation).some(key=>!["style","labels","filter","opacity","visible","styleReference"].includes(key)))
    throw Error("This Layer has an unsupported presentation option");
  if(presentation.filter)validateMapFilter(presentation.filter);
  if(presentation.styleReference)validateLayerStyleReference(presentation.styleReference);
  return {...structuredClone(layer),...presentation,title:definition.title};
}

export function bindReusableLayer(definition,occurrenceId,record) {
  if(!record)return definition;
  const binding=reusableLayerBinding(record);
  if(!definition.layers.some(layer=>layer.layerId===occurrenceId&&layer.datasetId===binding.datasetId))
    throw Error("Reusable Layer occurrence is missing");
  definition.extensions={...definition.extensions,opengeoLayerBindings:{
    ...definition.extensions?.opengeoLayerBindings,[occurrenceId]:binding}};
  return definition;
}
