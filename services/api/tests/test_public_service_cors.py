from uuid import UUID

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from opengeo_api.app import create_app
from opengeo_api.config import Settings

ORIGIN = "https://maps.example.test"
PUBLIC_PATH = "/public/organizations/{}/projects/{}/services/{}/cors-probe".format(
    *(str(UUID(int=value)) for value in (1, 2, 3))
)


def client(origins: tuple[str, ...] = (ORIGIN,)) -> TestClient:
    app = create_app(Settings(env="test", public_service_cors_origins=origins))

    @app.api_route(PUBLIC_PATH, methods=["GET", "POST"])
    def probe():
        return {"published": True}

    return TestClient(app)


def test_configured_origin_reads_public_service_without_credential_grant():
    response = client().get(PUBLIC_PATH, headers={"Origin": ORIGIN})
    assert response.json() == {"published": True}
    assert response.headers["access-control-allow-origin"] == ORIGIN
    assert response.headers["vary"] == "Origin"
    assert "access-control-allow-credentials" not in response.headers


def test_public_wfs_post_preflight_allows_content_type():
    response = client().options(
        PUBLIC_PATH,
        headers={
            "Origin": ORIGIN,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
        },
    )
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == ORIGIN
    assert "access-control-allow-credentials" not in response.headers


@pytest.mark.parametrize("header", ["authorization", "x-opengeo-organization"])
def test_public_preflight_refuses_private_credentials(header):
    response = client().options(
        PUBLIC_PATH,
        headers={
            "Origin": ORIGIN,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": header,
        },
    )
    assert response.status_code == 400


def test_private_route_and_unconfigured_origin_get_no_cors_grant():
    for route, origin, origins in (
        ("/health/live", ORIGIN, (ORIGIN,)),
        (PUBLIC_PATH, "https://other.example.test", (ORIGIN,)),
        (PUBLIC_PATH, ORIGIN, ()),
    ):
        response = client(origins).get(route, headers={"Origin": origin})
        assert "access-control-allow-origin" not in response.headers


@pytest.mark.parametrize(
    "origins", [("*",), (ORIGIN, ORIGIN), (ORIGIN + "/",), ("http://maps.example.test",)]
)
def test_cors_origins_must_be_explicit_canonical_and_distinct(origins):
    with pytest.raises(ValidationError):
        Settings(env="production", public_service_cors_origins=origins)
