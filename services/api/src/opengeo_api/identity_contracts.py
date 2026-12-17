"""Qualified geospatial identities and explicit curator relationships."""

import ipaddress
import json
import re
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

from opengeo_api.source_identity import credential_query, credential_selectors

Text = Annotated[str, StringConstraints(min_length=1, max_length=2048)]
Identifier = Annotated[str, StringConstraints(min_length=1, max_length=200)]
UUIDText = Annotated[
    str, StringConstraints(pattern=r"^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$")
]


def public_identity_url(value: str) -> str:
    parsed = urlsplit(value)
    host = parsed.hostname or ""
    if (
        parsed.scheme != "https"
        or not host
        or parsed.username
        or parsed.password
        or parsed.fragment
        or parsed.port not in {None, 443}
        or credential_query(parsed.query)
        or any(ord(char) < 33 or ord(char) == 127 for char in value)
        or "\\" in value
        or host.lower() in {"localhost", "localhost.localdomain"}
        or host.lower().endswith((".local", ".internal", ".localhost", ".home.arpa"))
        or any(
            not re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", part)
            for part in host.rstrip(".").split(".")
        )
    ):
        raise ValueError("Identity endpoints must be credential-free public HTTPS references")
    try:
        ipaddress.ip_address(host)
    except ValueError:
        return value
    raise ValueError("Identity endpoints must use a DNS name")


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class EditionIdentifier(Contract):
    scheme: Text
    identifier: Text

    @field_validator("scheme")
    @classmethod
    def absolute_scheme(cls, value: str) -> str:
        parsed = urlsplit(value)
        if parsed.username or parsed.password or credential_query(parsed.query):
            raise ValueError("Edition schemes must not contain credentials")
        if parsed.scheme not in {"https", "http", "urn"} or any(c.isspace() for c in value):
            raise ValueError("Edition identifier scheme must be an absolute URI")
        return value


class EndpointIdentity(Contract):
    kind: Literal["endpoint"]
    protocol: Literal[
        "xyz", "wms", "wfs", "arcgis", "cog", "geojson", "pmtiles", "imageserver", "mapserver"
    ]
    url: Text
    configuration: dict[str, Any] = Field(default_factory=dict)
    _url = field_validator("url")(public_identity_url)

    @field_validator("configuration")
    @classmethod
    def bounded_selectors(cls, value: dict[str, Any]) -> dict[str, Any]:
        if credential_selectors(value):
            raise ValueError("Identity selectors must not contain credential fields")
        if len(json.dumps(value, allow_nan=False).encode()) > 8192:
            raise ValueError("Identity selectors exceed 8192 bytes")
        return value

    def spec(self) -> tuple[str, str, dict[str, Any]]:
        return self.protocol, self.url, self.configuration


class StacAssetIdentity(Contract):
    kind: Literal["stac_asset"]
    catalog: Text
    collection: Identifier | None
    item: Identifier
    asset: Identifier
    edition: EditionIdentifier | None = None
    _catalog = field_validator("catalog")(public_identity_url)

    def spec(self) -> tuple[str, str, dict[str, Any]]:
        return (
            "stac_asset",
            self.catalog,
            {
                "collection": self.collection,
                "item": self.item,
                "asset": self.asset,
                "edition": self.edition.model_dump() if self.edition else None,
            },
        )


class PublisherDatasetIdentity(Contract):
    kind: Literal["publisher_dataset"]
    publisher: Text
    identifier: Text
    edition: EditionIdentifier | None = None
    _publisher = field_validator("publisher")(public_identity_url)

    def spec(self) -> tuple[str, str, dict[str, Any]]:
        return (
            "publisher_dataset",
            self.publisher,
            {
                "identifier": self.identifier,
                "edition": self.edition.model_dump() if self.edition else None,
            },
        )


IdentitySelector = Annotated[
    EndpointIdentity | StacAssetIdentity | PublisherDatasetIdentity, Field(discriminator="kind")
]


class SourceIdentityValue(Contract):
    profileVersion: Literal["1.0.0"]
    relation: Literal["equivalent_source", "mirror", "identifier", "edition_reference"]
    selector: IdentitySelector
    sourceRevision: int | None = Field(default=None, ge=1)
    datasetVersionId: UUIDText | None = None
    upstreamEdition: EditionIdentifier | None = None
    service: Text | None = None
    qualification: Text | None = None

    @field_validator("service")
    @classmethod
    def service_reference(cls, value: str | None) -> str | None:
        return public_identity_url(value) if value is not None else None
