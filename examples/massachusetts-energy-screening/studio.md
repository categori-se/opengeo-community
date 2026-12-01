# Reuse the exercise in OpenGeo Studio

Keep the joined plant results, methods and source lock together. Source Layers,
derived results, editable Projects and Publications have different identities.
The exercise prepares local input files and packages; it never writes to an
account, changes an existing Layer or publishes an article.

## Open the portable Project

1. Run the package command in the README, then choose **On this device → Import
   Project backup** in Studio. Select `massachusetts-energy.opengeo-project.zip`,
   inspect the included Layers and **Save imported Project**.
2. Open the saved Project. The four Layers are regional block-group context,
   historical ACECs, retained matched FEMA polygons and derived plant results.
   A blank background avoids a provider or basemap dependency. The block-group
   Layer adds only an `exercise_flood_band` display category; its original ranks,
   GEOIDs and geometry remain available. The study's 575 display block groups
   are a regional subset, not another statewide dataset or newly ranked sample.
3. Inspect **Layer → Open attribute table**. Check Hadley Falls (EIA 1605):
   `CLIMpctilFLD=0`, `nfhl_sfha_match=true`, and criticality not established.
   Inspect `nfhl_zones` rather than treating all blue polygons as one hazard
   class. Read `methods.json` for the six-polygon FEMA acquisition scope.
4. Change a Layer style or opacity, save on this device, close and reopen it.
   Download an updated backup. Browser storage can be cleared or evicted; a
   local Project is not an account-backed copy or a publication.

The backup includes the required local GeoJSON once per distinct checksum.
These are deliberate portable assets, not new hosted Catalog registrations.
It includes no application installation, credentials or live basemap. The
original sources remain outside the example's tracked source tree.

## Reuse existing Layers in a connected workspace

1. Find the existing **Areas of Critical Environmental Concern** Layer and the
   MassEnviroScreen source used by the existing 30 indicator maps and combined
   analysis. Inspect their exact retained versions. Preserve the recorded
   source identities and source files; do not upload either dataset again.
   The Berkshire dataset reference is
   `4c476476-3c07-4984-9469-605e9d15e335`, source version 1, in the original
   installation. The MassEnviroScreen configuration source key is
   `massgis-massenviroscreen-feature-layer`; it is not a universal Catalog UUID.
2. In an authored Publication's **Files** editor, choose the existing **Catalog
   file** connection and select the already registered Layer, exact version
   and retained file. Inspection alone does not copy data. A Catalog reference
   without an eligible retained data object cannot supply a pinned attachment;
   stop and resolve custody rather than substituting a live URL or recreating
   the Layer. Hosted identifiers do not grant access in another installation.
3. Run this exercise locally using checked exports of the same eligible bytes,
   or use its exact retained public inputs. The compressed/uncompressed
   MassEnviroScreen and Berkshire SHA-256 checks must agree. A new source
   edition requires a new reviewed run and provenance, not an overwrite.
4. Import only the new **derived plant screening results** if a registered
   result Layer is useful. Record actual parent dataset/version IDs and the
   method/source-lock hashes. This result Layer has its own new identity and
   does not replace a source, an article or the 31 existing presentations.
   A new installation can use the portable Project without inventing hosted
   UUIDs. Registration and publication remain deliberate separate actions.

The browser Publication uses precomputed, projected display JSON plus result
tables. Its `data/map-data.json` is a derived display asset, not an original
source-layer attachment. Keep it separate from Catalog connections to original
data. Rebuilding a source edition means rerunning the method and replacing the
derived files in a new Publication revision; it is not a live-refresh behavior.

## Open the Publication source

In the Publication **Files** editor, expand the Files tray, choose **Import files
or a project folder → OpenGeo Studio source project ZIP**, and review
`massachusetts-energy.publication-source.zip`. **Use imported source** loads a
working draft. Review rights, **Save draft**, reopen, and use the installation's
normal saved Framework build/preview workflow. Publishing is a separate action.

The bundle uses the same source-archive implementation as the Berkshire example.
It contains `index.md`, the pure decision and Plot modules, generated context
and results, methods, source/rights documents and an indicator dictionary.
The source includes Plot and Inputs bundled from the application's locked
dependencies, with their version/integrity manifest and upstream notices in
`vendor/`. Importing the ZIP does not install Framework or Studio. Use the normal
saved native build for this source tree. A successful package round trip is
separate from independent installation or hosted acceptance.

For an existing Observable Framework project, copy the packaged `source/` tree
into a **new companion directory**, keeping relative imports and `data/` paths.
Its empty-project config is only a standalone example: merge the page entry into
your existing navigation deliberately. Do not replace the main config, existing
article, charts, map objects or registered Layers. Links and attachments are
relative to this page so the tree can also be built on its own.
