"""Persistent Layer definitions and an authorized, rebuildable Catalog view."""

import json
from typing import Any
from uuid import UUID, uuid4

from psycopg.types.json import Jsonb

from opengeo_api.authorization import Action
from opengeo_api.ingestion import (
    IngestionAccessDenied,
    IngestionConflict,
    IngestionNotFound,
    PostgresIngestionRepository,
)
from opengeo_api.ontology import THEME, USE, concept, effective_claims
from opengeo_api.resources import PostgresResourceRepository, ResourceAccessDenied, ResourceNotFound
from opengeo_api.tenant_database import TenantContext, TenantTransaction, TenantTransactionExecutor

# Same Dataset authority as inspection. No map expansion, inferred grant or
# Collection-membership shortcut. The request's organization remains explicit.
DATASET_AUTHORITY = """EXISTS(SELECT 1 FROM app.organization_memberships member
 WHERE member.organization_id=d.organization_id AND member.user_id=app.current_user_id()
 AND (member.role::text='admin' OR d.owner_user_id=app.current_user_id()
 OR EXISTS(SELECT 1 FROM app.dataset_permissions permission
   WHERE permission.organization_id=d.organization_id AND permission.dataset_id=d.id
   AND permission.user_id=app.current_user_id())
 OR EXISTS(SELECT 1 FROM app.project_datasets link
   WHERE link.organization_id=d.organization_id AND link.dataset_id=d.id
   AND app.effective_project_role(link.project_id) IS NOT NULL)))"""


def projection_document(document: dict[str, Any]) -> tuple[dict[str, Any], str]:
    claims = effective_claims(document)
    indexed, words, reviewed_words = [], [], []
    for item in claims:
        value = item["value"]
        if value is None:
            continue
        label = json.dumps(value, ensure_ascii=False, sort_keys=True)
        term = None
        search_words: list[str] = []
        if item["property"] in {THEME, USE}:
            term = concept(
                value["conceptId"], "theme" if item["property"] == THEME else "potential_use"
            )
            label = " ".join(
                [
                    *term["labels"].values(),
                    *[alias for values in term["aliases"].values() for alias in values],
                ]
            )
            search_words.extend([term["uri"], term["id"]])
            if term["broader"]:
                parent = concept(term["broader"], "theme")
                search_words.extend(parent["labels"].values())
                search_words.extend(
                    alias for values in parent["aliases"].values() for alias in values
                )
        search_text = " ".join([label, *search_words])
        indexed.append(
            {
                "subject": item["subject"],
                "property": item["property"],
                "tier": item["tier"],
                "provenance": item["provenance"],
                "fingerprint": item["fingerprint"],
                "evidenceCount": len(item.get("evidence", [])),
                "evidence": [value for value in item.get("evidence", [])[:2] if len(value) <= 256],
                "label": label[:300],
                "searchText": search_text,
                "summaryTruncated": len(label) > 300,
                "conceptUri": term["uri"] if term else None,
                "broader": term["broader"] if term else None,
            }
        )
        words.append(search_text)
        if item["tier"] != "inferred":
            reviewed_words.append(search_text)
    return {"claims": indexed, "reviewedText": " ".join(reviewed_words)}, " ".join(words)


async def update_projection(
    transaction: TenantTransaction,
    context: TenantContext,
    dataset_id: UUID,
    version: int,
    document: dict[str, Any],
    *,
    previous: dict[str, Any] | None = None,
) -> None:
    projected, words = projection_document(document)
    await transaction.execute(
        """INSERT INTO app.catalog_search_projection
        (organization_id,dataset_id,knowledge_revision,document,search_text)
        VALUES(%s,%s,%s,%s,%s) ON CONFLICT(organization_id,dataset_id) DO UPDATE
        SET knowledge_revision=EXCLUDED.knowledge_revision,document=EXCLUDED.document,
          search_text=EXCLUDED.search_text,generated_at=clock_timestamp()
        WHERE app.catalog_search_projection.knowledge_revision<=EXCLUDED.knowledge_revision""",
        (context.organization_id, dataset_id, version, Jsonb(projected), words),
    )
    await transaction.execute(
        """DELETE FROM app.catalog_search_dirty WHERE organization_id=%s AND dataset_id=%s
          AND knowledge_revision<=%s""",
        (context.organization_id, dataset_id, version),
    )
    for distribution in document["distributions"]:
        await transaction.execute(
            """INSERT INTO app.dataset_distributions VALUES(%s,%s,%s,%s,'knowledge',%s)
            ON CONFLICT(organization_id,dataset_id,id) DO UPDATE
            SET descriptor=EXCLUDED.descriptor,revision=EXCLUDED.revision
            WHERE app.dataset_distributions.origin='knowledge'
              AND app.dataset_distributions.revision<=EXCLUDED.revision""",
            (context.organization_id, dataset_id, distribution["id"], Jsonb(distribution), version),
        )
    from opengeo_api.ontology import SOURCE_IDENTITY
    from opengeo_api.source_identity import sync_source_identities

    if previous is None or any(
        item["property"] == SOURCE_IDENTITY
        for record in (previous, document)
        for item in record["metadata"]["curated"]
    ):
        await sync_source_identities(transaction, context, dataset_id, version, document)


class CanonicalResourceRepository:
    def __init__(
        self, executor: TenantTransactionExecutor, ingestion: PostgresIngestionRepository
    ) -> None:
        self.executor = executor
        self.ingestion = ingestion

    async def layers(self, context: TenantContext, dataset_id: UUID) -> list[dict[str, Any]]:
        async def operation(tx: TenantTransaction) -> list[dict[str, Any]]:
            await self.ingestion._load_catalog_dataset(tx, context, dataset_id)
            rows = await tx.fetch_all(
                """SELECT l.id,r.version_number,r.definition,r.distribution_id
                FROM app.dataset_layers l JOIN LATERAL(SELECT * FROM app.dataset_layer_revisions r
                  WHERE r.organization_id=l.organization_id AND r.layer_id=l.id
                  ORDER BY version_number DESC LIMIT 1) r ON true
                WHERE l.organization_id=%s AND l.dataset_id=%s ORDER BY l.is_default DESC,l.id
                LIMIT 100""",
                (context.organization_id, dataset_id),
            )
            return [
                {
                    "layerId": str(row[0]),
                    "datasetId": str(dataset_id),
                    "revision": row[1],
                    "definition": row[2],
                    "distributionId": row[3],
                }
                for row in rows
            ]

        return await self.ingestion._run(context, operation)

    async def read_layer(self, context: TenantContext, layer_id: UUID) -> dict[str, Any]:
        async def operation(tx: TenantTransaction) -> dict[str, Any]:
            row = await tx.fetch_one(
                "SELECT dataset_id FROM app.dataset_layers WHERE organization_id=%s AND id=%s",
                (context.organization_id, layer_id),
            )
            if row is None:
                raise IngestionNotFound("layer")
            dataset_id = UUID(str(row[0]))
            dataset = await self.ingestion._load_catalog_dataset(tx, context, dataset_id)
            current = await tx.fetch_one(
                """SELECT version_number,definition,distribution_id FROM app.dataset_layer_revisions
                WHERE organization_id=%s AND layer_id=%s ORDER BY version_number DESC LIMIT 1""",
                (context.organization_id, layer_id),
            )
            if current is None:
                raise IngestionNotFound("layer")
            return {
                "layerId": str(layer_id),
                "datasetId": str(dataset_id),
                "revision": current[0],
                "definition": current[1],
                "distributionId": current[2],
                "canEdit": dataset.capabilities.edit,
                "libraryId": str(dataset.project_id),
            }

        return await self.ingestion._run(context, operation)

    async def save_layer(
        self,
        context: TenantContext,
        dataset_id: UUID,
        definition: dict[str, Any],
        expected_revision: int,
        layer_id: UUID | None = None,
        distribution_id: str | None = None,
    ) -> dict[str, Any]:
        identity = layer_id or uuid4()

        async def operation(tx: TenantTransaction) -> dict[str, Any]:
            await tx.fetch_one(
                "SELECT id FROM app.datasets WHERE organization_id=%s AND id=%s FOR UPDATE",
                (context.organization_id, dataset_id),
            )
            dataset = await self.ingestion._load_catalog_dataset(tx, context, dataset_id)
            if not dataset.capabilities.edit:
                raise IngestionAccessDenied("Layer editing requires Dataset edit authority")
            current = await tx.fetch_one(
                """SELECT l.dataset_id,max(r.version_number) FROM app.dataset_layers l
                JOIN app.dataset_layer_revisions r ON r.organization_id=l.organization_id AND
                r.layer_id=l.id
                WHERE l.organization_id=%s AND l.id=%s GROUP BY l.dataset_id""",
                (context.organization_id, identity),
            )
            if layer_id and (current is None or current[0] != dataset_id):
                raise IngestionNotFound("layer")
            revision = current[1] if current else 0
            if revision != expected_revision:
                raise IngestionConflict("layer_revision_conflict")
            if distribution_id is not None:
                distribution = await tx.fetch_one(
                    """SELECT 1 FROM app.dataset_distributions
                    WHERE organization_id=%s AND dataset_id=%s AND id=%s""",
                    (context.organization_id, dataset_id, distribution_id),
                )
                if distribution is None:
                    raise IngestionConflict("layer_distribution_unavailable")
            if definition.get("datasetVersionId") is not None:
                edition = await tx.fetch_one(
                    """SELECT 1 FROM app.dataset_versions
                    WHERE organization_id=%s AND dataset_id=%s AND id=%s""",
                    (context.organization_id, dataset_id, UUID(definition["datasetVersionId"])),
                )
                if edition is None:
                    raise IngestionConflict("layer_data_version_unavailable")
            style = definition.get("presentation", {}).get("styleReference")
            if style:
                try:
                    roles = await PostgresResourceRepository._resource_roles(
                        tx, context, UUID(style["projectId"]), UUID(style["resourceId"])
                    )
                    PostgresResourceRepository._require(Action.RESOURCE_READ, roles)
                except (ResourceAccessDenied, ResourceNotFound) as error:
                    raise IngestionConflict("layer_style_unavailable") from error
                bound = await tx.fetch_one(
                    """SELECT 1 FROM app.governed_resource_styles s
                    JOIN app.governed_resources r ON r.organization_id=s.organization_id AND
                    r.id=s.resource_id
                    JOIN app.governed_resource_style_versions v ON
                    v.organization_id=s.organization_id AND v.style_id=s.id
                    WHERE s.organization_id=%s AND s.project_id=%s AND s.resource_id=%s AND s.id=%s
                    AND v.version_number=%s AND v.checksum_sha256=%s AND s.format::text=%s AND
                    r.dataset_id=%s""",
                    (
                        context.organization_id,
                        UUID(style["projectId"]),
                        UUID(style["resourceId"]),
                        UUID(style["styleId"]),
                        style["versionNumber"],
                        style["checksumSha256"],
                        style["format"],
                        dataset_id,
                    ),
                )
                if bound is None:
                    raise IngestionConflict("layer_style_unavailable")
            if not current:
                await tx.execute(
                    """INSERT INTO app.dataset_layers(organization_id,id,dataset_id,created_by)
                    VALUES(%s,%s,%s,%s)""",
                    (context.organization_id, identity, dataset_id, context.user_id),
                )
            await tx.execute(
                """INSERT INTO app.dataset_layer_revisions
                (organization_id,layer_id,dataset_id,version_number,distribution_id,definition,created_by)
                VALUES(%s,%s,%s,%s,%s,%s,%s)""",
                (
                    context.organization_id,
                    identity,
                    dataset_id,
                    revision + 1,
                    distribution_id,
                    Jsonb(definition),
                    context.user_id,
                ),
            )
            return {
                "layerId": str(identity),
                "datasetId": str(dataset_id),
                "revision": revision + 1,
                "definition": definition,
                "distributionId": distribution_id,
            }

        return await self.ingestion._run(context, operation)

    async def rebuild(self, context: TenantContext, dataset_id: UUID) -> dict[str, Any]:
        async def operation(tx: TenantTransaction) -> dict[str, Any]:
            await tx.fetch_one(
                "SELECT id FROM app.datasets WHERE organization_id=%s AND id=%s FOR UPDATE",
                (context.organization_id, dataset_id),
            )
            dataset = await self.ingestion._load_catalog_dataset(tx, context, dataset_id)
            if not dataset.capabilities.edit:
                raise IngestionAccessDenied("Catalog rebuild requires metadata edit authority")
            row = await tx.fetch_one(
                """SELECT version_number,document::text FROM app.dataset_knowledge_revisions
                WHERE organization_id=%s AND dataset_id=%s ORDER BY version_number DESC LIMIT 1""",
                (context.organization_id, dataset_id),
            )
            from opengeo_api.resource_knowledge import empty_knowledge, validate_knowledge

            version, document = (row[0], json.loads(row[1])) if row else (0, empty_knowledge())
            await update_projection(tx, context, dataset_id, version, validate_knowledge(document))
            return {"datasetId": str(dataset_id), "knowledgeRevision": version}

        return await self.ingestion._run(context, operation)

    async def search(
        self,
        context: TenantContext,
        *,
        query: str = "",
        themes: tuple[str, ...] = (),
        uses: tuple[str, ...] = (),
        provider: str = "",
        reviewed_only: bool = False,
        limit: int = 25,
        offset: int = 0,
    ) -> dict[str, Any]:
        clauses = [
            "d.organization_id=%s",
            "d.status::text='active'",
            DATASET_AUTHORITY,
            "app.catalog_default_visible(d.id)",
        ]
        parameters: list[Any] = [context.organization_id]
        candidate_cte = ""
        candidate_parameters: list[Any] = []
        explanations: list[str] = []
        explanation_parameters: list[Any] = [reviewed_only]
        if query:
            # Use the existing GIN indexes to bound expensive combined-text and
            # explanation work. Any lexeme is a safe candidate: the final AND
            # match still permits words split between record and knowledge text.
            candidate_cte = """text_candidates AS MATERIALIZED (
              SELECT id AS dataset_id FROM app.datasets WHERE organization_id=%s
                AND (id::text=%s OR search_document @@
                  replace(plainto_tsquery('simple',%s)::text,' & ',' | ')::tsquery)
              UNION SELECT dataset_id FROM app.catalog_search_projection
                WHERE organization_id=%s AND search_document @@
                  replace(plainto_tsquery('simple',%s)::text,' & ',' | ')::tsquery), """
            candidate_parameters = [
                context.organization_id, query, query, context.organization_id, query
            ]
            clauses.append("d.id IN (SELECT dataset_id FROM text_candidates)")
            clauses.append("""(d.id::text=%s OR
            to_tsvector('simple',concat_ws(' ',d.name,d.description,
              CASE WHEN %s THEN p.document->>'reviewedText' ELSE p.search_text END))
              @@ plainto_tsquery('simple',%s))""")
            parameters.extend([query, reviewed_only, query])
            explanations.append("""tsvector_to_array(to_tsvector('simple',
                coalesce(c->>'searchText',c->>'label',''))) &&
                tsvector_to_array(to_tsvector('simple',%s))""")
            explanation_parameters.append(query)
        for prop, selected in [(THEME, themes), (USE, uses)]:
            if selected:
                normalized = [
                    concept(identifier, "theme" if prop == THEME else "potential_use")["uri"]
                    for identifier in selected
                ]
                clauses.append("""EXISTS(SELECT 1 FROM jsonb_array_elements(p.document->'claims') c
                  WHERE c->>'property'=%s AND (c->>'conceptUri'=ANY(%s::text[])
                    OR c->>'broader'=ANY(%s::text[])) AND (NOT %s OR c->>'tier'<>'inferred'))""")
                parameters.extend([prop, normalized, normalized, reviewed_only])
                explanations.append("""(c->>'property'=%s AND
                  (c->>'conceptUri'=ANY(%s::text[]) OR c->>'broader'=ANY(%s::text[])))""")
                explanation_parameters.extend([prop, normalized, normalized])
        if provider:
            clauses.append("""EXISTS(SELECT 1 FROM jsonb_array_elements(p.document->'claims') c
              WHERE c->>'property'=ANY(%s::text[]) AND c->>'label' ILIKE %s
              AND (NOT %s OR c->>'tier'<>'inferred'))""")
            parameters.extend(
                [
                    [
                        "http://purl.org/dc/terms/publisher",
                        "urn:opengeo:knowledge:producer",
                        "urn:opengeo:knowledge:serving-host",
                    ],
                    "%" + provider + "%",
                    reviewed_only,
                ]
            )
            explanations.append("(c->>'property'=ANY(%s::text[]) AND c->>'label' ILIKE %s)")
            explanation_parameters.extend(
                [
                    [
                        "http://purl.org/dc/terms/publisher",
                        "urn:opengeo:knowledge:producer",
                        "urn:opengeo:knowledge:serving-host",
                    ],
                    "%" + provider + "%",
                ]
            )
        if not explanations:
            explanations.append("c->>'property'=ANY(%s::text[])")
            explanation_parameters.append([THEME, USE])
        explanation_where = (
            "(NOT %s OR c->>'tier'<>'inferred') AND (" + " OR ".join(explanations) + ")"
        )
        where = " AND ".join(clauses)
        parameters = [*candidate_parameters, *parameters]
        cte = f"""WITH {candidate_cte}matching AS(SELECT d.id,d.name,d.description,d.updated_at,
          p.knowledge_revision,p.document FROM app.datasets d LEFT JOIN
          app.catalog_search_projection p
          ON p.organization_id=d.organization_id AND p.dataset_id=d.id WHERE {where})"""

        async def operation(tx: TenantTransaction) -> dict[str, Any]:
            rows = await tx.fetch_all(
                cte
                + f""" SELECT id,name,left(description,1000),knowledge_revision,
                jsonb_build_object('claims',(SELECT coalesce(jsonb_agg(c),'[]'::jsonb)
                  FROM(SELECT c-'searchText' AS c FROM jsonb_array_elements(document->'claims') c
                    WHERE {explanation_where}
                    ORDER BY CASE c->>'tier'
                      WHEN 'curated' THEN 0 WHEN 'normalized' THEN 1 ELSE 2 END
                    LIMIT 8) summaries))
                FROM matching ORDER BY (SELECT coalesce(min(CASE c->>'tier'
                  WHEN 'curated' THEN 0 WHEN 'normalized' THEN 1 ELSE 2 END),3)
                  FROM jsonb_array_elements(document->'claims') c WHERE {explanation_where}),
                  name,id LIMIT %s OFFSET %s""",
                (*parameters, *explanation_parameters, *explanation_parameters, limit, offset),
            )
            summary = await tx.fetch_one(
                cte
                + """ SELECT count(*),encode(sha256(convert_to(coalesce(
              string_agg(id::text||':'||coalesce(knowledge_revision,0)::text||':'||updated_at::text,
                ',' ORDER BY id),''),'UTF8')),'hex') FROM matching""",
                parameters,
            )
            facets = await tx.fetch_all(
                cte
                + """ SELECT c->>'property',c->>'conceptUri',count(DISTINCT id)
              FROM matching CROSS JOIN LATERAL jsonb_array_elements(document->'claims') c
              WHERE c->>'conceptUri' IS NOT NULL AND (NOT %s OR c->>'tier'<>'inferred')
              GROUP BY c->>'property',c->>'conceptUri' ORDER BY 1,2 LIMIT 100""",
                (*parameters, reviewed_only),
            )
            results = []
            for row in rows:
                projected = row[4] or {"claims": []}
                if isinstance(projected, str):
                    projected = json.loads(projected)
                claims = [
                    c for c in projected["claims"] if not reviewed_only or c["tier"] != "inferred"
                ]
                results.append(
                    {
                        "datasetId": str(row[0]),
                        "title": row[1],
                        "description": row[2],
                        "knowledgeRevision": row[3] or 0,
                        "matches": [
                            {
                                "property": c["property"],
                                "label": c["label"],
                                "tier": c["tier"],
                                "fingerprint": c["fingerprint"],
                                "evidence": c.get("evidence", []),
                            }
                            for c in claims
                        ],
                        "href": "/layers?id=" + str(row[0]),
                    }
                )
                if query and not results[-1]["matches"]:
                    results[-1]["matches"].append(
                        {
                            "kind": "record_text",
                            "property": None,
                            "label": "Matched recorded title, description or Dataset ID",
                            "tier": "record",
                            "fingerprint": None,
                            "evidence": [],
                        }
                    )
            dirty = await tx.fetch_one(
                f"""SELECT EXISTS(SELECT 1 FROM app.catalog_search_dirty dirty
                JOIN app.datasets d ON d.organization_id=dirty.organization_id AND
                d.id=dirty.dataset_id
                WHERE d.organization_id=%s AND {DATASET_AUTHORITY})""",
                (context.organization_id,),
            )
            return {
                "schemaVersion": "opengeo.catalog-search.1.0.0",
                "accountId": str(context.organization_id),
                "indexComplete": not bool(dirty and dirty[0]),
                "results": results,
                "totalDatasets": summary[0] if summary else 0,
                "indexRevision": summary[1] if summary else "",
                "facets": [
                    {"property": row[0], "conceptUri": row[1], "datasets": row[2]} for row in facets
                ],
                "nextOffset": offset + limit if summary and offset + limit < summary[0] else None,
            }

        return await self.ingestion._run(context, operation)
