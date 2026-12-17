"""Credential-free client handoff; every operation remains an explicit public read."""

from typing import Annotated, Any, cast
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict

from opengeo_api.auth_models import AuthSession, OrganizationMembership, Principal
from opengeo_api.auth_routes import current_session
from opengeo_api.features import FeatureRepository
from opengeo_api.logging import get_request_id
from opengeo_api.public_spatial_services import PublicSpatialPublication, PublicSpatialTarget
from opengeo_api.resource_routes import tenant_context
from opengeo_api.spatial_services import SpatialServiceRepository
from opengeo_api.tenant_database import TenantContext

router = APIRouter(tags=["governed public spatial services"])
PUBLIC = "/public/organizations/{organization_id}/projects/{project_id}/services/{publication_id}"


def repository_from_request(request: Request) -> SpatialServiceRepository:
    return cast(SpatialServiceRepository, request.app.state.spatial_service_repository)


class CreatePublicSpatialPublication(BaseModel):
    model_config = ConfigDict(extra="forbid")
    wms_service_id: UUID


@router.post(
    "/projects/{project_id}/spatial-services/{service_id}/collections/{binding_id}/publications",
    response_model=PublicSpatialPublication,
    status_code=201,
)
async def create_public_spatial_publication(
    project_id: UUID,
    service_id: UUID,
    binding_id: UUID,
    payload: CreatePublicSpatialPublication,
    session: Annotated[AuthSession, Depends(current_session)],
    repository: Annotated[SpatialServiceRepository, Depends(repository_from_request)],
) -> Any:
    from opengeo_api.spatial_service_routes import execute_service

    publication = await execute_service(
        repository.create_publication(
            tenant_context(session),
            project_id,
            service_id,
            binding_id,
            payload.wms_service_id,
            get_request_id(),
        )
    )
    return publication


@router.post(
    "/projects/{project_id}/spatial-services/{service_id}/publications/{publication_id}/disable",
    response_model=PublicSpatialPublication,
)
async def disable_public_spatial_publication(
    project_id: UUID,
    service_id: UUID,
    publication_id: UUID,
    session: Annotated[AuthSession, Depends(current_session)],
    repository: Annotated[SpatialServiceRepository, Depends(repository_from_request)],
) -> Any:
    from opengeo_api.spatial_service_routes import execute_service

    return await execute_service(
        repository.disable_publication(
            tenant_context(session), project_id, service_id, publication_id, get_request_id()
        )
    )


class _PublicReads:
    """Only read methods are exposed to the reused protocol parsers/serializers.

    The anonymous session is a context carrier. It has no private membership or
    authority; no private repository receives it. Authorization is the opaque
    publication + active public resource + sealed binding checked by this facade.
    """

    def __init__(
        self,
        repository: SpatialServiceRepository,
        organization_id: UUID,
        project_id: UUID,
        publication_id: UUID,
        name: str,
    ) -> None:
        self.repository, self.project_id, self.publication_id, self.name = (
            repository,
            project_id,
            publication_id,
            name,
        )
        self.context = TenantContext(UUID(int=0), organization_id)
        self.session = AuthSession(
            Principal(UUID(int=0), "anonymous", "", "", ()),
            OrganizationMembership(organization_id, "guest"),
        )

    async def target(self) -> PublicSpatialTarget:
        from opengeo_api.spatial_service_routes import execute_service

        return await execute_service(
            self.repository.resolve_public_collection(
                self.context, self.project_id, self.publication_id, self.name
            )
        )

    async def resolve_collection(
        self, context: Any, project_id: Any, service_slug: Any, collection_name: Any
    ) -> None:
        if context != self.context or project_id != self.project_id or collection_name != self.name:
            raise HTTPException(404, "public_spatial_collection_not_found")
        return (await self.target()).collection

    async def _read(self, context: Any, project_id: Any, dataset_id: Any, **kwargs: Any) -> Any:
        from opengeo_api.spatial_service_routes import execute_service

        target = await self.target()
        if (
            context != self.context
            or project_id != self.project_id
            or dataset_id != target.collection.dataset_id
        ):
            raise HTTPException(404, "public_spatial_collection_not_found")
        return await execute_service(
            self.repository.read_public_features(
                self.context, self.project_id, self.publication_id, self.name, **kwargs
            )
        )

    async def list_features(
        self, context: Any, project_id: Any, dataset_id: Any, **kwargs: Any
    ) -> Any:
        return await self._read(context, project_id, dataset_id, **kwargs)

    async def query_features(
        self, context: Any, project_id: Any, dataset_id: Any, **kwargs: Any
    ) -> Any:
        return await self._read(context, project_id, dataset_id, **kwargs)

    async def finish(self, response: Response, target: PublicSpatialTarget) -> Response:
        if await self.target() != target:
            raise HTTPException(409, "public_spatial_collection_changed")
        response.headers.update(
            {
                "Cache-Control": "no-store",
                "Vary": "Origin, Accept",
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "no-referrer",
            }
        )
        return response


@router.get(PUBLIC + "/ogc/collections/{collection_name}/items")
async def public_spatial_items(
    organization_id: UUID,
    project_id: UUID,
    publication_id: UUID,
    collection_name: str,
    request: Request,
    repository: Annotated[SpatialServiceRepository, Depends(repository_from_request)],
    bbox: str | None = None,
    limit: int = 10,
    offset: int = 0,
) -> Any:
    from opengeo_api.spatial_service_routes import spatial_service_items

    reads = _PublicReads(repository, organization_id, project_id, publication_id, collection_name)
    target = await reads.target()
    response = await spatial_service_items(
        project_id,
        "public",
        collection_name,
        request,
        reads.session,
        cast(SpatialServiceRepository, reads),
        cast(FeatureRepository, reads),
        bbox=bbox,
        limit=limit,
        offset=offset,
    )
    return await reads.finish(response, target)


@router.get(PUBLIC + "/wfs/{collection_name}", operation_id="public_spatial_wfs_get")
@router.post(PUBLIC + "/wfs/{collection_name}", operation_id="public_spatial_wfs_post")
async def public_spatial_wfs(
    organization_id: UUID,
    project_id: UUID,
    publication_id: UUID,
    collection_name: str,
    request: Request,
    repository: Annotated[SpatialServiceRepository, Depends(repository_from_request)],
) -> Any:
    from opengeo_api import wfs_routes
    from opengeo_api.wfs import WfsRequestError, xml_request_operation

    reads = _PublicReads(repository, organization_id, project_id, publication_id, collection_name)
    target = await reads.target()
    # Explicit read lane only. Resource-ID/stored-query and transaction paths
    # remain absent; the shared parser retains XML/filter/axis/count limits.
    if request.method == "POST":
        try:
            operation = xml_request_operation(await request.body())
        except WfsRequestError as error:
            return wfs_routes._error(error)
        if request.query_params or operation != "GetFeature":
            raise HTTPException(400, "public_wfs_getfeature_required")
        response = await wfs_routes.wfs_post(
            project_id,
            target.collection.dataset_id,
            request,
            reads.session,
            cast(FeatureRepository, reads),
        )
    else:
        parameters = wfs_routes._parameters(request)
        if parameters.get("request", "").casefold() != "getfeature" or any(
            key in parameters for key in ("resourceid", "storedquery_id", "id")
        ):
            raise HTTPException(400, "public_wfs_getfeature_required")
        response = await wfs_routes.wfs_get(
            project_id,
            target.collection.dataset_id,
            request,
            reads.session,
            cast(FeatureRepository, reads),
        )
    return await reads.finish(response, target)


@router.get(PUBLIC + "/arcgis/rest/services/{collection_name}/FeatureServer/0/query/")
async def public_spatial_arcgis_query(
    organization_id: UUID,
    project_id: UUID,
    publication_id: UUID,
    collection_name: str,
    request: Request,
    repository: Annotated[SpatialServiceRepository, Depends(repository_from_request)],
) -> Any:
    from opengeo_api.spatial_service_routes import spatial_service_arcgis_feature_query

    reads = _PublicReads(repository, organization_id, project_id, publication_id, collection_name)
    target = await reads.target()
    response = await spatial_service_arcgis_feature_query(
        project_id,
        "public",
        collection_name,
        request,
        reads.session,
        cast(SpatialServiceRepository, reads),
        cast(FeatureRepository, reads),
    )
    return await reads.finish(response, target)


async def _public_map(
    reads: _PublicReads, request: Request, *, bbox: str, width: int, height: int
) -> Response:
    from opengeo_api import render_routes

    target = await reads.target()
    repository = render_routes.repository_from_request(request)
    catalog = await render_routes.execute_render(
        repository.get_public_project_map_catalog(
            reads.context, reads.project_id, target.wms_service_id
        )
    )
    profile = next(
        (
            profile
            for layer in catalog.layers
            if layer.publication.resource_id == target.collection.resource_id
            and layer.publication.name == target.wms_name
            for profile in layer.profiles
            if profile.profile_id == target.collection.default_profile_id
            and profile.version_number == target.collection.sealed_profile_version_number
        ),
        None,
    )
    if profile is None:
        raise HTTPException(404, "public_spatial_collection_not_found")
    # Native aliases keep the same exact prepared image identity as private
    # aliases, including a transparent image's absent background. A WMS parser's
    # default white BGCOLOR would otherwise select an unrelated new cache key.
    render = render_routes._map_render_request(
        profile, bbox, width, height, "EPSG:3857", "png", None, True
    )
    job = await render_routes.execute_render(
        repository.find_public_job_by_idempotency(
            reads.context,
            reads.project_id,
            target.wms_service_id,
            target.collection.resource_id,
            render.idempotency_key,
        )
    )
    if job is None or job.state in {"queued", "running"}:
        raise HTTPException(503, "public_service_image_not_prepared", headers={"Retry-After": "5"})
    if job.state != "completed" or not render_routes._map_job_matches(job, profile, render):
        raise HTTPException(409, "public_service_image_changed")
    if (
        job.output_content_type != "image/png"
        or job.output_size_bytes is None
        or not 1 <= job.output_size_bytes <= render_routes.DIRECT_MAP_MAX_BYTES
        or job.output_checksum_sha256 is None
    ):
        raise HTTPException(413, "public_service_image_exceeds_direct_limit")
    output = await render_routes.execute_render(
        repository.read_public_map_output(
            reads.context,
            reads.project_id,
            target.wms_service_id,
            target.collection.resource_id,
            job.job_id,
            render_routes.DIRECT_MAP_MAX_BYTES,
        )
    )
    if (output.content_type, output.size_bytes, output.checksum_sha256) != (
        job.output_content_type,
        job.output_size_bytes,
        job.output_checksum_sha256,
    ):
        raise HTTPException(409, "public_service_image_changed")
    return await reads.finish(Response(content=output.body, media_type=output.content_type), target)


@router.get(PUBLIC + "/xyz/{collection_name}/{z}/{x}/{y}.png")
async def public_spatial_xyz(
    organization_id: UUID,
    project_id: UUID,
    publication_id: UUID,
    collection_name: str,
    z: int,
    x: int,
    y: int,
    request: Request,
    repository: Annotated[SpatialServiceRepository, Depends(repository_from_request)],
) -> Any:
    from opengeo_api.spatial_service_routes import _known_query, web_mercator_tile_bbox

    _known_query(request, set())
    bbox = web_mercator_tile_bbox(z, y, x)
    return await _public_map(
        _PublicReads(repository, organization_id, project_id, publication_id, collection_name),
        request,
        bbox=",".join(format(value, ".15g") for value in bbox),
        width=256,
        height=256,
    )


@router.get(PUBLIC + "/arcgis/rest/services/{collection_name}/MapServer/export")
async def public_spatial_arcgis_export(
    organization_id: UUID,
    project_id: UUID,
    publication_id: UUID,
    collection_name: str,
    request: Request,
    repository: Annotated[SpatialServiceRepository, Depends(repository_from_request)],
) -> Any:
    # Reuse the exact private request parser; the adapter supplies only the public
    # target and intercepts image delivery before any private render path exists.
    from opengeo_api import spatial_service_routes as services

    parameters = services._strict_query(
        request,
        {"F", "FORMAT", "TRANSPARENT", "SIZE", "BBOX", "BBOXSR", "IMAGESR", "DPI", "LAYERS"},
        maximum_bytes=2048,
        case_insensitive=True,
    )
    # Parsing remains shared with the native private alias through an explicit
    # callback seam, never a synthetic authenticated render request.
    reads = _PublicReads(repository, organization_id, project_id, publication_id, collection_name)
    bbox, width, height = services.arcgis_map_parameters(parameters)
    return await _public_map(
        reads,
        request,
        bbox=",".join(format(value, ".15g") for value in bbox),
        width=width,
        height=height,
    )
