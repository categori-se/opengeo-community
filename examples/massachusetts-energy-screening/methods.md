# Spatial methods and interpretation

Run `analyze.mjs` against the checked inputs to reproduce geometry operations.
The article's earlier result tables are not inputs to these joins.

## Input selection and scale

1. Read the 2025 EIA-860 Plant sheet and the Generator workbook's **Operable**
   sheet. Join by `Plant Code`; require unique `(Plant Code, Generator ID)` pairs.
   Retain Massachusetts records, preserve generator status and sum nameplate MW
   only when every constituent capacity is present. Operable is an inventory
   category and includes standby and out-of-service units.
2. Select plant representative points inside the inclusive longitude/latitude
   rectangle `[-73.55, 42.00, -72.50, 42.80]`. This yields 144 plant points and
   240 generator records. It does not define a service area.
3. Use the unchanged 16-record Berkshire ACEC archive. It represents five
   designations and eleven `TOWN` attributes, not all conservation receptors.
4. Read the pinned MassEnviroScreen gzip, verify compressed and uncompressed
   SHA-256, and require 5,109 unique twelve-character Massachusetts GEOIDs.
   The wider May 2026 documentation's count of 5,116 describes a different
   universe; do not invent the seven records or recalculate ranks.
5. Obtain the July 2025 MassGIS/FEMA polygons intersecting the selected plant
   points with one multipoint query. Read the complete ID set, retrieve every
   ID in bounded pages with unsimplified geometry, and recheck the ID set.
   Canonicalize the response and verify its locked SHA-256. Six retained
   polygons describe eight matching plant points. This is an exposure-query
   result, not complete flood-map coverage or a floodplain mask for other uses.

The preparer uses Python 3's standard library, including a sparse-cell OOXML
reader. It checks the EIA ZIP and both XLSX member hashes. It does not require
an API key, install GIS software, refresh a changed source or write to a Catalog.

## Coordinates and geometry

Original GeoJSON uses longitude/latitude (CRS84). Analysis transforms positions
to NAD83 / Massachusetts Mainland, EPSG:26986, in metres, using the exact Proj4
definition recorded in `methods.json`. Proj4js and OpenLayers versions come
from the existing application lockfile; no new dependencies are added.

There is no local grid correction in the WGS84/NAD83 transformation. The 0.01 m
boundary tolerance handles numerical comparisons only; it does not imply
centimetre source accuracy. Plant coordinate precision, generalization, source
mapping scales and the unknown ACEC export method limit interpretation. Near
boundaries, verify surveyed footprints and authoritative records. Ring closure,
finite coordinates, geometry type, source identifiers and counts are checked;
this is not a full topological validity certification or a repair of source data.

Maps use the same projected geometry through Observable Plot's `reflect-y`
projection, preserving northing-up orientation and avoiding a second spherical
polygon interpretation. `map-data.json` explicitly records its CRS; it is a
display JSON file, not RFC 7946 longitude/latitude GeoJSON. Exported `.geojson`
files retain longitude/latitude. Analysis never uses simplified display geometry.

## Joins and denominators

| Question | Operation | Retained result and boundary rule |
| --- | --- | --- |
| Which block group contains the plant point? | Boundary-inclusive point/polygon join in EPSG:26986. | Keep every matching GEOID. Zero matches are unmatched; more than one is ambiguous. Scalar indicators are null in both cases. Never choose the first polygon. |
| How near is a historical conservation designation? | Minimum planar distance from the point to a filled polygon, grouped by `ACECID` across municipal parts. | Distance is zero inside or on a boundary. Polygon holes stay holes. Retain a row for each plant/designation pair; nearest is only among five designations. |
| Which surrounding reporting units intersect a circle? | Point-to-filled-polygon distance ≤ radius + numerical tolerance. | Distinct GEOIDs for each plant/radius, with valid and missing counts plus minimum, median and maximum source ranks. No census population is allocated to circles. |
| Does a point intersect a retained flood zone? | Repeat the point/polygon test locally on unsimplified FEMA query results. | Retain all polygon IDs and zone codes. `true` means at least one `SFHA_TF=T`; `false` means only other polygons match; `null` means no retained match and unestablished coverage/exposure. |

`ST_DWithin` and `ST_Covers` can implement equivalent joins in PostGIS. After
loading each source with its correct CRS and deliberately creating projected
`geom_m` columns, the following illustrates the same relation. Table names are
local examples, not hosted OpenGeo resource identifiers:

```sql run=false
-- One-to-many join: retain all rows before assigning the match status.
SELECT p.plant_code, b.geoid
FROM study_plants p
LEFT JOIN blockgroups b ON ST_DWithin(p.geom_m, b.geom_m, 0.01);

-- Municipal pieces must be grouped by designation; do not sum area attributes.
SELECT p.plant_code, c.acecid,
       min(CASE WHEN ST_DWithin(p.geom_m, c.geom_m, 0.01) THEN 0
                ELSE ST_Distance(p.geom_m, c.geom_m) END) AS distance_m
FROM study_plants p CROSS JOIN historical_acecs c
GROUP BY p.plant_code, c.acecid;

-- Reporting-unit selection; it does not count residents within a circle.
SELECT DISTINCT p.plant_code, b.geoid
FROM study_plants p JOIN blockgroups b
  ON ST_DWithin(p.geom_m, b.geom_m, 1000.01);
```

The SQL is a method translation, not a claim that these data were uploaded or
that a hosted processing job ran. Line infrastructure would need line/polygon
intersection and length in a suitable projected CRS. Do not substitute nearest
endpoints or a line's centroid, and do not infer network connectivity from a
crossing. No transmission, pipeline or distribution-network join is supplied here.

## Indicators, missingness and sensitivity

Use the original statewide percentile fields unchanged. Never calculate a new
regional percentile or add ranks with metres, MW or physical measurements.
PM2.5 concentration, flooding, heat and housing burden remain four separate
questions. Nulls, text and values outside 0–100 are missing; a valid zero is zero.

The statewide histogram counts valid source ranks in ten bins, with 100 included
in the final bin. Ties can produce uneven counts. Medians interpolate the
ordered ranks only; they are descriptive statistics, not physical exposure.
`sensitivity.csv` compares radii 500/1,000/2,000 m and thresholds 60/80/90.
These settings organize follow-up; they are not statutory criteria or impact
zones. Buffer summaries and containing-block-group indicators stay separate.

The analysis produces 144 unambiguous block-group matches. At the default
threshold, 35 plant locations have containing-block-group flood percentiles
≥80 and 18 have housing-burden percentiles ≥80. Six point/SFHA matches answer
a different question and must not be substituted for the 35 rank triggers.
Hadley Falls demonstrates the distinction: a zero flood percentile and a
positive mapped point/SFHA intersection can coexist.

## From screening to a decision

`decisions.js` creates independent follow-up tasks. It never generates a risk,
impact or resilience score. Changing a threshold changes the task queue,
without changing evidence. Criticality remains unknown for real records.
The optional essential-service dependency and constant-load energy calculation
are explicitly hypothetical and are not written into the plant data.

Actual resilience estimates need hazard intensity and likelihood, verified asset
footprints and equipment, fragility, network dependencies, critical customers
and loads, redundancy, operational backup, restoration evidence and a defined
performance target. Actual consequences additionally need service-demand,
ecological/social receptors, pathways, duration, coping capacity and distribution
of effects. Neither proximity nor a percentile establishes causation or impact.
