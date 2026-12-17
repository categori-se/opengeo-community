from typing import Any

from test_external_source_routes import (
    DATASET_ID,
    ORG_ID,
    FakeSourceRepository,
    api_client,
    headers,
)


class CanonicalFixture:
    def __init__(self):
        self.calls = []

    async def search(self, context, **filters):
        self.calls.append((context, filters))
        return {
            "schemaVersion": "opengeo.catalog-search.1.0.0",
            "accountId": str(ORG_ID),
            "results": [],
            "facets": [],
            "totalDatasets": 0,
            "nextOffset": None,
        }

    async def save_layer(self, context, dataset_id, definition, expected_revision, **options):
        self.calls.append((context, dataset_id, definition, expected_revision, options))
        return {
            "layerId": "30000000-0000-5000-a000-000000000001",
            "datasetId": str(dataset_id),
            "revision": expected_revision + 1,
            "definition": definition,
        }


def client_and_repository():
    client = api_client(FakeSourceRepository())
    fixture = CanonicalFixture()
    client.app.state.canonical_resource_repository = fixture
    return client, fixture


def test_ontology_is_public_and_new_search_remains_account_scoped():
    client, fixture = client_and_repository()
    ontology = client.get("/ontology")
    assert ontology.status_code == 200
    assert len(ontology.json()["concepts"]) == 67
    assert client.get("/catalog/search").status_code == 401
    response = client.get(
        "/catalog/search?themes=biodiversity&reviewed_only=true", headers=headers()
    )
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert fixture.calls[0][0].organization_id == ORG_ID
    assert fixture.calls[0][1]["themes"] == ("biodiversity",)
    assert fixture.calls[0][1]["reviewed_only"] is True


def test_layer_write_contract_requires_exact_editions_and_rejects_credential_options():
    client, fixture = client_and_repository()
    payload: dict[str, Any] = {
        "datasetId": str(DATASET_ID),
        "expectedRevision": 0,
        "definition": {"title": "Reusable roads", "dataMode": "live_unpinned", "presentation": {}},
    }
    response = client.post("/layers", headers=headers(), json=payload)
    assert response.status_code == 201
    assert response.json()["datasetId"] == str(DATASET_ID)
    assert response.headers["cache-control"] == "no-store"
    assert len(fixture.calls) == 1
    payload["definition"]["dataMode"] = "retained"
    assert client.post("/layers", headers=headers(), json=payload).status_code == 422
    payload["definition"].update(
        dataMode="live_unpinned", presentation={"sourceUrl": "https://elsewhere.test/"}
    )
    assert client.post("/layers", headers=headers(), json=payload).status_code == 422
    assert len(fixture.calls) == 1
