import WFS from "ol/format/WFS.js";
import GeoJSON from "ol/format/GeoJSON.js";

const WFS_NS = "http://www.opengis.net/wfs/2.0";
const GML_NS = "http://www.opengis.net/gml/3.2";
const XSI_NS = "http://www.w3.org/2001/XMLSchema-instance";
const CRS84 = new Set(["CRS:84", "urn:ogc:def:crs:OGC::CRS84",
  "urn:ogc:def:crs:OGC:1.3:CRS84", "http://www.opengis.net/def/crs/OGC/1.3/CRS84"]);
const GEOMETRY_ELEMENTS = new Set(["Point", "MultiPoint", "pointMember", "pointMembers",
  "LineString", "MultiCurve", "MultiLineString", "curveMember", "curveMembers",
  "lineStringMember", "lineStringMembers", "Polygon", "MultiSurface", "MultiPolygon",
  "surfaceMember", "surfaceMembers", "polygonMember", "polygonMembers",
  "exterior", "interior", "LinearRing", "pos", "posList"]);
const local = name => name.split(":").at(-1);
const require = condition => {if (!condition) throw new Error("Unsupported WFS GML page");};

// Decode one explicitly selected WFS 2.0 / GML 3.2 page. The caller applies the
// same feature/identity/property/position validator used for ordinary GeoJSON.
// No linked schema, geometry reference, entity or advertised next page is read.
export function decodeWfsGmlPage(bytes, contract) {
  require(bytes.byteLength <= 8_388_608 && typeof globalThis.DOMParser === "function");
  const source = new TextDecoder("utf-8", {fatal:true}).decode(bytes);
  require(!/<!DOCTYPE|<!ENTITY/i.test(source));
  const doc = new DOMParser().parseFromString(source, "application/xml");
  const root = doc.documentElement;
  require(!doc.getElementsByTagName("parsererror").length
    && root?.namespaceURI === WFS_NS && root.localName === "FeatureCollection");
  let nodes = 0;
  const stack = [[root, 0]];
  while (stack.length) {
    const [node, depth] = stack.pop();
    require(++nodes <= 50_000 && depth <= 32 && node.attributes.length <= 32);
    for (const attribute of node.attributes) {
      require(attribute.localName !== "href" && attribute.localName !== "base");
    }
    for (const child of node.children) stack.push([child, depth + 1]);
  }
  const members = [...root.children].filter(node => node.namespaceURI === WFS_NS && node.localName === "member");
  require(members.length <= contract.pageSize && [...root.children].every(node => members.includes(node)
    || node.namespaceURI === GML_NS && node.localName === "boundedBy"));
  const type = local(contract.typeName), prefix = contract.typeName.includes(":") ? contract.typeName.split(":")[0] : null;
  const namespace = prefix ? root.lookupNamespaceURI(prefix) : members[0]?.firstElementChild?.namespaceURI;
  require(members.length === 0 || typeof namespace === "string" && namespace.length > 0
    && ![WFS_NS, GML_NS].includes(namespace));
  const fields = contract.fields.map(local), geometryName = local(contract.geometryName);
  require(new Set(fields).size === fields.length && !fields.includes(geometryName));
  let positions = 0;
  const properties = members.map(member => {
    require(member.children.length === 1);
    const feature = member.firstElementChild;
    require(feature.localName === type && feature.namespaceURI === namespace);
    const seen = new Set(), values = {};
    let geometry;
    for (const property of feature.children) {
      require(property.namespaceURI === namespace && !seen.has(property.localName));
      seen.add(property.localName);
      if (property.localName === geometryName) {
        require(property.children.length === 1);
        geometry = property.firstElementChild;
        continue;
      }
      // Nested/geometry-bearing properties cannot silently become display data.
      require(property.children.length === 0);
      const index = fields.indexOf(property.localName);
      if (index < 0) continue;
      const nil = property.getAttributeNS(XSI_NS, "nil");
      require(nil === null || ["true", "false", "1", "0"].includes(nil));
      require([...property.attributes].every(attribute => attribute.namespaceURI === XSI_NS
        && attribute.localName === "nil"));
      if (nil === "true" || nil === "1") require(!property.textContent.trim());
      values[contract.fields[index]] = nil === "true" || nil === "1" ? null : property.textContent;
    }
    require(geometry && seen.has(local(contract.identityField)));
    const srs = geometry.getAttribute("srsName") ?? propertySrs(geometry.parentElement, feature, root);
    require(CRS84.has(srs));
    // The request's OGC CRS84 alias is not registered by every OL build. All
    // admitted spellings have the same longitude/latitude axes; normalize only
    // this parsed DOM, never guess a CRS or change retained source metadata.
    geometry.setAttribute("srsName", "CRS:84");
    for (const node of [geometry, ...geometry.getElementsByTagName("*")]) {
      require(node.namespaceURI === GML_NS && GEOMETRY_ELEMENTS.has(node.localName));
      validateGeometryStructure(node);
      if (node.hasAttribute("srsName")) {
        require(CRS84.has(node.getAttribute("srsName")));
        node.setAttribute("srsName", "CRS:84");
      }
      if (node.hasAttribute("srsDimension")) require(node.getAttribute("srsDimension") === "2");
      if (["pos", "posList"].includes(node.localName)) {
        let tokenCount = 0;
        for (const [value] of node.textContent.matchAll(/\S+/g)) {
          require(++tokenCount + positions * 2 <= 400_000
            && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)
            && Number.isFinite(Number(value)));
        }
        require(tokenCount >= 2 && tokenCount % 2 === 0
          && (node.localName !== "pos" || tokenCount === 2));
        positions += tokenCount / 2;
        if (node.hasAttribute("count")) require(/^\d+$/.test(node.getAttribute("count"))
          && Number(node.getAttribute("count")) === tokenCount / 2);
      }
    }
    return values;
  });
  const features = new WFS({version:"2.0.0",featureNS:namespace,featureType:type})
    .readFeatures(root,{dataProjection:"CRS:84",featureProjection:"CRS:84"});
  require(features.length === members.length);
  const collection = new GeoJSON().writeFeaturesObject(features,{dataProjection:"CRS:84",featureProjection:"CRS:84"});
  for (let i = 0; i < collection.features.length; i++) {
    require(features[i].getGeometryName() === geometryName && collection.features[i].geometry);
    collection.features[i].properties = properties[i];
    // OL expands the admitted 2D tuples to XYZ with a synthetic zero altitude.
    // Restore the source dimension before the shared strict 2D validation.
    collection.features[i].geometry.coordinates = source2D(collection.features[i].geometry.coordinates);
  }
  for (const name of ["numberMatched", "numberReturned", "timeStamp"]) {
    if (root.hasAttribute(name)) collection[name] = name === "timeStamp" ? root.getAttribute(name) : count(root.getAttribute(name));
  }
  return collection;
}

function validateGeometryStructure(node) {
  const names = [...node.children].map(child => child.localName), name = node.localName;
  if (name === "Point") require(names.length === 1 && names[0] === "pos");
  else if (name === "pos" || name === "posList") require(names.length === 0);
  else if (name === "LineString" || name === "LinearRing") {
    require(names.length === 1 && names[0] === "posList"
      || names.length >= (name === "LinearRing" ? 4 : 2) && names.every(value => value === "pos"));
  } else if (name === "Polygon") {
    require(names.filter(value => value === "exterior").length === 1
      && names.every(value => value === "exterior" || value === "interior"));
  } else {
    const members = {MultiPoint:["pointMember", "pointMembers"],
      MultiCurve:["curveMember", "curveMembers"], MultiLineString:["lineStringMember", "lineStringMembers"],
      MultiSurface:["surfaceMember", "surfaceMembers"], MultiPolygon:["polygonMember", "polygonMembers"]}[name];
    if (members) require(names.length > 0 && names.every(value => members.includes(value)));
    else {
      const child = {exterior:"LinearRing",interior:"LinearRing",pointMember:"Point",pointMembers:"Point",
        curveMember:"LineString",curveMembers:"LineString",lineStringMember:"LineString",lineStringMembers:"LineString",
        surfaceMember:"Polygon",surfaceMembers:"Polygon",polygonMember:"Polygon",polygonMembers:"Polygon"}[name];
      require(child && names.length > 0 && (name.endsWith("Members") || names.length === 1)
        && names.every(value => value === child));
    }
  }
}

function source2D(value) {
  require(Array.isArray(value));
  if (typeof value[0] !== "number") return value.map(source2D);
  require(value.length === 2 || value.length === 3 && value[2] === 0);
  return value.slice(0, 2);
}

function propertySrs(property, feature, root) {
  return property.getAttribute("srsName") ?? feature.getAttribute("srsName") ?? root.getAttribute("srsName");
}
function count(value) {
  if (value === "unknown") return value;
  require(/^\d+$/.test(value) && Number.isSafeInteger(Number(value)));
  return Number(value);
}
