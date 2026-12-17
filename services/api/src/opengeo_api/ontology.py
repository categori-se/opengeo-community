"""Versioned geospatial definitions and bounded knowledge value profiles.

The registry describes meaning. It never supplies access authority, and E&S is
an extension rather than a mandatory classification of every resource.
"""

import hashlib
import json
import re
from copy import deepcopy
from datetime import UTC, datetime
from functools import lru_cache
from pathlib import Path
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from opengeo_api.identity_contracts import SourceIdentityValue

THEME = "urn:opengeo:knowledge:es-theme"
USE = "urn:opengeo:knowledge:potential-use"
ATTRIBUTES = "urn:opengeo:knowledge:attribute-schema"
REVIEW = "urn:opengeo:knowledge:review-decision"
SOURCE_IDENTITY = "urn:opengeo:knowledge:source-identity"
Text = Annotated[str, StringConstraints(min_length=1, max_length=2048)]


@lru_cache(maxsize=1)
def registry() -> dict[str, Any]:
    document = json.loads(Path(__file__).with_name("ontology_registry.json").read_text())
    profiles: dict[str, type[BaseModel]] = {
        THEME: ConceptValue,
        USE: ConceptValue,
        ATTRIBUTES: AttributeProfile,
        REVIEW: ReviewValue,
        SOURCE_IDENTITY: SourceIdentityValue,
    }
    definitions = {}
    for model in set(profiles.values()):
        schema = model.model_json_schema()
        definitions.update(schema.pop("$defs", {}))
        definitions[model.__name__] = schema
    document["$defs"] = definitions
    document["schemaDialect"] = "https://json-schema.org/draft/2020-12/schema"
    for prop in document["properties"]:
        profile = profiles.get(prop["uri"])
        prop["valueSchema"] = {"$ref": "#/$defs/" + profile.__name__} if profile else {}
        prop["provenanceConstraints"] = {
            "machine_inferred": "inferred",
            "unknownValue": "null",
            "inferred": ["machine_inferred", "derived", "unknown"],
            "typedValidation": bool(profile),
        }
    return document  # type: ignore[no-any-return]


def concept(identifier: str, kind: str) -> dict[str, Any]:
    for item in registry()["concepts"]:
        if item["kind"] == kind and identifier in {item["id"], item["uri"], item.get("notation")}:
            return dict(item)
    raise ValueError("Unknown concept for this vocabulary and property")


class ValueModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class ConceptValue(ValueModel):
    conceptId: Text
    vocabularyVersion: Text
    qualification: Text | None = None


class Unit(ValueModel):
    code: Text
    scheme: Text | None = None
    quantity: Text | None = None


class Sentinel(ValueModel):
    sourceValue: Any
    meaning: Text


class AttributeField(ValueModel):
    fieldId: Text
    sourceName: Annotated[str, StringConstraints(min_length=1, max_length=256)]
    sourcePath: Text | None = None
    labels: dict[str, Annotated[str, StringConstraints(max_length=500)]] = Field(
        default_factory=dict, max_length=32
    )
    nativeType: Text | None
    logicalType: Literal[
        "string",
        "integer",
        "number",
        "boolean",
        "date",
        "datetime",
        "geometry",
        "object",
        "array",
        "unknown",
    ]
    definition: Text | None = None
    definitionStatus: Literal["source_defined", "curator_defined", "inferred", "unknown"]
    semanticConcept: Text | None = None
    roles: list[
        Literal[
            "identifier",
            "join_key",
            "label",
            "category",
            "measure",
            "timestamp",
            "geometry",
            "other",
        ]
    ] = Field(default_factory=list, max_length=8)
    unit: Unit | None = None
    codeListReference: Text | None = None
    nullSentinelDefinitions: list[Sentinel] = Field(default_factory=list, max_length=16)
    referencePeriod: Text | None = None
    geographicGrain: Text | None = None
    denominator: Text | None = None
    aggregation: Text | None = None
    joinCompatibility: Text | None = None
    constraintsReference: Text | None = None
    normalization: Text | None = None
    evidence: list[Text] = Field(default_factory=list, max_length=16)


class AttributeProfile(ValueModel):
    profileVersion: Literal["1.0.0"]
    sourceSchemaIdentity: Text
    retainedSchemaReference: Text | None = None
    schemaSha256: Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")] | None = None
    fields: list[AttributeField] = Field(max_length=64)
    complete: bool = True


class ReviewValue(ValueModel):
    decision: Literal["accepted", "rejected"]
    claimFingerprint: Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")]
    evidenceRevision: Text
    rationale: Text | None = None
    evidenceIdentity: list[Text] | None = Field(default=None, max_length=16)


def claim_fingerprint(assertion: dict[str, Any]) -> str:
    """Bind semantic content and evidence; omit run IDs and retrieval timestamps."""
    value = assertion["value"]
    if assertion["property"] in {THEME, USE} and isinstance(value, dict):
        term = concept(
            value["conceptId"], "theme" if assertion["property"] == THEME else "potential_use"
        )
        value = {key: item for key, item in value.items() if key != "vocabularyVersion"}
        value["conceptId"] = term["uri"]
        definition = {key: term[key] for key in ("uri", "definition", "scopeNote")}
    else:
        definition = None
    content = {
        "subject": assertion["subject"],
        "property": assertion["property"],
        "value": value,
        "evidence": sorted(assertion.get("evidence", [])),
        "definition": definition,
    }
    return hashlib.sha256(
        json.dumps(
            content, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False
        ).encode()
    ).hexdigest()


def validate_typed_assertion(assertion: dict[str, Any], level: str) -> None:
    value, prop = assertion["value"], assertion["property"]
    definition = next((item for item in registry()["properties"] if item["uri"] == prop), None)
    subject_kind = "resource" if assertion["subject"] == "resource" else "distribution"
    if (
        definition
        and definition["status"] == "active"
        and subject_kind not in definition["subjects"]
    ):
        raise ValueError("This metadata property does not permit the assertion subject")
    if value is None and assertion["provenance"] == "unknown":
        return
    if prop in {THEME, USE}:
        parsed = ConceptValue.model_validate(value)
        if parsed.vocabularyVersion != registry()["vocabularyVersion"]:
            raise ValueError("Unsupported vocabulary version")
        concept(parsed.conceptId, "theme" if prop == THEME else "potential_use")
        if prop == USE and level == "normalized":
            raise ValueError("Potential uses require inferred or curated authority")
    elif prop == ATTRIBUTES:
        profile = AttributeProfile.model_validate(value)
        identifiers = [field.fieldId for field in profile.fields]
        if len(set(identifiers)) != len(identifiers):
            raise ValueError("Attribute field identifiers must be unique within the schema")
        for field in profile.fields:
            if field.definitionStatus == "inferred" and level != "inferred":
                raise ValueError("Inferred field definitions belong in inferred knowledge")
            if field.definitionStatus == "curator_defined" and level != "curated":
                raise ValueError("Curator field definitions belong in curated knowledge")
            if level == "inferred" and field.definitionStatus not in {"inferred", "unknown"}:
                raise ValueError("Inferred profiles cannot claim provider or curator authority")
    elif prop == SOURCE_IDENTITY:
        SourceIdentityValue.model_validate(value)
        if level == "curated" and assertion["provenance"] != "curator_asserted":
            raise ValueError("Curated identity relationships require curator authority")
    elif prop == REVIEW:
        ReviewValue.model_validate(value)
        if level != "curated" or assertion["provenance"] != "curator_asserted":
            raise ValueError("Review decisions require curator authority")


def effective_claims(document: dict[str, Any]) -> list[dict[str, Any]]:
    """A rebuildable view; source and inference history remain untouched."""
    result = []
    effective_topics: set[tuple[str, str, str]] = set()
    for level in ("curated", "normalized", "inferred"):
        items = document["metadata"][level]
        for item in reversed(items) if level == "curated" else items:
            if item["property"] == REVIEW:
                continue
            fingerprint = claim_fingerprint(item)
            if level == "inferred" and review_decision(document, item) == "rejected":
                continue
            if item["property"] in {THEME, USE} and item["value"] is not None:
                term = concept(
                    item["value"]["conceptId"],
                    "theme" if item["property"] == THEME else "potential_use",
                )
                key = (item["subject"], item["property"], term["uri"])
                if key in effective_topics:
                    continue
                effective_topics.add(key)
            result.append({**item, "tier": level, "fingerprint": fingerprint})
    return result


def prepare_reviews(
    candidate: dict[str, Any],
    previous: dict[str, Any],
    actor: str,
) -> dict[str, Any]:
    """Bind new curator decisions to actual suggestions and stamp their author."""
    previous_decisions = previous["metadata"]["curated"]
    suggestions = {
        claim_fingerprint(item): item
        for document in (previous, candidate)
        for item in document["metadata"]["inferred"]
        if item["property"] in {THEME, USE, ATTRIBUTES, SOURCE_IDENTITY}
    }
    accepted = []
    for item in candidate["metadata"]["curated"]:
        if item["property"] == SOURCE_IDENTITY and item not in previous_decisions:
            item["agent"] = actor
            item["timestamp"] = datetime.now(UTC).isoformat()
            item["method"] = "curator_identity_relationship"
    for item in candidate["metadata"]["curated"]:
        if item["property"] != REVIEW or item in previous_decisions:
            continue
        target = suggestions.get(item["value"]["claimFingerprint"])
        if target is None:
            raise ValueError("Review decision must identify a recorded suggestion")
        item["evidence"] = list(target.get("evidence", []))
        item["value"]["evidenceIdentity"] = [
            evidence_identity(candidate, identity) for identity in item["evidence"]
        ]
        item["agent"] = actor
        item["timestamp"] = datetime.now(UTC).isoformat()
        if item["value"]["decision"] == "accepted":
            assertion = {
                **target,
                "provenance": "curator_asserted",
                "agent": actor,
                "timestamp": item["timestamp"],
            }
            assertion.pop("confidence", None)
            assertion["method"] = "curator_review"
            if assertion["property"] == ATTRIBUTES:
                assertion = json.loads(json.dumps(assertion))
                for field in assertion["value"]["fields"]:
                    if field["definitionStatus"] == "inferred":
                        field["definitionStatus"] = "curator_defined"
            accepted.append(assertion)
    candidate["metadata"]["curated"].extend(accepted)
    return candidate


_DISCOVERY_EVIDENCE = re.compile(
    r"^urn:opengeo:discovery:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}:sha256:([a-f0-9]{64})$"
)


def evidence_identity(document: dict[str, Any], identifier: str) -> str:
    for source in document["metadata"]["source"]:
        if source["id"] != identifier:
            continue
        if isinstance(source.get("content"), str):
            digest = hashlib.sha256(source["content"].encode()).hexdigest()
            claimed = _DISCOVERY_EVIDENCE.fullmatch(identifier)
            if claimed and claimed[1] != digest:
                return identifier
            return "urn:sha256:" + digest
        retained = source.get("retainedResponse", {})
        claimed = _DISCOVERY_EVIDENCE.fullmatch(identifier)
        if claimed and retained.get("sha256") == claimed[1]:
            return "urn:sha256:" + claimed[1]
    return identifier


def review_decision(document: dict[str, Any], assertion: dict[str, Any]) -> str | None:
    """Apply a retained decision only when its exact v1 fingerprint can be proved.

    Keep wire fingerprints and old decisions unchanged. A fresh discovery UUID
    can replace the old UUID only when the retained SHA-256 evidence is identical.
    """
    fingerprint = claim_fingerprint(assertion)
    evidence = assertion.get("evidence", [])
    stable = sorted(evidence_identity(document, item) for item in evidence)
    for review in reversed(document["metadata"]["curated"]):
        if review["property"] != REVIEW or not isinstance(review["value"], dict):
            continue
        value = review["value"]
        proof = value.get("evidenceIdentity")
        if value["claimFingerprint"] == fingerprint:
            if proof is None or sorted(proof) == stable:
                return str(value["decision"])
            continue
        bases = [review.get("evidence", [])]
        # Older hand-authored decisions may omit evidence. A retained source ID
        # still proves a single-source fingerprint without guessing combinations.
        if not bases[0] and len(evidence) == 1:
            bases += [
                [source["id"]]
                for source in document["metadata"]["source"]
                if evidence_identity(document, source["id"]) == stable[0]
            ]
        for basis in bases:
            identities = (
                proof
                if proof is not None
                else [evidence_identity(document, item) for item in basis]
            )
            if not basis or len(basis) != len(identities) or sorted(identities) != stable:
                continue
            mapping = {}
            for current in evidence:
                matches = [
                    old
                    for old, identity in zip(basis, identities, strict=True)
                    if identity == evidence_identity(document, current)
                ]
                if len(matches) == 1:
                    mapping[current] = matches[0]
            rebound = deepcopy(assertion)
            rebound["evidence"] = basis
            if rebound["property"] == ATTRIBUTES and isinstance(rebound["value"], dict):
                profile = rebound["value"]
                identity = profile.get("sourceSchemaIdentity")
                if identity in mapping:
                    profile["sourceSchemaIdentity"] = mapping[identity]
                for field in profile.get("fields", []):
                    if "evidence" in field:
                        field["evidence"] = [mapping.get(item, item) for item in field["evidence"]]
            if claim_fingerprint(rebound) == value["claimFingerprint"]:
                return str(value["decision"])
    return None


def suggestion_reviews(document: dict[str, Any]) -> list[dict[str, Any]]:
    result = []
    for index, item in enumerate(document["metadata"]["inferred"]):
        if (
            item["property"] in {THEME, USE, ATTRIBUTES, SOURCE_IDENTITY}
            and item["value"] is not None
        ):
            decision = review_decision(document, item)
            if decision:
                result.append({"index": index, "decision": decision})
    return result
