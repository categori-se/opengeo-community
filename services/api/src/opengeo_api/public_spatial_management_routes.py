"""Read back deliberate public connection grants through normal project authority."""

from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, Response

from opengeo_api.auth_models import AuthSession
from opengeo_api.auth_routes import current_session
from opengeo_api.authorization import Action
from opengeo_api.public_spatial_service_routes import repository_from_request
from opengeo_api.public_spatial_services import PublicSpatialPublication
from opengeo_api.resource_routes import tenant_context
from opengeo_api.spatial_service_routes import execute_service

router = APIRouter(tags=["governed public spatial services"])


@router.get(
    "/projects/{project_id}/spatial-services/{service_id}/collections/{binding_id}/publications",
    response_model=list[PublicSpatialPublication],
)
async def list_public_spatial_publications(
    project_id: UUID,
    service_id: UUID,
    binding_id: UUID,
    response: Response,
    session: Annotated[AuthSession, Depends(current_session)],
    repository: Annotated[Any, Depends(repository_from_request)],
) -> list[PublicSpatialPublication]:
    context = tenant_context(session)
    response.headers.update({
        "Cache-Control": "private, no-store",
        "Vary": "Authorization, X-OpenGeo-Organization",
    })

    async def operation(transaction: Any) -> list[PublicSpatialPublication]:
        # Reuse the maintained service repository's transaction and role resolver.
        # Keeping this read separate avoids concurrent edits to grant mutations.
        roles = await repository._project_roles(transaction, context, project_id)
        repository._require(Action.SPATIAL_SERVICE_READ, roles)
        rows = await transaction.fetch_all(
            """SELECT publication.id,publication.project_id,publication.service_id,
                      publication.binding_id,publication.wms_service_id,
                      publication.created_by,publication.created_at,
                      publication.disabled_by,publication.disabled_at
               FROM app.public_spatial_publications publication
               JOIN app.spatial_service_collections binding
                 ON binding.organization_id=publication.organization_id
                AND binding.project_id=publication.project_id
                AND binding.service_id=publication.service_id
                AND binding.id=publication.binding_id
               WHERE publication.organization_id=%s AND publication.project_id=%s
                 AND publication.service_id=%s AND publication.binding_id=%s
               ORDER BY (publication.disabled_at IS NULL) DESC,
                        publication.created_at DESC,publication.id
               LIMIT 100""",
            (context.organization_id, project_id, service_id, binding_id),
        )
        return [repository._public_publication(row) for row in rows]

    return await execute_service(repository._run(context, operation))
