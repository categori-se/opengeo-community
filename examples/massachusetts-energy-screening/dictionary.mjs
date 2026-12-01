import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';

export function indicatorDictionary(configuration) {
  const indicators = configuration.indicatorGroups.flatMap(group => group.maps.map(map => ({
    group: group.title, title: map.title, field: map.style.field, unit: map.style.unit,
    meaning: map.summary, sourceField: map.style.sourceField, sourceMeaning: map.style.sourceFieldAlias,
    direction: 'Higher statewide percentile = higher relative indicator value; not a probability or parcel measurement.'
  })));
  if (indicators.length !== 30 || new Set(indicators.map(row => row.field)).size !== 30) throw Error('Review the changed indicator configuration');
  return indicators;
}

export function dictionaryMarkdown(configuration) {
  const lines = ['# MassEnviroScreen indicator dictionary', '',
    'This dictionary is generated from the existing MassEnviroScreen configuration. It preserves all 30 indicator fields and their source-field aliases. All mapped indicator fields below are **statewide block-group percentiles (0–100)**. The raw/source fields have different units; consult the technical documentation for source years, denominators and aggregation methods.', '',
    'The retained archive contains 5,109 block groups. The May 8, 2026 documentation describes 5,116; this exercise keeps the archived universe and its published percentiles. It neither fills missing geographies nor recomputes statewide ranks from the regional selection.', '',
    '| Group | Indicator | Percentile field | Raw/source field | Meaning of raw/source field |',
    '| --- | --- | --- | --- | --- |'];
  const cell = value => String(value).replaceAll('|', '\\|');
  for (const row of indicatorDictionary(configuration)) lines.push(`| ${[row.group, row.title, '`' + row.field + '`', '`' + row.sourceField + '`', row.sourceMeaning].map(cell).join(' | ')} |`);
  lines.push('', '## Four exercise indicators', '',
    '| Field | Use in this exercise | What it cannot establish |', '| --- | --- | --- |',
    '| `EXPpctilePM25` | Relative position of the block-group PM2.5 concentration indicator. The separate `PM25` field is a concentration in µg/m³. | A percentile of 80 is not 80 µg/m³, an 80% exceedance probability, a site observation or emissions attributable to a plant. |',
    '| `CLIMpctilFLD` | Relative position of the population flood-risk-area indicator; the separate `PopFloodPct` field is a population percentage. | It is not asset inundation depth, annual flood probability, equipment vulnerability or a FEMA zone. |',
    '| `CLIMpctilHEAT` | Relative position of the source unhealthy-heat-events measure, `HeatEvents`. | It is not temperature, equipment heat tolerance or cooling capacity. |',
    '| `SEpctileHHB` | Relative position of low-income housing burden; the raw `hhburden` field has its own population/household denominator. | It is not the share of all nearby residents affected, a complete vulnerability index or the customer base of a generator. |', '',
    'A valid zero remains zero. Null, text and out-of-range values remain missing. Point-on-boundary matches retain every GEOID; a multiple match has no chosen scalar percentile.', '',
    '## Existing combined analysis', '',
    'The existing combined map and its registered identity remain separate. This exercise does not invent a weighted risk or resilience score.', '',
    '| Field | Configuration unit | Interpretation |', '| --- | --- | --- |');
  for (const layer of configuration.combinedAnalysis.layers) lines.push(`| \`${layer.style.field}\` | ${layer.style.unit} | ${layer.style.fieldAlias} |`);
  lines.push('', '`PollutionBurden` and `PopCharacteristics` are weighted component scores, not individual percentile indicators. `MassEnviroScore` is the published composite/percentile score; do not treat any of these as failure probabilities or engineering resilience measures.', '',
    '## Other output fields', '',
    '| Field | Unit and meaning |', '| --- | --- |',
    '| `plant_code` / `generator_ids` | EIA source identifiers; preserve plant identity separately from the number of generators. |',
    '| `nameplate_mw` | Sum of nameplate MW for operable units at a plant; missing if any constituent capacity is missing. Inventory scale only. |',
    '| `conservation_distance_m` | Planar point-to-filled-polygon distance in EPSG:26986, minimum among the five retained historical ACECs. Zero inside. |',
    '| `nfhl_sfha_match` | `true`: retained polygon has `SFHA_TF=T`; `false`: only other retained polygon matches; `null`: no retained polygon match, coverage/exposure unestablished. None means demonstrated equipment failure. |',
    '| `criticality_status` | “not established” for every real plant. Learner assumptions stay in a separate scenario. |',
    '| Buffer minimum/median/maximum | Descriptive source percentile ranks across distinct intersecting block groups; never a population estimate, exposure dose or average community vulnerability. |', '',
    '[Configuration](https://github.com/categori-se/opengeo-community/blob/main/app/src/data/massgis-enviroscreen.json) · [Technical documentation](https://www.mass.gov/doc/massenviroscreen-technical-documentation-may-8-2026/download)', '');
  return lines.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const configuration = JSON.parse(await readFile(resolve(fileURLToPath(new URL('.', import.meta.url)), '../../app/src/data/massgis-enviroscreen.json')));
  process.stdout.write(dictionaryMarkdown(configuration));
}
