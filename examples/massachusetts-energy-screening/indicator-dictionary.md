# MassEnviroScreen indicator dictionary

This dictionary is generated from the existing MassEnviroScreen configuration. It preserves all 30 indicator fields and their source-field aliases. All mapped indicator fields below are **statewide block-group percentiles (0–100)**. The raw/source fields have different units; consult the technical documentation for source years, denominators and aggregation methods.

The retained archive contains 5,109 block groups. The May 8, 2026 documentation describes 5,116; this exercise keeps the archived universe and its published percentiles. It neither fills missing geographies nor recomputes statewide ranks from the regional selection.

| Group | Indicator | Percentile field | Raw/source field | Meaning of raw/source field |
| --- | --- | --- | --- | --- |
| Environmental Exposures | PM2.5 concentration | `EXPpctilePM25` | `PM25` | Annual average PM2.5 concentration in micrograms per cubic meter |
| Environmental Exposures | Ozone concentration | `EXPpctileOZONE` | `OZONE` | Maximum 8-hour ozone (O3) concentration in parts per billion |
| Environmental Exposures | Diesel particulate matter | `EXPpctileDSLPM` | `DSLPM` | Diesel particulate matter concentration in micrograms per cubic meter |
| Environmental Exposures | Nitrogen dioxide concentration | `EXPpctileNO2` | `NO2` | Nitrogen dioxide (NO2) average annual concentration in parts per billion |
| Environmental Exposures | Proximity to heavy traffic | `EXPpctilePTRAF` | `PTRAF` | Heavy Traffic Proximity Index |
| Environmental Exposures | Drinking water non-compliance score | `EXPpctileDWATER` | `DWATER` | Safe Drinking Water Act compliance performance score of a community water system |
| Environmental Exposures | Air toxics cancer risk | `EXPpctileCancerRisk` | `CancerRisk` | Cumulative Lifetime Cancer Risk from Exposure to Air Toxics per million people |
| Environmental Exposures | Air toxics respiratory hazard | `EXPpctileRespHI` | `Respiratory_HI` | Air Toxics Respiratory Hazard Index |
| Environmental Effects | Pollution cleanup sites | `EFFCTpctileCleanup` | `cleanup_score` | Weighted sum of cleanup sites requiring federal or state oversight |
| Environmental Effects | Groundwater threats | `EFFCTpctileGrndWater` | `gwater_score` | Weighted sum of groundwater threats |
| Environmental Effects | Hazardous waste facilities | `EFFCTpctileBWPMAJOR_PT` | `BWPScore` | Weighted sum of hazardous waste facilities |
| Environmental Effects | Solid waste sites and facilities | `EFFCTpctileSW` | `SWScore` | Weighted sum of solid waste facilities |
| Environmental Effects | Impaired water bodies | `EFFCTpctileIL` | `IL_count` | Summed number of pollutants across impaired water bodies within the area |
| Climate Risks | Drought | `CLIMpctilDrought` | `AnnFreqWeight` | Annualized drought frequency weighted by severity |
| Climate Risks | Wildfire risk | `CLIMpctilFIRE` | `AIAmean` | Annualized wildfire impacts to highly valued resources or assets |
| Climate Risks | Flooding | `CLIMpctilFLD` | `PopFloodPct` | Percentage of population in the flood-risk area |
| Climate Risks | Heat | `CLIMpctilHEAT` | `HeatEvents` | Count of unhealthy heat events |
| Sensitive Populations | High blood pressure | `SPpctileHPRSSR` | `High_blood_pressure_among_adults` | High blood pressure crude prevalence among adults |
| Sensitive Populations | Coronary heart disease | `SPpctileHRTDIS` | `Coronary_heart_disease_among_adults` | Coronary Heart Disease crude prevalence among adults |
| Sensitive Populations | Chronic obstructive pulmonary disease | `SPpctileCOPD` | `Chronic_obstructive_pulmonary_disease_among_adults` | Chronic Obstructive Pulmonary Disease crude prevalence among adults |
| Sensitive Populations | Adult cancer | `SPpctileCANCER` | `Cancer__non_skin__or_melanoma_among_adults` | Cancer crude prevalence among adults |
| Sensitive Populations | Pediatric asthma | `SPpctileAsthmaPed` | `pedAsthmaPrevalence` | Pediatric Asthma Average prevalence |
| Sensitive Populations | Elevated blood lead | `SPpctileBLL` | `BLL` | Elevated Blood Level prevalence in children |
| Sensitive Populations | Low birth weight | `SPpctileLBW` | `LBW` | Low Birth Weight 5-year Annual Average per 100 full-term births |
| Sensitive Populations | Premature mortality | `SPpctilePMR` | `PMR` | Age-adjusted Premature Mortality Rate per 100,000 |
| Socioeconomic Factors | Adults without a high school diploma | `SEpctileHS` | `HSlesspctE` | Percentage of adults without a high school diploma |
| Socioeconomic Factors | Low-income housing burden | `SEpctileHHB` | `hhburden` | Percentage of low income households that are housing burdened |
| Socioeconomic Factors | Limited-English-speaking households | `SEpctileLEP` | `limitEngpctE` | Percentage of households in which no adult speaks English well |
| Socioeconomic Factors | Households below poverty | `SEpctilePOV` | `povHHpctE` | Percentage of households below the poverty level |
| Socioeconomic Factors | Unemployment | `SEpctileEMP` | `unemploypctE` | Percentage of working age civilians who are unemployed |

## Four exercise indicators

| Field | Use in this exercise | What it cannot establish |
| --- | --- | --- |
| `EXPpctilePM25` | Relative position of the block-group PM2.5 concentration indicator. The separate `PM25` field is a concentration in µg/m³. | A percentile of 80 is not 80 µg/m³, an 80% exceedance probability, a site observation or emissions attributable to a plant. |
| `CLIMpctilFLD` | Relative position of the population flood-risk-area indicator; the separate `PopFloodPct` field is a population percentage. | It is not asset inundation depth, annual flood probability, equipment vulnerability or a FEMA zone. |
| `CLIMpctilHEAT` | Relative position of the source unhealthy-heat-events measure, `HeatEvents`. | It is not temperature, equipment heat tolerance or cooling capacity. |
| `SEpctileHHB` | Relative position of low-income housing burden; the raw `hhburden` field has its own population/household denominator. | It is not the share of all nearby residents affected, a complete vulnerability index or the customer base of a generator. |

A valid zero remains zero. Null, text and out-of-range values remain missing. Point-on-boundary matches retain every GEOID; a multiple match has no chosen scalar percentile.

## Existing combined analysis

The existing combined map and its registered identity remain separate. This exercise does not invent a weighted risk or resilience score.

| Field | Configuration unit | Interpretation |
| --- | --- | --- |
| `MassEnviroScore` | statewide percentile | MassEnviroScore cumulative burden percentile score |
| `PollutionBurden` | weighted component score | Weighted average of pollution and climate burden components |
| `PopCharacteristics` | weighted component score | Weighted average of population characteristics components |

`PollutionBurden` and `PopCharacteristics` are weighted component scores, not individual percentile indicators. `MassEnviroScore` is the published composite/percentile score; do not treat any of these as failure probabilities or engineering resilience measures.

## Other output fields

| Field | Unit and meaning |
| --- | --- |
| `plant_code` / `generator_ids` | EIA source identifiers; preserve plant identity separately from the number of generators. |
| `nameplate_mw` | Sum of nameplate MW for operable units at a plant; missing if any constituent capacity is missing. Inventory scale only. |
| `conservation_distance_m` | Planar point-to-filled-polygon distance in EPSG:26986, minimum among the five retained historical ACECs. Zero inside. |
| `nfhl_sfha_match` | `true`: retained polygon has `SFHA_TF=T`; `false`: only other retained polygon matches; `null`: no retained polygon match, coverage/exposure unestablished. None means demonstrated equipment failure. |
| `criticality_status` | “not established” for every real plant. Learner assumptions stay in a separate scenario. |
| Buffer minimum/median/maximum | Descriptive source percentile ranks across distinct intersecting block groups; never a population estimate, exposure dose or average community vulnerability. |

[Configuration](https://github.com/categori-se/opengeo-community/blob/main/app/src/data/massgis-enviroscreen.json) · [Technical documentation](https://www.mass.gov/doc/massenviroscreen-technical-documentation-may-8-2026/download)
