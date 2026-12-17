"""Finite deterministic intake; input text supplies data, never capabilities."""

import json
import re
from typing import Annotated, Literal, Self
from urllib.parse import parse_qsl, urlsplit
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from opengeo_api.data_preservation_routes import CreateSourceCaptureRequest
from opengeo_api.external_source_routes import CreateExternalSourceRequest
from opengeo_api.source_discovery import SourceDiscoverySpec

Identifier = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_.:/-]{1,160}$")]
Text = Annotated[str, StringConstraints(min_length=1, max_length=8192)]
_SECRET = re.compile(
    r"(?:api[-_]?key|access[-_]?token|authorization|password|secret|signature)", re.I
)


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class IntakeInspection(Contract):
    source_type: Literal["arcgis", "wfs"]
    kind: Literal["catalog", "collection"] = "collection"
    service_url: Annotated[str, StringConstraints(min_length=9, max_length=2048)]
    collection_ref: Annotated[str, StringConstraints(min_length=1, max_length=200)] | None = None

    @model_validator(mode="after")
    def valid_spec(self) -> Self:
        SourceDiscoverySpec(self.source_type, self.kind, self.service_url, self.collection_ref)
        return self


class IntakeCapture(Contract):
    """An explicit, already accepted estimate, or an exact prior child job."""

    source_revision: int = Field(ge=1, le=2147483647, strict=True)
    prior_job_id: UUID | None = None
    request: CreateSourceCaptureRequest | None = None

    @model_validator(mode="after")
    def one_operation(self) -> Self:
        if (self.request is None) == (self.prior_job_id is None):
            raise ValueError("Supply an accepted estimate or an existing capture job")
        return self


class IntakeSeed(Contract):
    register_id: Identifier
    input_id: Identifier
    original: Text
    registration: CreateExternalSourceRequest | None = None
    inspection: IntakeInspection | None = None
    dataset_id: UUID | None = None
    capture: IntakeCapture | None = None

    @model_validator(mode="after")
    def selectors(self) -> Self:
        if self.dataset_id and (self.registration or self.inspection):
            raise ValueError("Choose an existing Dataset or a source definition")
        if self.registration and self.inspection:
            raise ValueError("Choose a source definition or inspection")
        # Reject obvious credentials before retaining original input or source URLs.
        # No source URL is fetched here; the existing workers own network validation.
        for value in re.findall(r"https?://[^\s\"<>]+", self.model_dump_json()):
            parsed = urlsplit(value.rstrip(",}"))
            if (
                parsed.username
                or parsed.password
                or any(
                    _SECRET.search(key) or key.lower() in {"token", "key", "sig"}
                    for key, _ in parse_qsl(parsed.query)
                )
            ):
                raise ValueError("Intake inputs must not contain URL credentials")
        return self


class IntakeLimits(Contract):
    operations: int = Field(default=200, ge=1, le=400, strict=True)
    worker_seconds: int = Field(default=300, ge=60, le=600, strict=True)
    provider_requests: int = Field(default=150, ge=0, le=600, strict=True)
    provider_bytes: int = Field(default=314572800, ge=0, le=1073741824, strict=True)


class SourceIntakeRequest(Contract):
    workflow_kind: Literal["source_intake"] = "source_intake"
    request_id: UUID
    access_container_id: UUID
    action: Literal["inspect", "register_references", "register_with_capture"] = (
        "register_references"
    )
    seeds: list[IntakeSeed] = Field(min_length=1, max_length=50)
    limits: IntakeLimits = Field(default_factory=IntakeLimits)

    @model_validator(mode="after")
    def finite_inventory(self) -> Self:
        keys = [(seed.register_id, seed.input_id) for seed in self.seeds]
        if len(set(keys)) != len(keys):
            raise ValueError("Input IDs must be unique within each register")
        if self.action != "register_with_capture" and any(seed.capture for seed in self.seeds):
            raise ValueError("Capture requires register_with_capture action")
        if len(json.dumps(self.model_dump(mode="json"), allow_nan=False).encode()) > 65536:
            raise ValueError("Intake request exceeds 65536 bytes")
        return self


def initial_result(request: SourceIntakeRequest) -> dict[str, object]:
    return {
        "schema_version": "opengeo.source-intake-result.1",
        "complete": False,
        "items": [
            {
                "register_id": seed.register_id,
                "input_id": seed.input_id,
                # A tuple avoids delimiter collisions between register and row IDs.
                "input_identity": [str(request.request_id), seed.register_id, seed.input_id],
                "state": "pending",
            }
            for seed in request.seeds
        ],
    }
