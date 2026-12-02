// Temporary inspection defaults. They never change the source extent or values.
export function initialCogView(source) {
  const extent = source.configuration.bounds;
  const supplied = source.configuration.referenceMetadata?.normalized?.interiorPoint;
  const inside = point => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite)
    && point[0] > extent[0] && point[0] < extent[2] && point[1] > extent[1] && point[1] < extent[3];
  const center = inside(supplied) ? supplied : [(extent[0] + extent[2]) / 2, (extent[1] + extent[3]) / 2];
  const width = Math.min(.08, extent[2] - extent[0]), height = Math.min(.08, extent[3] - extent[1]);
  const west = Math.max(extent[0], Math.min(center[0] - width / 2, extent[2] - width));
  const south = Math.max(extent[1], Math.min(center[1] - height / 2, extent[3] - height));
  const result = {bounds: [west, south, west + width, south + height], display: {},
    note: "A small source window opens first. Pan or zoom, then refresh to inspect another area."};
  const curated = source.configuration.referenceMetadata?.curated?.previewBounds;
  if (Array.isArray(curated) && curated.length === 4 && curated.every(Number.isFinite)
    && curated[0] >= extent[0] && curated[1] >= extent[1] && curated[2] <= extent[2] && curated[3] <= extent[3]
    && curated[0] < curated[2] && curated[1] < curated[3]) result.bounds = [...curated];
  if (source.configuration.bands.length !== 1) return result;
  const url = new URL(source.sourceUrl);
  const loss = url.hostname === "storage.googleapis.com"
    && /\/earthenginepartners-hansen\/GFC-(20\d{2})-v[\d.]+\/Hansen_GFC-\1-v[\d.]+_lossyear_[^/]+\.tif$/i.exec(url.pathname);
  if (loss && Number(loss[1]) > 2000) {
    result.display = {displayRange: {minimum: 1, maximum: Number(loss[1]) - 2000}, noDataValue: 0};
    result.note += ` Forest-loss year codes: 1 = 2001; ${Number(loss[1]) - 2000} = ${loss[1]}. Code 0 (no recorded loss) is hidden for this display; it is not a statement about forest absence.`;
  } else if (/^copernicus-dem-(30|90)m\.s3[.-]/.test(url.hostname) && /Copernicus_DSM_COG_/.test(url.pathname)) {
    result.display = {displayRange: {minimum: 0, maximum: 9000}, noDataValue: null};
    result.note += " Elevation display: 0–9,000 metres; this contrast range is not a measured local minimum or maximum.";
  } else if (url.hostname === "data.chc.ucsb.edu" && /\/CHIRPS\/v3\.0\/monthly\//.test(url.pathname)) {
    result.display = {displayRange: {minimum: 0, maximum: 1000}, noDataValue: null};
    result.note += " Rainfall display: numeric values 0–1,000. Consult the source metadata for units and missing values before analysis.";
  }
  return result;
}
