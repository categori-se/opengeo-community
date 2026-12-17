"""Additive resource contracts; legacy Dataset and map URLs remain valid."""

import json
from typing import Annotated, Any, Literal, cast
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from opengeo_api.auth_models import AuthSession
from opengeo_api.auth_routes import current_session
from opengeo_api.canonical_resources import CanonicalResourceRepository
from opengeo_api.ingestion_routes import execute_ingestion, tenant_context
from opengeo_api.map_definitions import validate_map_style_reference
from opengeo_api.map_filters import validate_map_filter
from opengeo_api.ontology import (
    ATTRIBUTES,
    REVIEW,
    SOURCE_IDENTITY,
    THEME,
    USE,
    claim_fingerprint,
    registry,
)

router = APIRouter(tags=["canonical resources"])
Session = Annotated[AuthSession, Depends(current_session)]
Text = Annotated[str, StringConstraints(min_length=1, max_length=2048)]


class LayerDefinition(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    schemaVersion: Literal["opengeo.layer.1.0.0"] = "opengeo.layer.1.0.0"
    title: Annotated[str, StringConstraints(min_length=1, max_length=300)]
    dataMode: Literal["live_unpinned", "retained"] = "live_unpinned"
    datasetVersionId: UUID | None = None
    # Existing renderer validation remains the execution boundary for these
    # declarative presentation values; saving a Layer never executes a filter.
    presentation: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def validate_edition(self) -> "LayerDefinition":
        if (self.dataMode == "retained") != (self.datasetVersionId is not None):
            raise ValueError("Retained Layers require an exact Dataset version")
        if len(json.dumps(self.model_dump(mode="json"), allow_nan=False).encode()) > 49152:
            raise ValueError("Layer definition exceeds 49152 bytes")
        if set(self.presentation) - {
            "style",
            "labels",
            "filter",
            "opacity",
            "visible",
            "styleReference",
        }:
            raise ValueError("Unsupported Layer presentation option")
        if "filter" in self.presentation:
            validate_map_filter(self.presentation["filter"])
        if "styleReference" in self.presentation:
            validate_map_style_reference(self.presentation["styleReference"])
        if "visible" in self.presentation and type(self.presentation["visible"]) is not bool:
            raise ValueError("Layer visibility must be boolean")
        if "opacity" in self.presentation and (
            type(self.presentation["opacity"]) not in {int, float}
            or not 0 <= self.presentation["opacity"] <= 1
        ):
            raise ValueError("Layer opacity must be between zero and one")
        for key in ("style", "labels"):
            if key in self.presentation and not isinstance(self.presentation[key], dict):
                raise ValueError("Layer presentation rules must be objects")
        return self


class LayerDraft(BaseModel):
    model_config = ConfigDict(extra="forbid")
    datasetId: UUID
    expectedRevision: int = Field(strict=True, ge=0, le=2147483646)
    distributionId: Text | None = None
    definition: LayerDefinition


class ReviewDraft(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expectedVersion: int = Field(strict=True, ge=0, le=2147483646)
    inferredIndex: int = Field(strict=True, ge=0, le=63)
    decision: Literal["accepted", "rejected"]
    rationale: Text | None = None


def repository(request: Request, response: Response) -> CanonicalResourceRepository:
    response.headers["Cache-Control"] = "no-store"
    return cast(CanonicalResourceRepository, request.app.state.canonical_resource_repository)


Repository = Annotated[CanonicalResourceRepository, Depends(repository)]


@router.get("/ontology")
async def ontology(response: Response) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-cache"
    return registry()


@router.get("/datasets/{dataset_id}/layers")
async def dataset_layers(
    dataset_id: UUID, session: Session, repo: Repository
) -> list[dict[str, Any]]:
    return await execute_ingestion(repo.layers(tenant_context(session), dataset_id))


@router.get("/layers/{layer_id}")
async def read_layer(layer_id: UUID, session: Session, repo: Repository) -> dict[str, Any]:
    return await execute_ingestion(repo.read_layer(tenant_context(session), layer_id))


@router.post("/layers", status_code=201)
async def create_layer(draft: LayerDraft, session: Session, repo: Repository) -> dict[str, Any]:
    if draft.expectedRevision != 0:
        raise HTTPException(status_code=409, detail="layer_revision_conflict")
    return await execute_ingestion(
        repo.save_layer(
            tenant_context(session),
            draft.datasetId,
            draft.definition.model_dump(mode="json"),
            0,
            distribution_id=draft.distributionId,
        )
    )


@router.put("/layers/{layer_id}")
async def update_layer(
    layer_id: UUID, draft: LayerDraft, session: Session, repo: Repository
) -> dict[str, Any]:
    return await execute_ingestion(
        repo.save_layer(
            tenant_context(session),
            draft.datasetId,
            draft.definition.model_dump(mode="json"),
            draft.expectedRevision,
            layer_id=layer_id,
            distribution_id=draft.distributionId,
        )
    )


@router.post("/datasets/{dataset_id}/catalog-index")
async def rebuild_index(dataset_id: UUID, session: Session, repo: Repository) -> dict[str, Any]:
    return await execute_ingestion(repo.rebuild(tenant_context(session), dataset_id))


@router.post("/datasets/{dataset_id}/knowledge-reviews")
async def review_knowledge(
    dataset_id: UUID,
    draft: ReviewDraft,
    session: Session,
    repo: Repository,
) -> dict[str, Any]:
    context = tenant_context(session)
    record = await execute_ingestion(repo.ingestion.get_dataset_knowledge(context, dataset_id))
    if record["version"] != draft.expectedVersion:
        raise HTTPException(status_code=409, detail="metadata_version_conflict")
    document = record["document"]
    suggestions = document["metadata"]["inferred"]
    if draft.inferredIndex >= len(suggestions):
        raise HTTPException(status_code=422, detail="metadata_suggestion_invalid")
    target = suggestions[draft.inferredIndex]
    if (
        target["property"] not in {THEME, USE, ATTRIBUTES, SOURCE_IDENTITY}
        or target["value"] is None
    ):
        raise HTTPException(status_code=422, detail="metadata_suggestion_invalid")
    document["metadata"]["curated"].append(
        {
            "subject": target["subject"],
            "property": REVIEW,
            "provenance": "curator_asserted",
            "value": {
                "decision": draft.decision,
                "claimFingerprint": claim_fingerprint(target),
                "evidenceRevision": str(record["version"]),
                "rationale": draft.rationale,
            },
            "evidence": target.get("evidence", []),
        }
    )
    return await execute_ingestion(
        repo.ingestion.save_dataset_knowledge(
            context,
            dataset_id,
            document,
            draft.expectedVersion,
        )
    )


@router.get("/catalog/search")
async def search(
    session: Session,
    repo: Repository,
    query: str = Query(default="", max_length=200),
    themes: Annotated[tuple[Text, ...], Query(max_length=32)] = (),
    uses: Annotated[tuple[Text, ...], Query(max_length=16)] = (),
    provider: str = Query(default="", max_length=200),
    reviewed_only: bool = False,
    limit: int = Query(default=25, ge=1, le=100),
    offset: int = Query(default=0, ge=0, le=100000),
) -> dict[str, Any]:
    try:
        return await execute_ingestion(
            repo.search(
                tenant_context(session),
                query=query,
                themes=tuple(themes),
                uses=tuple(uses),
                provider=provider,
                reviewed_only=reviewed_only,
                limit=limit,
                offset=offset,
            )
        )
    except ValueError as error:
        raise HTTPException(status_code=422, detail="catalog_concept_invalid") from error
