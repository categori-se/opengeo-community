import {validPercentile} from './decisions.js';

export const fields = new Map([
  ['PM2.5 concentration — statewide percentile', 'EXPpctilePM25'],
  ['Flooding — statewide percentile', 'CLIMpctilFLD'],
  ['Heat — statewide percentile', 'CLIMpctilHEAT'],
  ['Housing burden — statewide percentile', 'SEpctileHHB']
]);
export const labelFor = field => [...fields].find(([, value]) => value === field)?.[0] ?? field;
const colors = ['#ffffcc', '#c2e699', '#78c679', '#31a354', '#006837'];
const pointTitle = feature => {
  const p = feature.properties;
  return `${p.plant_name} (EIA ${p.plant_code})\n${p.nameplate_mw ?? 'Missing'} MW nameplate; criticality not established\nNearest retained historical ACEC: ${(p.conservation_distance_m / 1000).toFixed(2)} km`;
};

function rect(x0, y0, x1, y1) {
  return {type: 'Feature', properties: {}, geometry: {type: 'Polygon', coordinates: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]}};
}

function accessible(plot, label) {
  const svg = plot.matches?.('svg') ? plot : plot.querySelector('svg');
  svg?.setAttribute('role', 'img');
  svg?.setAttribute('aria-label', label);
  return plot;
}

export function contextMap(Plot, maps, {field, width = 800, selectedPlant, radiusM = null, detail = false}) {
  const selected = maps.assets.features.find(f => f.properties.plant_code === selectedPlant);
  const [x, y] = selected.geometry.coordinates;
  const half = Math.max(3000, (radiusM ?? 1000) * 1.25);
  const domain = detail ? rect(x - half, y - half, x + half, y + half) : maps.window;
  const buffer = radiusM === null ? null : {type: 'Feature', geometry: {type: 'Polygon', coordinates: [Array.from({length: 129}, (_, i) => {
    const angle = 2 * Math.PI * i / 128;
    return [x + radiusM * Math.cos(angle), y + radiusM * Math.sin(angle)];
  })]}};
  const result = Plot.plot({width, height: detail ? 480 : 600, margin: 12,
    projection: {type: 'reflect-y', domain},
    color: {type: 'threshold', domain: [20, 40, 60, 80], range: colors, legend: true,
      label: labelFor(field), unknown: '#d1d5db'}, r: {type: 'sqrt', range: [2.5, 12]},
    style: {background: '#f8faf9', fontSize: '12px'},
    marks: [
      Plot.geo(maps.blockgroups.features, {fill: '#d1d5db', stroke: '#ffffff', strokeWidth: 0.35}),
      Plot.geo(maps.blockgroups.features.filter(f => validPercentile(f.properties[field]) !== null), {
        fill: f => f.properties[field], stroke: '#ffffff', strokeWidth: 0.35,
        title: f => `${f.properties.COSUB}\nGEOID ${f.properties.GEOID}\n${labelFor(field)}: ${f.properties[field].toFixed(1)}`}),
      Plot.geo(maps.conservation.features, {fill: 'none', stroke: '#8b486c', strokeWidth: 1.6,
        title: f => `Historical ACEC: ${f.properties.NAME}\n${f.properties.TOWN}; ${f.properties.DES_DATE}`}),
      ...(detail ? [Plot.geo(maps.floodZones.features, {fill: '#2863bd', fillOpacity: 0.23, stroke: '#174b9a', strokeWidth: 1,
        title: f => `Retained FEMA polygon: ${f.properties.FLD_ZONE}; SFHA=${f.properties.SFHA_TF}\n${f.properties.LABEL}`})] : []),
      ...(detail && buffer ? [Plot.geo([buffer], {fill: 'none', stroke: '#b45309', strokeWidth: 1.7, strokeDasharray: '5,3'})] : []),
      Plot.dot(maps.assets.features, {x: f => f.geometry.coordinates[0], y: f => f.geometry.coordinates[1],
        r: f => f.properties.nameplate_mw ?? 0, fill: '#133a45', fillOpacity: 0.75, stroke: '#ffffff', strokeWidth: 0.7, title: pointTitle}),
      Plot.dot([selected], {x, y, r: 9, fill: 'none', stroke: '#b91c1c', strokeWidth: 2, title: pointTitle}),
      Plot.frame({stroke: '#94a3a0'})
    ]});
  return accessible(result, `${detail ? 'Selected plant detail' : 'Western Massachusetts context'}: ${labelFor(field)}. Historical ACECs outlined in purple; plant points sized by nameplate capacity, selected plant ringed red. Grid northing is up.`);
}

export function percentileProfile(Plot, row, threshold, width = 800) {
  const data = [...fields].map(([label, field]) => ({label: label.replace(' — statewide percentile', ''), value: validPercentile(row[field])}));
  return accessible(Plot.plot({width, height: 210, marginLeft: 170, x: {domain: [0, 100], label: 'Statewide block-group percentile (0–100)'}, y: {label: null},
    marks: [Plot.ruleX([threshold], {stroke: '#b45309', strokeDasharray: '4,3'}),
      Plot.dot(data.filter(d => d.value !== null), {x: 'value', y: 'label', r: 6, fill: '#155e63', title: d => `${d.label}: ${d.value.toFixed(1)} statewide percentile`}),
      Plot.text(data.filter(d => d.value !== null), {x: 'value', y: 'label', text: d => d.value.toFixed(1), dx: 12, textAnchor: 'start'})]}),
  `Four statewide percentile indicators for ${row.plant_name}. Dashed line: learner threshold ${threshold}.`);
}

export function statewideDistribution(Plot, summary, field, row, width = 800) {
  const bins = summary.distributions.filter(d => d.field === field);
  const rank = validPercentile(row[field]);
  return accessible(Plot.plot({width, height: 245, marginLeft: 65, x: {domain: [0, 100], label: labelFor(field)},
    y: {label: 'Block groups (count)', grid: true}, marks: [
      Plot.rectY(bins, {x1: 'from', x2: 'to', y: 'count', fill: '#9bbdb5', inset: 0.7,
        title: d => `${d.from}–${d.to}: ${d.count} block groups; valid n=${d.valid_count}, missing n=${d.missing_count}`}),
      ...(rank === null ? [] : [Plot.ruleX([rank], {stroke: '#b91c1c', strokeWidth: 2})]), Plot.ruleY([0])]}),
  `Statewide archived distribution of ${labelFor(field)} across 5,109 block groups; red rule is the selected plant's containing block-group rank. Ties and missingness can make bins unequal.`);
}

export function conservationChart(Plot, rows, radiusM, width = 800) {
  const data = [...rows].sort((a, b) => a.conservation_distance_m - b.conservation_distance_m || a.plant_code.localeCompare(b.plant_code)).slice(0, 12);
  return accessible(Plot.plot({width, height: 335, marginLeft: 270, x: {label: 'Distance to one of five retained historical ACECs (km)', grid: true},
    y: {domain: data.map(d => `${d.plant_name} (${d.plant_code})`), label: null},
    marks: [Plot.ruleX([radiusM / 1000], {stroke: '#b45309', strokeDasharray: '4,3'}),
      Plot.dot(data, {x: d => d.conservation_distance_m / 1000, y: d => `${d.plant_name} (${d.plant_code})`, r: 4.5, fill: '#8b486c',
        title: d => `${d.nearest_historical_acec_name}: ${d.conservation_distance_m.toFixed(0)} m; point relationship only`})]}),
  'Twelve plant points nearest the retained historical ACECs. The reporting radius is not a legal setback or impact threshold.');
}
