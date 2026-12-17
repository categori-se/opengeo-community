"""Shared request/output schemas for Studio, CLI, MCP and provider tools."""

import json
import re
from datetime import date
from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator, model_validator

DEFAULT_MODEL = "gpt-6.1-terra"
PROMPT_VERSION = "opengeo-assistant/1"
MAX_PROVIDER_BYTES = 1_048_576
MAX_INPUT_BYTES = 32_768
Text = Annotated[str, Field(min_length=1, max_length=4_000)]
Title = Annotated[str, Field(min_length=1, max_length=200)]
Topic = Literal[
    "physical_environment",
    "climate_water",
    "biodiversity",
    "communities",
    "land_livelihoods",
    "health_services",
    "cultural_heritage",
    "access_mobility",
]


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class ProviderLimits(Contract):
    max_model_calls: int = Field(default=3, ge=1, le=4, strict=True)
    max_tool_calls: int = Field(default=4, ge=0, le=8, strict=True)
    max_output_tokens: int = Field(default=2_048, ge=256, le=4_096, strict=True)
    max_runs_per_day: int = Field(default=30, ge=1, le=500, strict=True)
    timeout_seconds: int = Field(default=60, ge=10, le=90, strict=True)


class ConnectionSettings(Contract):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    provider: Literal["openai"] = "openai"
    model: str = Field(
        default=DEFAULT_MODEL, min_length=1, max_length=100, pattern=r"^[a-zA-Z0-9][a-zA-Z0-9._-]*$"
    )
    reasoning_effort: Literal["none", "low", "medium", "high"] | None = "low"
    enabled: bool = True
    limits: ProviderLimits = Field(default_factory=ProviderLimits)

    @field_validator("model")
    @classmethod
    def model_is_not_a_credential(cls, value: str) -> str:
        if value.startswith("sk-"):
            raise ValueError("Supply credentials in the protected API key field")
        return value


class ConnectionUpdate(Contract):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    expected_revision: int = Field(ge=0, strict=True)
    settings: ConnectionSettings = Field(default_factory=ConnectionSettings)
    api_key: SecretStr | None = Field(default=None, repr=False)

    @field_validator("api_key")
    @classmethod
    def key_is_not_a_url_or_bearer_token(cls, value: SecretStr | None) -> SecretStr | None:
        if (
            value is not None
            and re.fullmatch(r"sk-[A-Za-z0-9_-]{16,1020}", value.get_secret_value()) is None
        ):
            raise ValueError("Supply an OpenAI API key in the protected key field")
        return value


class StudyArea(Contract):
    name: Title
    bbox: list[float] = Field(min_length=4, max_length=4)

    @field_validator("bbox")
    @classmethod
    def ordered_geographic_bounds(cls, value: list[float]) -> list[float]:
        west, south, east, north = value
        if not -180 <= west < east <= 180 or not -90 <= south < north <= 90:
            raise ValueError("Use ordered WGS84 west,south,east,north bounds")
        return value


class BaselineScope(Contract):
    area: StudyArea
    period_start: date
    period_end: date
    sector: Title
    topics: list[Topic] = Field(min_length=1, max_length=8)
    dataset_ids: list[UUID] = Field(default_factory=list, max_length=12)

    @model_validator(mode="after")
    def distinct_sources_and_dates(self) -> "BaselineScope":
        if self.period_start > self.period_end:
            raise ValueError("Baseline start must precede its end")
        if len(set(self.topics)) != len(self.topics) or len(set(self.dataset_ids)) != len(
            self.dataset_ids
        ):
            raise ValueError("Select each topic and source once")
        return self


class AssistanceRequest(Contract):
    request_id: UUID
    access_container_id: UUID
    composition_id: UUID | None = None
    previous_run_id: UUID | None = None
    kind: Literal["map_chat", "esia_baseline"] = "map_chat"
    message: Text
    allow_external_processing: Literal[True]
    baseline: BaselineScope | None = None

    @field_validator("allow_external_processing", mode="before")
    @classmethod
    def explicit_boolean_consent(cls, value: Any) -> bool:
        if value is not True:
            raise ValueError("Explicit external-processing consent is required")
        return True

    @model_validator(mode="after")
    def baseline_has_scope(self) -> "AssistanceRequest":
        if (self.kind == "esia_baseline") != (self.baseline is not None):
            raise ValueError("A baseline request needs its study area,period,topics and sources")
        return self


class Camera(Contract):
    center: list[float] = Field(min_length=2, max_length=2)
    zoom: float = Field(ge=0, le=22)

    @field_validator("center")
    @classmethod
    def geographic_center(cls, value: list[float]) -> list[float]:
        if not -180 <= value[0] <= 180 or not -90 <= value[1] <= 90:
            raise ValueError("Invalid map center")
        return value


class LayerEdit(Contract):
    layer_id: str = Field(min_length=1, max_length=200)
    visible: bool | None = None
    color: str | None = Field(default=None, pattern=r"^#[0-9a-fA-F]{6}$")
    opacity: float | None = Field(default=None, ge=0, le=1)


class MapProposal(Contract):
    title: Title
    add_dataset_ids: list[UUID] = Field(default_factory=list, max_length=16)
    layer_edits: list[LayerEdit] = Field(default_factory=list, max_length=20)
    camera: Camera | None = None

    @model_validator(mode="after")
    def no_duplicate_edits(self) -> "MapProposal":
        if len(set(self.add_dataset_ids)) != len(self.add_dataset_ids):
            raise ValueError("Duplicate proposed Dataset")
        if len({edit.layer_id for edit in self.layer_edits}) != len(self.layer_edits):
            raise ValueError("Duplicate proposed Layer edit")
        return self


class Citation(Contract):
    source_id: str = Field(min_length=1, max_length=200)
    quote: str = Field(min_length=1, max_length=1_200)


class BaselineSection(Contract):
    topic: Topic
    text: str = Field(min_length=1, max_length=1_400)
    status: Literal["draft", "insufficient_evidence"]
    citations: list[Citation] = Field(default_factory=list, max_length=4)
    gaps: list[Annotated[str, Field(min_length=1, max_length=400)]] = Field(
        default_factory=list, max_length=6
    )

    @model_validator(mode="after")
    def support_or_abstain(self) -> "BaselineSection":
        if self.status == "draft" and not self.citations:
            raise ValueError("A factual draft section requires source citations")
        if self.status == "insufficient_evidence" and not self.gaps:
            raise ValueError("Identify what evidence is missing")
        return self


class BaselineDraft(Contract):
    title: Title
    summary: str = Field(min_length=1, max_length=1_000)
    sections: list[BaselineSection] = Field(min_length=1, max_length=8)


class AssistantAnswer(Contract):
    answer: Text
    map_proposal: MapProposal | None = None
    baseline: BaselineDraft | None = None


def strict_tool_schema(model: type[BaseModel]) -> dict[str, Any]:
    """Make optional fields explicit (nullable where declared),not extra authority."""

    def visit(value: Any) -> None:
        if isinstance(value, dict):
            value.pop("default", None)
            value.pop("title", None)
            if value.get("type") == "object":
                value["additionalProperties"] = False
                value["required"] = list(value.get("properties", {}))
            for key, child in list(value.items()):
                if key in ("properties", "$defs"):
                    for definition in child.values():
                        visit(definition)
                else:
                    visit(child)
        elif isinstance(value, list):
            for child in value:
                visit(child)

    schema = model.model_json_schema()
    visit(schema)
    return schema


def validate_answer(
    value: Any,
    request: AssistanceRequest,
    *,
    datasets: set[UUID],
    layer_ids: set[str],
    evidence: dict[str, str],
) -> AssistantAnswer:
    """Model IDs and quotes are claims;only server-selected evidence can support them."""
    answer = AssistantAnswer.model_validate(value)
    if answer.map_proposal:
        if not set(answer.map_proposal.add_dataset_ids) <= datasets:
            raise ValueError("Proposed Dataset was not read in this authorized request")
        if any(edit.layer_id not in layer_ids for edit in answer.map_proposal.layer_edits):
            raise ValueError("Proposed Layer is not in the selected Project")
    if request.kind == "esia_baseline":
        if answer.map_proposal is not None:
            raise ValueError("A baseline request cannot silently change a map")
        if answer.baseline is None or request.baseline is None:
            raise ValueError("The provider did not return a baseline draft")
        topics = [section.topic for section in answer.baseline.sections]
        if len(set(topics)) != len(topics) or set(topics) != set(request.baseline.topics):
            raise ValueError("Baseline sections do not match the requested topics")
    elif answer.baseline is not None:
        raise ValueError("A chat cannot silently create a baseline")
    if answer.baseline:
        for section in answer.baseline.sections:
            for citation in section.citations:
                if (
                    citation.source_id not in evidence
                    or citation.quote not in evidence[citation.source_id]
                ):
                    raise ValueError("Citation is not an exact authorized source passage")
    if len(json.dumps(answer.model_dump(mode="json"), ensure_ascii=False).encode()) > 14_000:
        raise ValueError("Draft exceeds the bounded document size")
    return answer
