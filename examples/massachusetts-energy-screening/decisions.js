export const indicatorFields = ['EXPpctilePM25', 'CLIMpctilFLD', 'CLIMpctilHEAT', 'SEpctileHHB'];

// Nulls stay null. Do not coerce null, blank text or sentinel values to zero.
export function validPercentile(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

export function summarizePercentiles(rows, field) {
  const values = rows.map(row => validPercentile(row[field])).filter(value => value !== null).sort((a, b) => a - b);
  const quantile = p => {
    if (!values.length) return null;
    const i = (values.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
    return values[lo] + (values[hi] - values[lo]) * (i - lo);
  };
  return {total: rows.length, valid: values.length, missing: rows.length - values.length,
    minimum: values[0] ?? null, median: quantile(0.5), maximum: values.at(-1) ?? null};
}

export function decisionsFor(row, {radiusM = 1000, threshold = 80, assumedEssentialService = false} = {}) {
  if (!Number.isFinite(radiusM) || radiusM < 0 || !Number.isFinite(threshold) || threshold < 0 || threshold > 100) throw TypeError('Invalid screening parameters');
  const high = field => validPercentile(row[field]) !== null && row[field] >= threshold;
  const conservation = typeof row.conservation_distance_m === 'number' && row.conservation_distance_m <= radiusM;
  const flood = row.nfhl_sfha_match === true;
  const climate = high('CLIMpctilFLD') || high('CLIMpctilHEAT');
  const actions = [];
  if (conservation) actions.push({decision: 'Receptor review', basis: 'Near a retained historical ACEC polygon', followUp: 'Check current designation text, project footprint, pathways of effect and field receptors.'});
  if (flood) actions.push({decision: 'Flood verification', basis: 'Representative point intersects retained FEMA SFHA polygon', followUp: 'Obtain campus/equipment elevations, flood depths, access and protection details.'});
  if (climate) actions.push({decision: 'Climate investigation', basis: 'Containing block group meets the selected statewide percentile threshold', followUp: 'Check site-specific hazards; a block-group percentile is not asset exposure.'});
  if (high('SEpctileHHB')) actions.push({decision: 'Outreach and continuity planning', basis: 'Housing-burden statewide percentile meets the selected threshold', followUp: 'Engage affected groups about affordability, coping capacity and continuity needs; verify who is actually served.'});
  if (high('EXPpctilePM25')) actions.push({decision: 'Air-quality baseline', basis: 'PM2.5 statewide percentile meets the selected threshold', followUp: 'Review source years, monitoring and emissions/dispersion evidence; do not attribute ambient concentration to this plant.'});
  if (assumedEssentialService) actions.push({decision: 'Continuity scenario (hypothetical)', basis: 'Learner assumes an essential service depends on this asset', followUp: 'Verify feeders, critical loads, alternatives, backup and restoration before estimating disruption consequences.'});
  if (!actions.length) actions.push({decision: 'Evidence review', basis: 'No selected screening trigger', followUp: 'Check coverage, missing values and unmodeled receptors; this is not a low-risk or safe finding.'});
  return actions;
}

/** Constant-load arithmetic, deliberately independent of any real plant record. */
export function continuityEnergy({loadKW, durationHours, efficiency = 1, usableFraction = 1}) {
  if (![loadKW, durationHours].every(v => Number.isFinite(v) && v >= 0)
    || ![efficiency, usableFraction].every(v => Number.isFinite(v) && v > 0 && v <= 1)) throw TypeError('Invalid continuity scenario');
  return {deliveredMWh: loadKW * durationHours / 1000,
    nominalStorageMWh: loadKW * durationHours / (1000 * efficiency * usableFraction)};
}
