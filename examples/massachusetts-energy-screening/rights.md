# Sources, redistribution and custody

Use the original providers' terms with each input and derivative. The repository's
Apache-2.0 software license does not relicense public data, archives, maps or
third-party content. Public access alone is not a redistribution grant.

The links and downloadable inputs below were checked on December 1, 2026.
Retrieval dates are not observation dates. `sources.lock.json` identifies the
exact bytes used; a changed live response must be reviewed as another edition.

| Input | Available input and dated scope | Rights evidence and attribution | Reuse decision |
| --- | --- | --- | --- |
| EIA-860 | Official 2025 final ZIP, Plant workbook and Operable generator sheet. Both workbook hashes and the full ZIP hash are pinned. 686 Massachusetts plant points and 1,009 operable units; 144 points/240 units in the exercise window. | [EIA reuse policy](https://www.eia.gov/about/copyrights_reuse.php) permits use and distribution of EIA data products with acknowledgment and a publication date. It separately identifies protected third-party contributions. Credit: U.S. Energy Information Administration, Form EIA-860 (2025 final release). | Use these federal statistical tables and derived plant points. No third-party maps, photographs or electricity-network products are included under that policy. |
| MassEnviroScreen | Existing configuration and its exact gzip archive: data-edited date April 18, 2026; archive retrieval recorded August 29, 2026; 5,109 block groups. The linked technical documentation is dated May 8, 2026. | [MassGIS FAQ](https://www.mass.gov/info-details/massgis-frequently-asked-questions) states the provider's public-domain determination; [data guidance](https://www.mass.gov/info-details/learn-about-massgis-data) permits redistribution and derivatives. The configuration records blank item-specific rights fields; those blanks do not themselves grant rights. | Use the pinned provider data and regional derivatives with MassGIS credit. Preserve source field definitions, source years, geography and the distinction between percentiles, raw indicators and component scores. |
| Historical Berkshire ACECs | Reuse `../berkshires-acecs/data/acecs.geojson` unchanged, with its existing provenance. Sixteen municipal records, five designations, eleven town attributes; latest recorded designation March 30, 2009. Export and capture dates unknown. | Same MassGIS provider determination and guidance. The retained archive has no separate file-level license statement. Custodian `berkshire.guide` is recorded separately from MassGIS/NHESP authorship. | Reuse under the recorded provider terms; preserve source credit, archive custody and unknown dates. Do not assert CC0, a new archive license or current legal status. |
| FEMA National Flood Hazard Layer through MassGIS | [MassGIS source](https://www.mass.gov/info-details/massgis-data-fema-national-flood-hazard-layer), published through July 18, 2025. The exercise retains six unsimplified polygons selected by the study plant-point query, not statewide coverage. | [Official MassGIS ArcGIS item](https://www.arcgis.com/home/item.html?id=25febe60e4b34e2b8cdf30f3321fbb45) identifies the service as a public resource with MassGIS credit. Its FEMA limitations reserve official flood determinations and corrections to the NFIP/FEMA process. The general MassGIS redistribution guidance also applies. Credit FEMA and MassGIS. | Retain and redistribute the checked public polygon capture with credit and edition. Derived point intersections are screening evidence, not legal flood determinations, equipment depths, modeled failure or evidence that unmatched sites are safe. |

MassGIS source credit used throughout:
**MassGIS (Bureau of Geographic Information), Commonwealth of Massachusetts EOTSS**.
For the conservation archive also retain its original MassGIS / Massachusetts
Natural Heritage and Endangered Species Program credit and separate archive
provenance. FEMA and EIA credits remain with their respective contributions.

## Preserve dates and identities

- ACEC `DES_DATE` values describe designation decisions, not GeoJSON exports.
  [Current designation documents](https://www.mass.gov/info-details/massgis-data-areas-of-critical-environmental-concern)
  are needed for current interpretation. Repeated `POLY_ACRES`/`ACEC_ACRES`
  values do not become new municipal area measurements.
- MassEnviroScreen archive, service-edit and technical-document dates have
  different meanings. Underlying indicators have their own source years; use
  the linked technical documentation rather than treating 2026 as the year of
  every observation. Archive access is verified; a different live service is
  never used as a substitute.
- EIA's 2025 inventory is not live operating status. The retrieval date is not
  its publication or reference year. Official source:
  [EIA-860 annual data](https://www.eia.gov/electricity/data/eia860/).
- FEMA's dated capture does not follow later revisions automatically. For an
  actual decision, check coverage and current effective records through the
  [FEMA Flood Map Service Center](https://msc.fema.gov/portal/home).
- Existing hosted dataset/Layer/map identifiers are descriptive references in
  the Berkshire provenance and MassEnviroScreen configuration. They are not
  access grants or new identities for another installation. No package command
  changes those records or registers a second copy of either source.

The exercise adds executable methods, presentation source and derived screening
outputs. It does not place new rights over underlying public data or expand the
scope of a provider's grant to other infrastructure, imagery or proprietary
sources. No claim is made about redistribution of inputs not used here.
