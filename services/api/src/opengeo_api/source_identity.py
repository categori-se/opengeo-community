"""One transactional identity lookup for legacy and batch registrations."""

import re
from typing import Any
from urllib.parse import parse_qsl, unquote
from uuid import UUID

from psycopg.types.json import Jsonb

from opengeo_api.tenant_database import TenantContext, TenantTransaction

_CREDENTIAL_KEY = re.compile(
    r"^(?:token|accesstoken|apikey|apitoken|key|keyid|accesskey|accesskeyid|auth|authkey|"
    r"authtoken|authorization|password|secret|clientsecret|credential|signature|sig|tk|"
    r"appkey|appid|xamz.*)$",
    re.I,
)


def credential_query(query: str) -> bool:
    """Inspect decoded parameter names only; never rewrite meaningful selectors."""
    for key, _ in parse_qsl(query, keep_blank_values=True):
        for _ in range(3):
            decoded = unquote(key)
            if decoded == key:
                break
            key = decoded
        if (
            any(ord(char) < 32 or ord(char) == 127 for char in key)
            or "%" in key
            or _CREDENTIAL_KEY.fullmatch(re.sub(r"[-_ .]", "", key))
        ):
            return True
    return False


def credential_selectors(value: Any) -> bool:
    if isinstance(value, dict):
        return any(
            _CREDENTIAL_KEY.fullmatch(re.sub(r"[-_ .]", "", key)) or credential_selectors(item)
            for key, item in value.items()
        )
    return isinstance(value, list) and any(credential_selectors(item) for item in value)


async def source_candidates(
    transaction: TenantTransaction,
    context: TenantContext,
    project_id: UUID,
    source_type: str,
    source_url: str,
    configuration: dict[str, Any],
    *,
    lock: bool = False,
) -> list[tuple[Any, ...]]:
    if lock:
        await transaction.execute(
            """SELECT pg_advisory_xact_lock(hashtextextended(%s::text || encode(sha256(convert_to(
              app.source_identity_document(%s,%s,%s)::text,'UTF8')),'hex'),0))""",
            (context.organization_id, source_type, source_url, Jsonb(configuration)),
        )
    return await transaction.fetch_all(
        """WITH desired AS (
          SELECT app.source_identity_document(%s,%s,%s) AS document
        ), legacy AS MATERIALIZED (
          SELECT s.* FROM app.external_sources s WHERE s.organization_id=%s
          AND NOT EXISTS(SELECT 1 FROM app.dataset_source_identities known
            WHERE known.organization_id=s.organization_id AND known.dataset_id=s.dataset_id)
        ), candidates AS (
          SELECT known.dataset_id,true AS current_identity,NULL::uuid AS dataset_version_id
          FROM app.dataset_source_identities known,desired
          WHERE known.organization_id=%s AND known.identity_sha256=
            encode(sha256(convert_to(desired.document::text,'UTF8')),'hex')
            AND known.identity_document=desired.document
          UNION ALL
          SELECT alias.dataset_id, (alias.relation<>'edition_reference'
            AND alias.dataset_version_id IS NULL AND alias.source_revision=(
              SELECT max(version_number) FROM app.external_source_revisions revision
              WHERE revision.organization_id=alias.organization_id
                AND revision.dataset_id=alias.dataset_id)),
            alias.dataset_version_id
          FROM app.dataset_source_aliases alias,desired WHERE alias.organization_id=%s
            AND alias.identity_sha256=encode(
              sha256(convert_to(desired.document::text,'UTF8')),'hex')
            AND alias.identity_document=desired.document
          UNION ALL
          SELECT legacy.dataset_id,true,NULL::uuid FROM legacy JOIN LATERAL (
            SELECT source_url,configuration FROM app.external_source_revisions r
            WHERE r.organization_id=legacy.organization_id AND r.dataset_id=legacy.dataset_id
            ORDER BY version_number DESC LIMIT 1
          ) revision ON true CROSS JOIN desired
          WHERE app.source_identity_document(legacy.source_type::text,
            revision.source_url,revision.configuration)=desired.document
        ), unique_candidates AS (
          SELECT dataset_id,bool_or(COALESCE(current_identity,false)) AS current_identity,
            (array_agg(dataset_version_id) FILTER(WHERE dataset_version_id IS NOT NULL))[1]
              AS dataset_version_id FROM candidates GROUP BY dataset_id
        ) SELECT dataset.id,dataset.name,
          (dataset.status::text='active' AND (member.role='admin' OR dataset.owner_user_id=%s
            OR permission.role IS NOT NULL OR access.role IS NOT NULL)) AS visible,
          (member.role='admin' OR dataset.owner_user_id=%s OR permission.role::text='manage'
            OR access.role='owner') AS can_share,
          EXISTS(SELECT 1 FROM app.project_datasets linked WHERE linked.organization_id=%s
            AND linked.project_id=%s AND linked.dataset_id=dataset.id) AS already_linked,
          candidates.current_identity,candidates.dataset_version_id
        FROM unique_candidates candidates
        JOIN app.datasets dataset ON dataset.organization_id=%s AND dataset.id=candidates.dataset_id
        JOIN app.organization_memberships member ON
        member.organization_id=dataset.organization_id AND member.user_id=%s
        LEFT JOIN app.dataset_permissions permission ON
        permission.organization_id=dataset.organization_id
          AND permission.dataset_id=dataset.id AND permission.user_id=%s
        LEFT JOIN LATERAL (SELECT app.effective_project_role(link.project_id)::text AS role
          FROM app.project_datasets link WHERE link.organization_id=dataset.organization_id AND
          link.dataset_id=dataset.id
          AND app.effective_project_role(link.project_id) IS NOT NULL
          ORDER BY CASE app.effective_project_role(link.project_id)::text WHEN 'owner' THEN 1
          WHEN 'editor' THEN 2 ELSE 3 END LIMIT 1) access ON true
        ORDER BY dataset.id LIMIT 101""",
        (
            source_type,
            source_url,
            Jsonb(configuration),
            context.organization_id,
            context.organization_id,
            context.organization_id,
            context.user_id,
            context.user_id,
            context.organization_id,
            project_id,
            context.organization_id,
            context.user_id,
            context.user_id,
        ),
    )


async def sync_source_identities(
    transaction: TenantTransaction,
    context: TenantContext,
    dataset_id: UUID,
    knowledge_revision: int,
    document: dict[str, Any],
) -> None:
    """Project reviewed relationships in the knowledge write/rebuild transaction."""
    from opengeo_api.identity_contracts import SourceIdentityValue
    from opengeo_api.ingestion import IngestionConflict
    from opengeo_api.ontology import SOURCE_IDENTITY, claim_fingerprint

    claims = [
        item
        for item in reversed(document["metadata"]["curated"])
        if item["property"] == SOURCE_IDENTITY
        and item["value"] is not None
        and item.get("evidence")
        and item["provenance"] == "curator_asserted"
    ]
    # The caller holds the Dataset lock. A stale projection must not resurrect
    # relationships removed by a newer knowledge revision.
    await transaction.execute(
        """DELETE FROM app.dataset_source_aliases WHERE organization_id=%s AND dataset_id=%s
           AND knowledge_revision<=%s AND NOT EXISTS(SELECT 1 FROM app.dataset_knowledge_revisions
             WHERE organization_id=%s AND dataset_id=%s AND version_number>%s)""",
        (
            context.organization_id,
            dataset_id,
            knowledge_revision,
            context.organization_id,
            dataset_id,
            knowledge_revision,
        ),
    )
    seen = set()
    for item in claims:
        profile = SourceIdentityValue.model_validate(item["value"])
        protocol, endpoint, selectors = profile.selector.spec()
        row = await transaction.fetch_one(
            """SELECT document,encode(sha256(convert_to(document::text,'UTF8')),'hex')
               FROM(SELECT app.source_identity_document(%s,%s,%s) document) identity""",
            (protocol, endpoint, Jsonb(selectors)),
        )
        if row is None or row[0] is None:
            raise IngestionConflict("source_identity_selector_invalid")
        identity, key = row
        if key in seen:
            continue
        seen.add(key)
        await transaction.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended(%s::text||%s,0))",
            (context.organization_id, key),
        )
        other = await transaction.fetch_one(
            """SELECT dataset_id FROM app.dataset_source_identities
               WHERE organization_id=%s AND identity_sha256=%s AND identity_document=%s
                 AND dataset_id<>%s UNION ALL SELECT dataset_id FROM app.dataset_source_aliases
               WHERE organization_id=%s AND identity_sha256=%s AND identity_document=%s
                 AND dataset_id<>%s LIMIT 1""",
            (
                context.organization_id,
                key,
                Jsonb(identity),
                dataset_id,
                context.organization_id,
                key,
                Jsonb(identity),
                dataset_id,
            ),
        )
        if other:
            raise IngestionConflict("source_identity_unavailable_in_scope")
        await transaction.execute(
            """INSERT INTO app.dataset_source_aliases
               (organization_id,identity_sha256,identity_document,dataset_id,source_revision,
                dataset_version_id,knowledge_revision,relation,assertion_fingerprint)
               SELECT %s,%s,%s,%s,%s,%s::uuid,%s,%s,%s
               WHERE NOT EXISTS(SELECT 1 FROM app.dataset_knowledge_revisions
                 WHERE organization_id=%s AND dataset_id=%s AND version_number>%s)
               ON CONFLICT(organization_id,identity_sha256) DO UPDATE SET
                 source_revision=EXCLUDED.source_revision,dataset_version_id=EXCLUDED.dataset_version_id,
                 knowledge_revision=EXCLUDED.knowledge_revision,relation=EXCLUDED.relation,
                 assertion_fingerprint=EXCLUDED.assertion_fingerprint
               WHERE app.dataset_source_aliases.dataset_id=EXCLUDED.dataset_id
                 AND app.dataset_source_aliases.knowledge_revision<=EXCLUDED.knowledge_revision""",
            (
                context.organization_id,
                key,
                Jsonb(identity),
                dataset_id,
                profile.sourceRevision,
                profile.datasetVersionId,
                knowledge_revision,
                profile.relation,
                claim_fingerprint(item),
                context.organization_id,
                dataset_id,
                knowledge_revision,
            ),
        )
