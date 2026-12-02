/** Interpretation profiles only: no discovery, acquisition, credentials or remote execution. */
export const SCIENTIFIC_OBSERVATION_LIMITS = Object.freeze({samples: 97, intervals: 96, windowHours: 24, metadataBytes: 16 * 1024});
const freeze = value => {
  if (value && typeof value === "object") {Object.values(value).forEach(freeze);Object.freeze(value);}
  return value;
};
const unknownRights = () => ({license: null, accessRights: null, rights: null, notice: null});
const base = {schemaVersion: 1, mappingVersion: "1.0.0", custody: "referenced", sourceVersion: null, footprint: null, validCoverage: null};
const pardig = {
  ...base, title: "PARDIG precipitation estimates", interpretation: "observational-estimate", format: "Zarr", zarrVersion: 3,
  variable: "precipitation", unit: "m/h", sourceUnit: "m h**-1", stepType: "instantaneous", nominalCadenceMinutes: 15,
  nominalGridDegrees: 0.1, declaredLicense: "CC-BY-4.0", evidenceUrls: ["https://developers.google.com/weathernext/guides/pardig"],
  limitations: ["Instantaneous precipitation rates require an explicit integration method to estimate accumulated depth.",
    "LR and NRT are distinct products and must not be silently spliced.", "Global grid bounds do not establish valid coverage of a selected distribution."]
};

export const SCIENTIFIC_OBSERVATION_SOURCES = freeze({
  "alphaearth-satellite-embedding-v1": {
    ...base, id: "alphaearth-satellite-embedding-v1", title: "AlphaEarth Satellite Embedding V1",
    interpretation: "learned-spatial-embedding", format: "provider-described-raster", dimensions: 64,
    nominalResolutionMeters: 10, temporalSemantics: "annual", declaredLicense: "CC-BY-4.0", distributionRights: unknownRights(),
    evidenceUrls: ["https://developers.google.com/earth-engine/datasets/catalog/GOOGLE_SATELLITE_EMBEDDING_V1_ANNUAL"],
    limitations: ["Embedding dimensions are learned features, not physical measurements or risk scores.", "Derived classifications and comparisons require a separately reviewed method and reference evidence."]
  },
  "weathernext-forecast-reference": {
    ...base, id: "weathernext-forecast-reference", title: "WeatherNext forecast distribution",
    interpretation: "forecast", format: "provider-specific", declaredLicense: null, distributionRights: unknownRights(),
    availability: "provider-access-and-terms-required", evidenceUrls: ["https://developers.google.com/weathernext/guides/models", "https://developers.google.com/weathernext/guides/disclaimers"],
    limitations: ["Forecast valid time and initialization time are distinct; observation and forecast products cannot be substituted.", "Historical, recent and future valid times can have different terms. Record the selected distribution's rights.", "A forecast is not a long-term climate scenario or a hydrological flood-depth result."]
  },
  "gca-referenced-geotiff": {
    ...base, id: "gca-referenced-geotiff", title: "Global Canopy Atlas", interpretation: "airborne-lidar-derived-structure",
    format: "GeoTIFF", products: ["canopy-height-model", "digital-terrain-model", "digital-surface-model"],
    coverageKind: "sampled-acquisitions", declaredLicense: null, distributionRights: unknownRights(),
    evidenceUrls: ["https://www.nature.com/articles/s41559-026-03218-8", "https://globalcanopyatlas.org"],
    limitations: ["An atlas of sampled acquisitions does not establish continuous global coverage.",
      "Rights and access must be recorded for each distribution; article or code licenses do not grant data rights."]
  },
  "pardig-lr-zarr3": {...pardig, id: "pardig-lr-zarr3", variant: "LR", distributionRights: unknownRights(),
    observationPeriod: {start: "1999-01-01T00:00:00Z", end: "2023-12-31T23:45:00Z"}},
  "pardig-nrt-zarr3": {...pardig, id: "pardig-nrt-zarr3", variant: "NRT", distributionRights: unknownRights(),
    observationPeriod: {start: "2016-01-01T07:45:00Z", end: null}},
  "satweave-observational-mosaic": {
    ...base, id: "satweave-observational-mosaic", title: "SatWeave satellite mosaics", interpretation: "observational-mosaic",
    format: "Zarr", zarrVersion: 3, spectralBands: 17, nominalGridDegrees: 0.1,
    historicalCadenceMinutes: 30, operationalCadenceMinutes: 60, declaredLicense: "CC-BY-4.0", distributionRights: unknownRights(),
    evidenceUrls: ["https://developers.google.com/weathernext/guides/satweave"],
    limitations: ["Satellite mosaics are observations, independent of the forecasts that consume them.",
      "Sensor, band, latitude and daylight gaps remain missing; global grid bounds do not establish valid coverage."]
  }
});

const check = (condition, message) => {if (!condition) throw Object.assign(new Error(message), {code: "scientific_observation_invalid"});};
const copy = value => JSON.parse(JSON.stringify(value));

function boundedMetadata(value) {
  let nodes = 0;
  const visit = (item, depth) => {
    check(++nodes <= 2048 && depth <= 12, "Scientific source metadata is too deeply nested or complex.");
    if (item === null || typeof item === "boolean") return item;
    if (typeof item === "number") {check(Number.isFinite(item), "Source metadata numbers must be finite.");return item;}
    if (typeof item === "string") {
      check(item.length <= 4096 && !/^(?:data|javascript|blob):/i.test(item), "Source metadata cannot contain inline data or executable locators.");
      return item;
    }
    check(item && typeof item === "object" && (Array.isArray(item) || Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null), "Source metadata must contain JSON values only.");
    if (Array.isArray(item)) return item.map(child => visit(child, depth + 1));
    const output = {};
    for (const [key, child] of Object.entries(item)) {
      check(!/^(?:__proto__|constructor|prototype|password|secret|authorization|cookie|credentials|access[-_]?token|api[-_]?key)$/i.test(key), "Source metadata cannot contain credentials or unsafe keys.");
      output[key] = visit(child, depth + 1);
    }
    return output;
  };
  const result = visit(value, 0);
  check(new TextEncoder().encode(JSON.stringify(result)).length <= SCIENTIFIC_OBSERVATION_LIMITS.metadataBytes, "Scientific source metadata exceeds 16 KiB.");
  return result;
}

function inheritedMetadata(value = {}) {
  const metadata = boundedMetadata(value);
  check(metadata && !Array.isArray(metadata) && typeof metadata === "object" && Object.keys(metadata).every(key => ["footprint", "validCoverage", "distributionRights", "observationPeriod"].includes(key)), "Unsupported scientific source metadata field.");
  const rights = metadata.distributionRights ?? unknownRights();
  check(rights && !Array.isArray(rights) && typeof rights === "object" && Object.keys(rights).every(key => ["license", "accessRights", "rights", "notice"].includes(key)), "Unsupported distribution rights field.");
  return {...metadata, footprint: metadata.footprint ?? null, validCoverage: metadata.validCoverage ?? null, distributionRights: {...unknownRights(), ...rights}};
}

export function scientificObservationSource(id) {
  check(typeof id === "string" && Object.hasOwn(SCIENTIFIC_OBSERVATION_SOURCES, id), "Unknown scientific observation source.");
  return copy(SCIENTIFIC_OBSERVATION_SOURCES[id]);
}

/** Supplied metadata records an assertion, never proof of access, bytes, rights or coverage. */
export function qualifyScientificObservationSource(id, {distributionId = null, version = null, sha256 = null, metadata = {}} = {}) {
  const profile = scientificObservationSource(id);
  check(distributionId === null || typeof distributionId === "string" && /^[A-Za-z0-9_.:/-]{1,256}$/.test(distributionId) && !/^(?:data|javascript|blob):/i.test(distributionId), "Use a stable credential-free distribution identifier.");
  check(version === null || typeof version === "string" && version.trim().length > 0 && version.length <= 128, "A source version must be explicit text or null.");
  check(sha256 === null || typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256), "The selected distribution checksum must be SHA-256 or unknown.");
  return {...profile, ...inheritedMetadata(metadata), distribution: {id: distributionId, version, sha256},
    qualification: {status: "metadata-only", bytesVerified: false, accessVerified: false, coverageVerified: false}};
}

function instant(value) {
  check(typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value)), "Rainfall timestamps require explicit ISO dates and timezones.");
  return Date.parse(value);
}

/** Left-constant quadrature of imported rates; excluded durations never become zero rainfall. */
export function integrateRainfallRates({sourceId, variant, unit, method, timestamps, values, sampleVariants, maxGapMinutes, endTime, metadata = {}} = {}) {
  const profile = scientificObservationSource(sourceId);
  check(profile.interpretation === "observational-estimate" && profile.variable === "precipitation", "Select a PARDIG precipitation-rate source.");
  check(variant === profile.variant, "Rainfall variant does not match the selected source. LR and NRT cannot be spliced.");
  check(unit === "m/h" && method === "left-constant", "Declare m/h units and the left-constant integration method.");
  check(Array.isArray(timestamps) && Array.isArray(values) && timestamps.length > 0 && timestamps.length <= SCIENTIFIC_OBSERVATION_LIMITS.samples && values.length === timestamps.length, "Import matching timestamp/rate arrays with at most 97 samples.");
  check(Number.isFinite(maxGapMinutes) && maxGapMinutes > 0 && maxGapMinutes <= 24 * 60, "Declare a positive maximum interval gap of at most one day.");
  if (sampleVariants !== undefined) check(Array.isArray(sampleVariants) && sampleVariants.length === values.length && sampleVariants.every(value => value === variant), "Per-sample variants cannot mix LR and NRT.");
  for (const value of values) check(value === null || value === undefined || typeof value === "number", "Rainfall rates must be numbers or explicit missing values; strings are not coerced.");
  const times = timestamps.map(instant);
  check(times.every((time, index) => index === 0 || time > times[index - 1]), "Rainfall timestamps must increase strictly; duplicate or reordered samples are rejected.");
  let terminal = null;
  if (endTime !== undefined) {terminal = instant(endTime);check(terminal > times.at(-1), "An explicit final interval end must follow the final sample.");}
  const intervalCount = times.length - 1 + (terminal === null ? 0 : 1);
  check(intervalCount <= SCIENTIFIC_OBSERVATION_LIMITS.intervals, "At most 96 rainfall intervals can be integrated.");
  const windowEnd = terminal ?? times.at(-1);
  check(windowEnd - times[0] <= SCIENTIFIC_OBSERVATION_LIMITS.windowHours * 3600000, "A rainfall integration window cannot exceed one day.");
  const intervals = [];let accumulationMm = 0, includedDurationHours = 0, excludedDurationHours = 0;
  for (let index = 0; index < intervalCount; index++) {
    const start = times[index], end = times[index + 1] ?? terminal, durationHours = (end - start) / 3600000, rate = values[index];
    const reasons = [];
    if ((end - start) / 60000 > maxGapMinutes) reasons.push("gap-exceeds-limit");
    if (rate === null || rate === undefined || Number.isNaN(rate)) reasons.push("missing-rate");
    else if (!Number.isFinite(rate) || rate < 0) reasons.push("invalid-rate");
    const included = reasons.length === 0, depthMm = included ? rate * 1000 * durationHours : null;
    check(depthMm === null || Number.isFinite(depthMm), "Rainfall values exceed the supported numeric range.");
    if (included) {accumulationMm += depthMm;includedDurationHours += durationHours;} else excludedDurationHours += durationHours;
    intervals.push({start: new Date(start).toISOString(), end: new Date(end).toISOString(), durationHours,
      rateMetersPerHour: Number.isFinite(rate) ? rate : null, depthMm, status: included ? "included" : "excluded", reasons});
  }
  const includedIntervals = intervals.filter(interval => interval.status === "included").length;
  const totalDurationHours = includedDurationHours + excludedDurationHours;
  return {schemaVersion: 1, mappingVersion: profile.mappingVersion, sourceId, variant, interpretation: "derived-observed-intervals",
    method, inputUnit: unit, outputUnit: "mm", maxGapMinutes, accumulationMm: includedIntervals > 0 ? accumulationMm : null,
    intervalCoverage: {samples: values.length, intervals: intervalCount, includedIntervals, excludedIntervals: intervalCount - includedIntervals,
      totalDurationHours, includedDurationHours, excludedDurationHours, fraction: totalDurationHours > 0 ? includedDurationHours / totalDurationHours : null,
      terminalSampleUnbounded: terminal === null},
    ...inheritedMetadata(metadata), intervals,
    limitations: ["Instantaneous rates are held constant only over included elapsed intervals; this is a declared numerical estimate of precipitation depth.",
      "Missing or overlong intervals remain excluded; accumulated depth covers included intervals only.",
      "Temporal interval coverage does not establish spatial coverage, flood extent, water depth or hazard."]};
}
