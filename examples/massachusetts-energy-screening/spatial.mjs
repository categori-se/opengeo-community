import proj4 from '../../app/node_modules/proj4/dist/proj4-src.js';
import Polygon from '../../app/node_modules/ol/geom/Polygon.js';
import MultiPolygon from '../../app/node_modules/ol/geom/MultiPolygon.js';

export const ANALYSIS_CRS = 'EPSG:26986';
export const ANALYSIS_PROJ4 = '+proj=lcc +lat_1=42.68333333333333 +lat_2=41.71666666666667 +lat_0=41 +lon_0=-71.5 +x_0=200000 +y_0=750000 +datum=NAD83 +units=m +no_defs';
const transform = proj4('EPSG:4326', ANALYSIS_PROJ4);
// Numerical boundary tolerance only; this is not a claim about source accuracy.
export const BOUNDARY_TOLERANCE_M = 0.01;

export function projectPosition(position) {
  if (!Array.isArray(position) || position.length < 2 || !position.slice(0, 2).every(Number.isFinite)
    || Math.abs(position[0]) > 180 || Math.abs(position[1]) > 90) throw TypeError('Invalid longitude/latitude');
  return transform.forward(position.slice(0, 2));
}

export function projectGeometry(geometry) {
  if (geometry.type === 'Point') return {type: 'Point', coordinates: projectPosition(geometry.coordinates)};
  if (!['Polygon', 'MultiPolygon'].includes(geometry.type)) throw TypeError('Expected point or polygon geometry');
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  const projected = polygons.map(polygon => {
    if (!polygon.length) throw TypeError('Empty polygon');
    return polygon.map(ring => {
      if (ring.length < 4 || ring[0][0] !== ring.at(-1)[0] || ring[0][1] !== ring.at(-1)[1]) throw TypeError('Unclosed polygon ring');
      return ring.map(projectPosition);
    });
  });
  return {type: geometry.type, coordinates: geometry.type === 'Polygon' ? projected[0] : projected};
}

export function indexedPolygons(collection) {
  if (collection.type !== 'FeatureCollection') throw TypeError('Expected a FeatureCollection');
  return collection.features.map(feature => {
    const projected = projectGeometry(feature.geometry);
    if (projected.type === 'Point') throw TypeError('Expected polygon Layer');
    const geometry = projected.type === 'Polygon' ? new Polygon(projected.coordinates) : new MultiPolygon(projected.coordinates);
    return {feature, geometry, extent: geometry.getExtent()};
  });
}

export function extentDistance(point, extent) {
  return Math.hypot(Math.max(extent[0] - point[0], 0, point[0] - extent[2]),
    Math.max(extent[1] - point[1], 0, point[1] - extent[3]));
}

/** Distance to the filled polygon in metres: zero inside; holes remain holes. */
export function polygonDistance(point, record) {
  if (record.geometry.intersectsCoordinate(point)) return 0;
  const closest = record.geometry.getClosestPoint(point);
  const distance = Math.hypot(closest[0] - point[0], closest[1] - point[1]);
  return distance <= BOUNDARY_TOLERANCE_M ? 0 : distance;
}

/** Boundary-inclusive, one-to-many join: preserve every match for review. */
export function covering(point, polygons) {
  return polygons.filter(record => extentDistance(point, record.extent) <= BOUNDARY_TOLERANCE_M
    && polygonDistance(point, record) === 0);
}

/** Select intersecting reporting units, not people within a circle. */
export function withinRadius(point, polygons, radiusM) {
  if (!Number.isFinite(radiusM) || radiusM < 0) throw TypeError('Radius must be nonnegative metres');
  return polygons.filter(record => extentDistance(point, record.extent) <= radiusM + BOUNDARY_TOLERANCE_M
    && polygonDistance(point, record) <= radiusM + BOUNDARY_TOLERANCE_M);
}

export function nearestByDesignation(point, polygons) {
  const byId = new Map();
  for (const record of polygons) {
    const properties = record.feature.properties;
    const distanceM = polygonDistance(point, record);
    const previous = byId.get(properties.ACECID);
    if (!previous || distanceM < previous.distanceM) byId.set(properties.ACECID, {
      id: properties.ACECID, name: properties.NAME, designationDate: properties.DES_DATE, distanceM
    });
  }
  return [...byId.values()].sort((a, b) => a.distanceM - b.distanceM || a.id - b.id);
}

export function intersectsWindow(record, bbox) {
  const [west, south, east, north] = bbox;
  const positions = [];
  const walk = value => {
    if (typeof value[0] === 'number') positions.push(value); else for (const child of value) walk(child);
  };
  walk(record.geometry.coordinates);
  const xs = positions.map(p => p[0]), ys = positions.map(p => p[1]);
  return Math.min(...xs) <= east && Math.max(...xs) >= west && Math.min(...ys) <= north && Math.max(...ys) >= south;
}
