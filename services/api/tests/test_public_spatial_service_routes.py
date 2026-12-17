"""Public handoff isolation and shared native protocol parsers; no live services."""

from dataclasses import replace
from uuid import UUID

from opengeo_api.public_spatial_services import PublicSpatialPublication, PublicSpatialTarget
from opengeo_api.spatial_services import SpatialServiceNotFound
from test_spatial_service_routes import (
    BINDING_ID,
    DATASET_ID,
    NOW,
    ORG_ID,
    PROFILE_ID,
    PROJECT_ID,
    RESOURCE_ID,
    SERVICE_ID,
    USER_ID,
    MemoryFeatureRepository,
    MemorySpatialServiceRepository,
    MemoryTileRenderRepository,
    api_client,
    create_binding,
    create_service,
    headers,
)

PUBLICATION_ID = UUID("d0000000-0000-4000-8000-000000000151")
WMS_ID = UUID("d1000000-0000-4000-8000-000000000151")
ROOT = f"/public/organizations/{ORG_ID}/projects/{PROJECT_ID}/services/{PUBLICATION_ID}"


class PublicMemoryServices(MemorySpatialServiceRepository):
    def __init__(self):
        super().__init__()
        self.active = False
        self.public = True
        self.wms_active = True
        self.features = MemoryFeatureRepository()
        self.anonymous_reads = []
        self.change_after_read = False

    async def create_publication(
        self, context, project_id, service_id, binding_id, wms_service_id, request_id
    ):
        assert context.user_id == USER_ID
        self.active = True
        return PublicSpatialPublication(
            PUBLICATION_ID,
            project_id,
            service_id,
            binding_id,
            wms_service_id,
            USER_ID,
            NOW,
            None,
            None,
        )

    async def disable_publication(
        self, context, project_id, service_id, publication_id, request_id
    ):
        assert context.user_id == USER_ID
        self.active = False
        return PublicSpatialPublication(
            PUBLICATION_ID, project_id, service_id, BINDING_ID, WMS_ID, USER_ID, NOW, USER_ID, NOW
        )

    async def resolve_public_collection(self, context, project_id, publication_id, name):
        self.anonymous_reads.append(context)
        assert context.user_id == UUID(int=0)
        if (
            context.organization_id != ORG_ID
            or project_id != PROJECT_ID
            or publication_id != PUBLICATION_ID
            or name != "roads"
            or not self.active
            or not self.public
            or not self.wms_active
            or self.binding.withdrawn_at is not None
            or self.service.disabled_at is not None
        ):
            raise SpatialServiceNotFound("public_spatial_collection")
        return PublicSpatialTarget(self.binding, WMS_ID, "roads")

    async def read_public_features(
        self, context, project_id, publication_id, collection_name, **kwargs
    ):
        await self.resolve_public_collection(context, project_id, publication_id, collection_name)
        kwargs.pop("steps", None)
        kwargs.setdefault("bbox", None)
        kwargs.setdefault("offset", 0)
        page = await self.features.list_features(context, project_id, DATASET_ID, **kwargs)
        if self.change_after_read:
            self.active = False
        return page


def public_fixture():
    repository = PublicMemoryServices()
    client = api_client(repository)
    create_service(client)
    create_binding(client)
    return client, repository


def publish(client):
    return client.post(
        f"/projects/{PROJECT_ID}/spatial-services/{SERVICE_ID}/collections/{BINDING_ID}/publications",
        headers=headers(),
        json={"wms_service_id": str(WMS_ID)},
    )


def test_public_feature_handoff_requires_deliberate_grant_and_preserves_private_auth():
    client, repository = public_fixture()
    path = ROOT + "/ogc/collections/roads/items"
    assert client.get(path).status_code == 404
    assert publish(client).status_code == 201
    response = client.get(path)
    assert response.status_code == 200
    assert response.json()["features"][0]["properties"]["name"] == "Governed access route"
    assert response.headers["cache-control"] == "no-store"
    private = f"/projects/{PROJECT_ID}/services/research-atlas/ogc/collections/roads/items"
    assert client.get(private).status_code == 401
    assert client.get(path.replace(str(ORG_ID), str(UUID(int=2)))).status_code == 404
    for attribute in ["public", "wms_active", "active"]:
        setattr(repository, attribute, False)
        assert client.get(path).status_code == 404
        setattr(repository, attribute, True)
    repository.binding = replace(repository.binding, withdrawn_at=NOW, withdrawn_by=USER_ID)
    assert client.get(path).status_code == 404


def test_public_wfs_native_getfeature_lane_refuses_mutations_and_unsafe_xml():
    client, _repository = public_fixture()
    assert publish(client).status_code == 201
    path = ROOT + "/wfs/roads"
    response = client.get(
        path,
        params={
            "SERVICE": "WFS",
            "REQUEST": "GetFeature",
            "VERSION": "1.1.0",
            "TYPENAME": "opengeo:features",
        },
    )
    assert response.status_code == 200
    assert b"Governed access route" in response.content
    xml = (
        '<wfs:GetFeature xmlns:wfs="http://www.opengis.net/wfs" version="1.1.0">'
        '<wfs:Query typeName="opengeo:features"/></wfs:GetFeature>'
    )
    assert (
        client.post(path, content=xml, headers={"Content-Type": "application/xml"}).status_code
        == 200
    )
    for xml in ['<wfs:Transaction xmlns:wfs="http://www.opengis.net/wfs"/>', "<!DOCTYPE x><x/>"]:
        assert (
            client.post(path, content=xml, headers={"Content-Type": "application/xml"}).status_code
            == 400
        )
    assert client.get(path, params={"SERVICE": "WFS", "REQUEST": "Transaction"}).status_code == 400
    assert (
        client.get(
            path,
            params={
                "SERVICE": "WFS",
                "REQUEST": "GetFeature",
                "VERSION": "2.0.0",
                "storedquery_id": "x",
            },
        ).status_code
        == 400
    )


def test_public_feature_body_is_withheld_if_grant_changes_during_read():
    client, repository = public_fixture()
    assert publish(client).status_code == 201
    repository.change_after_read = True
    response = client.get(ROOT + "/ogc/collections/roads/items")
    assert response.status_code == 404
    assert "Governed access route" not in response.text


def test_public_grant_management_requires_authentication_and_disable_blocks_reads():
    client, _repository = public_fixture()
    path = (
        f"/projects/{PROJECT_ID}/spatial-services/{SERVICE_ID}"
        f"/collections/{BINDING_ID}/publications"
    )
    assert client.post(path, json={"wms_service_id": str(WMS_ID)}).status_code == 401
    assert publish(client).status_code == 201
    disable = (
        f"/projects/{PROJECT_ID}/spatial-services/{SERVICE_ID}"
        f"/publications/{PUBLICATION_ID}/disable"
    )
    assert client.post(disable).status_code == 401
    assert client.post(disable, headers=headers()).status_code == 200
    assert client.get(ROOT + "/ogc/collections/roads/items").status_code == 404


def test_public_native_xyz_and_arcgis_use_exact_existing_prewarm_without_dispatch():
    import asyncio

    from opengeo_api.render_routes import _map_render_request
    from opengeo_api.rendering import (
        MapCollection,
        ProjectMapCatalog,
        ProjectMapLayer,
        WmsLayerPublication,
    )
    from opengeo_api.spatial_service_routes import web_mercator_tile_bbox

    class PublicRenders(MemoryTileRenderRepository):
        async def get_public_project_map_catalog(self, context, project_id, service_id):
            assert context.user_id == UUID(int=0)
            assert (context.organization_id, project_id, service_id) == (ORG_ID, PROJECT_ID, WMS_ID)
            publication = WmsLayerPublication(
                PUBLICATION_ID,
                PROJECT_ID,
                RESOURCE_ID,
                "roads",
                PROFILE_ID,
                USER_ID,
                NOW,
                None,
                None,
            )
            collection = MapCollection(
                RESOURCE_ID, "roads", "Roads", None, None, (-78, 38, -76, 40), None, None
            )
            return ProjectMapCatalog(
                "Public roads", (ProjectMapLayer(publication, collection, (self.profile,)),)
            )

        async def find_public_job_by_idempotency(
            self, context, project_id, service_id, resource_id, key
        ):
            return self.job if key == self.requests[0].idempotency_key else None

        async def read_public_map_output(
            self, context, project_id, service_id, resource_id, job_id, maximum
        ):
            return await self.read_map_output(
                context, project_id, resource_id, job_id, maximum, "public"
            )

    repository = PublicMemoryServices()
    renders = PublicRenders()
    client = api_client(repository, render_repository=renders)
    create_service(client)
    create_binding(client)
    assert publish(client).status_code == 201
    bbox = ",".join(format(value, ".15g") for value in web_mercator_tile_bbox(2, 2, 1))
    request = _map_render_request(renders.profile, bbox, 256, 256, "EPSG:3857", "png", None, True)
    asyncio.run(
        renders.request_render(None, PROJECT_ID, RESOURCE_ID, PROFILE_ID, request, "prewarm")
    )
    response = client.get(ROOT + "/xyz/roads/2/1/2.png")
    assert response.status_code == 200
    assert response.content == renders.body
    assert response.headers["cache-control"] == "no-store"
    export = ROOT + "/arcgis/rest/services/roads/MapServer/export"
    parameters = {
        "F": "image",
        "FORMAT": "PNG32",
        "TRANSPARENT": "true",
        "SIZE": "256,256",
        "BBOX": bbox,
        "BBOXSR": "3857",
        "IMAGESR": "3857",
        "LAYERS": "show:0",
    }
    response = client.get(export, params=parameters)
    assert response.status_code == 200
    assert response.content == renders.body
    assert client.get(ROOT + "/xyz/roads/2/2/2.png").status_code == 503
    assert client.get(export, params={**parameters, "size": "256,256"}).status_code == 400
    assert len(renders.requests) == 1
    repository.public = False
    assert client.get(ROOT + "/xyz/roads/2/1/2.png").status_code == 404
