# Massachusetts energy infrastructure companion exercise

Reproduce plant/block-group joins and conservation distances, compare a statewide
screening rank with a mapped flood-zone intersection, and turn the findings into
different verification tasks. The exercise complements the
[Massachusetts energy infrastructure article](https://opengeo.tools/datasets/massgis.html#energy-infrastructure-and-critical-services)
and the Berkshire example's editable-Project/Publication packaging approach.

It adds a new companion source directory. Existing articles, visualizations,
the MassEnviroScreen configuration, its 30 indicator maps and combined analysis,
and all registered Layer identities remain intact. No scripts write to Studio,
an account, a provider, or the published website.

## Reproduce from the repository

Use Node.js 24 and Python 3.10 or later. Install the repository's existing locked
application dependencies once; there are no new dependencies or API keys.
The acquisition step reads Python's standard library only.

From the `opengeo-community` repository root:

```bash
npm ci --prefix app
python3 examples/massachusetts-energy-screening/prepare_inputs.py --cache .opengeo/ma-inputs --fetch
node examples/massachusetts-energy-screening/analyze.mjs --cache .opengeo/ma-inputs --output .opengeo/ma-analysis
node --test examples/massachusetts-energy-screening/analysis.test.mjs
python3 -m unittest discover -s examples/massachusetts-energy-screening -p 'test_*.py'
node examples/massachusetts-energy-screening/package-study.mjs --analysis .opengeo/ma-analysis --output .opengeo/ma-companion
```

`--fetch` explicitly permits missing public downloads: approximately 23.6 MB for
EIA, 2.94 MB for the existing MassEnviroScreen gzip and the bounded FEMA polygon
capture. It never replaces an existing file or silently refreshes an edition.
For another run, omit `--fetch`; acquisition validation, analysis and packaging
use the checked local cache without provider requests. Framework's first build
can separately need its installed/cached software packages.

For an offline handover, carry the complete checked input cache, repository at
the recorded version and installed software. The existing Berkshire GeoJSON is
read in place. The MassEnviroScreen archive stays at the configuration's existing
archive location and is downloaded into the local cache, not committed again.
Generated output files and cache belong outside tracked source. The portable
Project and Publication deliberately embed only the context/results needed for
that handover; they create no duplicate hosted source registration.

The preparer verifies ZIP/member hashes, both gzip/uncompressed hashes and the
canonical FEMA capture hash in `sources.lock.json`. A mutable provider may
stop serving the checked edition. In that case reuse the matching retained file
or review a new edition separately; a hash failure must never become an
automatic update. Unknown export dates and missing source information stay
unknown. Source terms and dated custody are in [rights.md](./rights.md).

## Expected observations

| Calculation | Result for the locked inputs |
| --- | --- |
| Massachusetts EIA-860 inventory | 686 plant points, 1,009 operable generator records; no rejected coordinates. |
| Selected western Massachusetts window | 144 plant points, 240 generator records. |
| MassEnviroScreen analysis universe | 5,109 archived block groups; 575 included in regional map context. |
| Point/block-group join | 144 one-to-one results; zero ambiguous and zero unmatched. Method still preserves all boundary matches. |
| Historical conservation context | 16 municipal polygon records, five designations, eleven town attributes. |
| Point proximity at 500/1,000/2,000 m | 4 / 4 / 6 plant points near one of these five historical ACECs. |
| FEMA point query and local recheck | Six retained polygons; six point/SFHA matches, two points matching other zones, 136 with no retained polygon match. |
| Original statewide ranks ≥80 at containing block group | 35 flood-rank triggers and 18 housing-burden triggers, independent of point/FEMA results. |
| Hadley Falls, EIA 1605 | Flood statewide percentile **0**; representative point intersects a retained SFHA polygon. Criticality remains unknown. |

The conservation result is not a current designation determination. A polygon
match is not demonstrated impact or equipment failure. An unmatched FEMA result
does not establish no flood risk or complete mapping coverage. Housing burden is
one contextual dimension, not a complete vulnerability score. Nameplate MW is
inventory scale, not available supply, network importance or resilience.

## Inspect the outputs

`analyze.mjs` writes a checked result manifest plus:

- `assets.geojson`: plant points, source IDs/statuses/capacity and joined
  indicators, conservation distance, flood zone matches and unknown criticality.
- `plant-blockgroups.csv`: all matches and explicit unmatched rows; ambiguous
  joins never select a scalar indicator arbitrarily.
- `conservation-distances.csv`: one plant/designation row after minimizing over
  the original municipal polygon parts; no repeated area fields are summed.
- `buffer-context.csv`: intersecting block-group IDs and rank summaries with
  valid/missing denominators at 500, 1,000 and 2,000 m; no population allocation.
- `sensitivity.csv` and `decision-queue.csv`: declared radius/threshold settings
  and separate follow-up tasks. These are not combined risk/resilience scores.
- `methods.json`: source lock, software/CRS, joins, counts, missingness and limits.
  Context `.geojson` files preserve geographic coordinates; `map-data.json`
  records projected display geometry and its CRS explicitly.

Outputs are deterministic for the same inputs, source and Node version.
Existing files are reused only when their bytes match; changed files stop
preparation. Use a new destination for a changed method or source edition.

## Build the Observable Framework page

After packaging, the ready source tree is `.opengeo/ma-companion/source/`:

```bash
./app/node_modules/.bin/observable build --config .opengeo/ma-companion/source/observablehq.config.js
python3 -m http.server 8040 --bind 127.0.0.1 --directory .opengeo/ma-companion/site
```

Open `http://127.0.0.1:8040/`. The standalone config resolves paths relative to
itself. It is for a new example build: do not replace the main OpenGeo.Tools
config. To incorporate the companion into an existing Framework project, copy
the packaged source into a new directory, retain relative imports/attachments
and add its navigation entry deliberately.

The package bundles Plot and Inputs from the existing application lockfile,
including transitive code, versions, integrity evidence and upstream notices
under `vendor/`. It adds no dependencies to the repository; the figures use
those checked bundles. Framework itself is supplied by the
installation. The page supplies programmatically generated **Observable Plot** maps and
charts, four indicator choices, plant/radius/threshold controls, statewide
distributions, a conservation comparison, a flood detail and separate hypothetical
continuity controls. It reads local generated files; changing a control makes no
provider call and never changes input data. Download links contain the default
analysis, not subsequent interactive settings.

## Reuse and adapt

Read the [indicator dictionary](./indicator-dictionary.md),
[spatial methods](./methods.md), [rights](./rights.md) and
[Studio instructions](./studio.md). `package-study.mjs` creates:

- `massachusetts-energy.opengeo-project.zip`: an editable, blank-background
  local Project with four included GeoJSON Layers and source/method facts.
- `massachusetts-energy.publication-source.zip`: the normal Studio source
  archive, with page, presentation modules, contextual/result inputs and guides.
- `source/`: the same portable Framework tree, plus `package-manifest.json`
  alongside it recording output hashes and source provenance.

The package command inspects both archives through the application's existing
readers and compares all four restored Layer payloads and every Publication
file hash. These checks establish package round trips, not hosted saving,
sign-in, independent installation or production publication. Actual additional
verification performed for this change is recorded in the accompanying change
description; do not turn a local check into a broader deployment claim.

The human-readable dictionary is generated from the existing configuration.
After deliberately reviewing an updated configuration, regenerate it with
`node examples/massachusetts-energy-screening/dictionary.mjs` and save its
stdout as `indicator-dictionary.md`. It covers all 30 indicators and keeps the
combined component scores separate. Never patch the configuration merely to
make this exercise's expectations pass.

The full acquisition, analysis, spatial implementation and tests remain in the
[community repository](https://github.com/categori-se/opengeo-community/tree/main/examples/massachusetts-energy-screening).
The Publication source is the teaching page and its inputs; it is not a copy of
the repository's application dependencies. Adapt source locks, study bounds,
parent version references and expected observations together for another study.
