---
title: Energy infrastructure, receptors and continuity in western Massachusetts
toc: true
---

<link rel="stylesheet" href="./vendor/inputs.css">
<style>
#observablehq-main {min-width: 0; font-family: system-ui, sans-serif; line-height: 1.6;}
#observablehq-main h1, #observablehq-main h2 {font-family: system-ui, sans-serif; line-height: 1.2;}
#observablehq-main figure {max-width: 100%;}
#observablehq-main .inputs {max-width: 100%;}
</style>

# Energy infrastructure, receptors and continuity in western Massachusetts

Which spatial findings justify a closer environmental review, a site visit or a
conversation about service continuity? This companion to the
[Massachusetts energy infrastructure article](https://opengeo.tools/datasets/massgis.html#energy-infrastructure-and-critical-services)
works through those decisions using public plant locations, block-group screening
indicators and retained conservation boundaries. It recalculates the joins from
source geometry and keeps the resulting evidence with the method.

```js
import * as Plot from "./vendor/plot.js";
import * as Inputs from "./vendor/inputs.js";
import {decisionsFor, continuityEnergy} from "./decisions.js";
import {contextMap, percentileProfile, statewideDistribution, conservationChart, fields, labelFor} from "./plots.js";
const maps = await FileAttachment("./data/map-data.json").json();
const summary = await FileAttachment("./data/summary.json").json();
const methods = await FileAttachment("./data/methods.json").json();
const bufferRows = await FileAttachment("./data/buffer-context.json").json();
const rows = maps.assets.features.map(f => f.properties);
const counts = summary.counts;
```

The rectangular study window contains **${counts.study_plants} plant points** and
**${counts.study_generators} operable generator records** from EIA-860 (2025).
Its bounds are −73.55° to −72.50° longitude and 42.00° to 42.80° latitude;
it is a study selection, not a county boundary or electricity service territory.
The analysis uses all **${counts.statewide_blockgroups} archived block groups**
for joining and the original statewide percentiles. The map shows a regional
subset for context.

## 1. Read the units before reading the map

```js
const field = view(Inputs.select(fields, {label: "Block-group context", value: "CLIMpctilFLD"}));
const selectedPlant = view(Inputs.select(new Map([...rows].sort((a, b) => a.plant_name.localeCompare(b.plant_name)).map(r => [`${r.plant_name} — EIA ${r.plant_code}`, r.plant_code])), {label: "Plant to investigate", value: "1605"}));
const radiusM = view(Inputs.select([500, 1000, 2000], {label: "Reporting radius (metres)", value: 1000}));
const threshold = view(Inputs.range([50, 95], {label: "Statewide percentile threshold", value: 80, step: 5}));
```

```js
const selected = rows.find(r => r.plant_code === selectedPlant);
```

```js
display(contextMap(Plot, maps, {field, selectedPlant, width: 840}));
```

Colors show **${labelFor(field)}**, with fixed statewide breaks at 20, 40, 60 and
80. Purple outlines are historical ACECs. Dark plant points are sized by
nameplate MW; a red ring identifies the selected point. A large symbol indicates
inventory scale. The criticality of every real plant remains **not established**.
Gray is missing data. Maps use Massachusetts Mainland State Plane coordinates
(EPSG:26986), with grid northing up and no remote basemap.

Use the [indicator dictionary](./indicator-dictionary.md) to compare the fields.
`EXPpctilePM25`, `CLIMpctilFLD`, `CLIMpctilHEAT` and `SEpctileHHB` are statewide
percentiles. The separate `PM25` field is a concentration indicator in µg/m³;
it is not a station measurement collected at the plant. For example, an 87th
percentile can accompany a concentration of approximately 6.89 µg/m³ in this
archive. Neither number establishes emissions attributable to a mapped plant.

```js
display(percentileProfile(Plot, selected, threshold, 840));
display(statewideDistribution(Plot, summary, field, selected, 840));
```

**Try it.** Compare Hadley Falls (EIA 1605), Pittsfield Generating LP (50002) and
Berkshire 1 (58624). Record what each indicator measures, its geographic unit and
the evidence you would request next. Change the threshold from 80 to 90. Which
review tasks change? The observations and percentile values do not change.
Histogram bins count archived block groups; ties, zero values and missingness
can produce unequal bins. Red marks identify the selected block group's rank,
not a locally recalculated rank.

## 2. Separate a receptor relationship from a demonstrated impact

```js
display(conservationChart(Plot, rows, radiusM, 840));
```

At the default 1,000 m reporting band,
**${counts.historical_acec_within_1000m} of ${counts.study_plants} plant points**
are within the selected distance of one of the five historical designations.
The retained archive has sixteen municipal polygon records and eleven town
attributes. Distance is the minimum to any municipal part of each `ACECID`;
repeated designation area fields are never summed. A point inside a polygon has
distance zero. Holes and multipart geometry remain in the calculation.

**Try it.** Switch the radius to 2,000 m and select Berkshire 1. A near or inside
result identifies a receptor review: obtain the current designation text,
actual facility footprint, access roads and interconnections, then examine
possible pathways of effect. The retained boundaries have an unknown export
date and a latest designation date of March 30, 2009. They do not determine
current regulatory status, ecological condition or whether an impact occurred.
The nearest result is only among these five retained ACECs, not all protected
land or habitat in Massachusetts.

## 3. Compare flood screening with mapped exposure

```js
display(contextMap(Plot, maps, {field, selectedPlant, radiusM, detail: true, width: 840}));
```

This detail map adds retained FEMA polygons in blue and a dashed reporting
circle. The circle is a display approximation; selection uses the exact planar
point-to-polygon distance. FEMA polygons were acquired through a point
intersection query and retained unsimplified. They are a bounded exposure
sample, not a complete flood map for the surrounding area. Blue includes both
Special Flood Hazard Areas and other matched zones; read `FLD_ZONE` and
`SFHA_TF` in the result table.

The local geometry check finds **${counts.nfhl_sfha_point_matches} plant points**
in retained Special Flood Hazard Area polygons and
**${counts.nfhl_other_polygon_matches}** matching only other retained zones.
The remaining **${counts.nfhl_no_polygon_match}** have no polygon match.
That last category leaves coverage and site exposure unestablished. Consult
mapping status and current effective FEMA records; an absent polygon is not
evidence of safety.

**Try it.** Hadley Falls has a containing block-group flood percentile of zero,
while its representative point intersects a retained FEMA Special Flood Hazard
Area polygon. These are different measures: a population-based block-group
indicator and a point/hazard-zone intersection. Do not replace either result
with the other. Obtain equipment and access elevations, scenario depths,
protection details and operating requirements before estimating damage or
failure. The FEMA source is the July 2025 edition, not a future-climate model.

```js
display(Inputs.table([selected], {columns: ["plant_name", "plant_code", "geoid", "block_group_match_status", "PM25", "EXPpctilePM25", "CLIMpctilFLD", "CLIMpctilHEAT", "SEpctileHHB", "conservation_distance_m", "nfhl_zones", "nfhl_sfha_match", "criticality_status"],
  format: {nfhl_sfha_match: value => value === true ? "SFHA polygon match" : value === false ? "Other retained zone" : "No match; unestablished"}}));
```

## 4. Change the spatial question and retain the denominator

```js
const selectedBuffers = bufferRows.filter(r => String(r.plant_code) === selectedPlant && r.radius_m === radiusM);
display(Inputs.table(selectedBuffers, {columns: ["field", "radius_m", "total", "valid", "missing", "minimum", "median", "maximum"]}));
```

These are distinct block groups whose polygons intersect the selected reporting
circle. Minimum, median and maximum summarize their original statewide ranks.
`total`, `valid` and `missing` preserve the reporting-unit denominator. No
population or household count is apportioned to a circle. Overlapping circles
can select the same block group for several plants; adding these rows would
double-count geography. The containing-block-group indicators used above remain
separate from this surrounding-context calculation.

**Try it.** Change the radius from 500 m to 2,000 m. Explain why selecting more
block groups does not establish how many people experience an impact or depend
on a plant. Compare housing burden with heat and flood indicators to identify
questions about coping capacity, affordability, accessible warnings and
continuity needs. Confirm the affected communities through service information
and engagement rather than treating nearby residents as a plant's customers.

## 5. Bring criticality into a separate continuity scenario

```js
const dependencyScenario = view(Inputs.select(new Map([
  ["No verified service dependency", false],
  ["Hypothetical: an essential service depends on this asset", true]
]), {label: "Learning scenario", value: false}));
```

```js
const actions = decisionsFor(selected, {radiusM, threshold, assumedEssentialService: dependencyScenario});
display(Inputs.table(actions, {columns: ["decision", "basis", "followUp"]}));
```

The scenario changes the **follow-up decision**, without changing source data.
A small asset with a verified sole supply relationship could warrant an urgent
continuity review. A much larger asset could have effective network alternatives.
Nameplate capacity and nearest-facility distance cannot establish either case.
The hypothetical service dependency above is a learner assumption and is never
saved as a fact about the selected plant.

```js
const loadKW = view(Inputs.range([10, 1000], {label: "Hypothetical constant essential load (kW)", value: 100, step: 10}));
const durationHours = view(Inputs.select([24, 48, 72, 168], {label: "Continuity target (hours)", value: 72}));
```

```js
const energy = continuityEnergy({loadKW, durationHours, efficiency: 0.9, usableFraction: 0.8});
```

A hypothetical **${loadKW} kW** load over **${durationHours} hours** needs
**${energy.deliveredMWh.toFixed(2)} MWh delivered**. Assuming 90% efficiency and
80% usable capacity gives **${energy.nominalStorageMWh.toFixed(2)} MWh nominal
storage** before additional reserves. These are declared assumptions, not a
design or a finding for a mapped facility. Power rating, load variation,
starting current, charging, fuel, transfer equipment, islanding, equipment
condition and tested operating arrangements still require investigation.

| Decision | Evidence needed beyond this exercise |
| --- | --- |
| Estimate physical flood or heat vulnerability | Campus and equipment footprints, surveyed elevations, current and future hazard intensity/frequency, equipment thresholds, protective measures and fragility/damage relationships. |
| Estimate service disruption | Verified network topology, serving feeders, dependencies, critical loads and customers, redundancy, available/firm capacity, failure and restoration models, outage records and demand scenarios. |
| Compare resilience investments | Tested backup and islanding capability, storage energy/power, fuel and resupply, repair access, maintenance, recovery time, performance targets, alternatives and costs. |
| Estimate social or ecological consequences | Who actually uses and depends on services/resources, sensitive receptors and pathways, baseline conditions, engagement and field evidence, exposure duration, coping resources and distribution of consequences. |

## Keep the exercise and its evidence

```js
const downloads = [
  ["Joined plant results (GeoJSON)", FileAttachment("./data/assets.geojson")],
  ["All plant/block-group matches (CSV)", FileAttachment("./data/plant-blockgroups.csv")],
  ["Conservation distances by designation (CSV)", FileAttachment("./data/conservation-distances.csv")],
  ["Buffer context and denominators (CSV)", FileAttachment("./data/buffer-context.csv")],
  ["Radius/threshold sensitivity (CSV)", FileAttachment("./data/sensitivity.csv")],
  ["Default follow-up queue (CSV)", FileAttachment("./data/decision-queue.csv")],
  ["Methods and limits (JSON)", FileAttachment("./data/methods.json")],
  ["Locked sources (JSON)", FileAttachment("./sources.lock.json")]
];
const downloadUrls = await Promise.all(downloads.map(([, file]) => file.url()));
const links = document.createElement("ul");
for (const [index, [label, file]] of downloads.entries()) {
  const li = document.createElement("li"), a = document.createElement("a");
  a.href = downloadUrls[index]; a.download = file.name.split("/").at(-1); a.textContent = label;
  li.append(a); links.append(li);
}
display(links);
```

Downloads contain the default analysis (1,000 m and 80th percentile), not changes
to interactive controls. Keep your settings and assumptions in a separate note.
Follow the [reproduction guide](./README.md), [spatial methods](./methods.md),
[rights record](./rights.md) and [Studio reuse instructions](./studio.md).

Source credit: **MassGIS (Bureau of Geographic Information), Commonwealth of
Massachusetts EOTSS; U.S. Energy Information Administration, Form EIA-860 (2025);
Federal Emergency Management Agency**. Rights in source data are separate from
the software's Apache-2.0 license. Screening results organize investigation;
demonstrated impacts and disruption consequences require additional evidence.
