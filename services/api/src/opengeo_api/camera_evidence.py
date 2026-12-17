"""Bounded camera evidence in knowledge revisions, with independent media access.

This module does not fetch media or run analysis. Dataset metadata authority is
never a substitute for read authority on every referenced immutable media version.
"""

import json
import math
import re
from copy import deepcopy
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any
from uuid import UUID

from opengeo_api.authorization import AuthorizationDenied
from opengeo_api.feature_attachments import authorize_attachment_versions
from opengeo_api.tenant_database import TenantContext, TenantTransaction

if TYPE_CHECKING:
    from opengeo_api.retained_evidence import ArchiveAuthority

CAMERA_EVIDENCE_PROPERTY = "https://opengeo.tools/ns/cameraEvidence"
MAX_CAMERA_EVIDENCE_BYTES = 32_768
MAX_IMAGES = 24


class CameraEvidenceAccessDenied(RuntimeError):
    pass


def _object(value: Any, required: set[str], optional: set[str] | None = None) -> dict[str, Any]:
    if (
        not isinstance(value, dict)
        or not required <= value.keys()
        or value.keys() - required - (optional or set())
    ):
        raise ValueError("Camera evidence has missing or unsupported fields")
    return value


def _text(value: Any, maximum: int = 2048) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > maximum:
        raise ValueError("Camera evidence text is missing or too long")
    return value


def _uuid(value: Any) -> UUID:
    try:
        parsed = UUID(_text(value, 36))
    except (ValueError, AttributeError) as error:
        raise ValueError("Camera media identifiers must be canonical UUIDs") from error
    if str(parsed) != value:
        raise ValueError("Camera media identifiers must be canonical UUIDs")
    return parsed


def _array(value: Any, maximum: int = MAX_IMAGES) -> list[Any]:
    if not isinstance(value, list) or len(value) > maximum:
        raise ValueError("Camera evidence list exceeds its bound")
    return value


def _timestamp(value: Any) -> None:
    try:
        parsed = datetime.fromisoformat(_text(value, 100).replace("Z", "+00:00"))
    except ValueError as error:
        raise ValueError("Camera evidence timestamp is invalid") from error
    if parsed.tzinfo is None:
        raise ValueError("Camera evidence timestamps require a timezone")


def _bounded_json(value: Any) -> None:
    stack = [(value, 0)]
    count = 0
    while stack:
        item, depth = stack.pop()
        count += 1
        if depth > 16 or count > 3072:
            raise ValueError("Camera evidence structure exceeds its bound")
        if isinstance(item, dict):
            if any(not isinstance(key, str) for key in item):
                raise ValueError("Camera evidence keys must be strings")
            stack.extend((child, depth + 1) for child in item.values())
        elif isinstance(item, list):
            stack.extend((child, depth + 1) for child in item)
        elif isinstance(item, float):
            if not math.isfinite(item):
                raise ValueError("Camera evidence numbers must be finite")
        elif item is not None and type(item) not in {str, int, bool}:
            raise ValueError("Camera evidence must contain JSON values")
    encoded = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    if len(encoded.encode("utf-8")) > MAX_CAMERA_EVIDENCE_BYTES:
        raise ValueError("Camera evidence exceeds 32768 bytes")


def _labels(value: Any) -> None:
    for label in _array(value, 32):
        _text(label, 512)


def _input(value: Any, *, pin: bool = False) -> dict[str, Any]:
    from opengeo_api.retained_evidence import validate_archive_binding

    required = {"inventoryVersion", "mediaDatasetId", "mediaVersionId", "images"}
    if pin:
        required.add("inventorySha256")
    result = _object(value, required, {"sourceProvenance", "notice", "archiveBinding"})
    _text(result["inventoryVersion"], 128)
    if "archiveBinding" in result:
        validate_archive_binding(result["archiveBinding"])
        if result["mediaDatasetId"] is not None or result["mediaVersionId"] is not None:
            raise ValueError("Camera Archive and Dataset bindings are distinct alternatives")
    else:
        _uuid(result["mediaDatasetId"])
        _uuid(result["mediaVersionId"])
    if pin and re.fullmatch(r"[0-9a-f]{64}", _text(result["inventorySha256"], 64)) is None:
        raise ValueError("Camera inventory checksum is invalid")
    ids: set[str] = set()
    paths: set[str] = set()
    images = _array(result["images"])
    if not images:
        raise ValueError("Camera inventory must contain at least one image")
    for image in images:
        record = _object(
            image,
            {"id", "path", "sha256", "mimeType", "sizeBytes"},
            {
                "sourceSequenceId",
                "sourceLabels",
                "location",
                "effort",
                "capturedAt",
                "sourceMetadata",
                "mediaDatasetId",
                "mediaVersionId",
                "archiveBinding",
            },
        )
        if ("mediaDatasetId" in record) != ("mediaVersionId" in record):
            raise ValueError("Camera image media dataset and version must be supplied together")
        if "archiveBinding" in record:
            binding = validate_archive_binding(record["archiveBinding"])
            if (
                record.get("mediaDatasetId") is not None
                or record.get("mediaVersionId") is not None
                or record["sha256"] != binding["sha256"]
                or record["sizeBytes"] != binding["sizeBytes"]
            ):
                raise ValueError("Camera Archive image must match its exact checksum and length")
        elif "mediaDatasetId" in record:
            _uuid(record["mediaDatasetId"])
            _uuid(record["mediaVersionId"])
        identifier = _text(record["id"], 128)
        path = _text(record["path"], 240)
        if (
            identifier in ids
            or path in paths
            or path.startswith("/")
            or "\\" in path
            or any(char in path for char in ":%?#")
            or any(part in {"", ".", ".."} for part in path.split("/"))
            or any(ord(char) < 32 for char in path)
        ):
            raise ValueError("Camera image IDs and safe relative paths must be unique")
        ids.add(identifier)
        paths.add(path)
        if re.fullmatch(r"[0-9a-f]{64}", _text(record["sha256"], 64)) is None:
            raise ValueError("Camera image checksum is invalid")
        if record["mimeType"] not in {"image/jpeg", "image/png", "image/webp"}:
            raise ValueError("Unsupported camera image media type")
        if type(record["sizeBytes"]) is not int or not 1 <= record["sizeBytes"] <= 2**53 - 1:
            raise ValueError("Camera image byte length is invalid")
        if "sourceSequenceId" in record:
            _text(record["sourceSequenceId"], 128)
        if "sourceLabels" in record:
            _labels(record["sourceLabels"])
        if "capturedAt" in record and record["capturedAt"] is not None:
            _timestamp(record["capturedAt"])
        if record.get("location") is not None:
            location = _object(record["location"], {"type", "coordinates"})
            coordinates = location["coordinates"]
            if (
                location["type"] != "Point"
                or not isinstance(coordinates, list)
                or len(coordinates) != 2
                or any(type(number) not in {int, float} for number in coordinates)
                or abs(coordinates[0]) > 180
                or abs(coordinates[1]) > 90
            ):
                raise ValueError("Camera location must be a valid GeoJSON Point or null")
        if record.get("effort") is not None:
            effort = _object(record["effort"], {"value", "unit"})
            if type(effort["value"]) not in {int, float} or effort["value"] < 0:
                raise ValueError("Camera sampling effort must be nonnegative")
            _text(effort["unit"], 80)
    return result


def _image_reference(value: Any, image_ids: set[str]) -> str:
    identifier = _text(value, 128)
    if identifier not in image_ids:
        raise ValueError("Camera result references an image outside its pinned inventory")
    return identifier


def _without_checksum(pin: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in pin.items() if key != "inventorySha256"}


def _same(left: Any, right: Any) -> bool:
    # Python equality aliases bool/int/float values; retained JSON must not.
    return json.dumps(
        left, sort_keys=True, ensure_ascii=False, separators=(",", ":")
    ) == json.dumps(right, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def _semantic_key(value: Any) -> str:
    def normalize(item: Any) -> Any:
        if isinstance(item, dict):
            return {key: normalize(child) for key, child in item.items()}
        if isinstance(item, list):
            return [normalize(child) for child in item]
        if type(item) is float and item.is_integer():
            return int(item)
        return item

    return json.dumps(normalize(value), sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def validate_camera_evidence(value: Any) -> dict[str, Any]:
    _bounded_json(value)
    evidence = _object(
        value,
        {"schemaVersion", "input", "runs", "reviews", "activeRunId"},
        {"inputStates"},
    )
    if type(evidence["schemaVersion"]) is not int or evidence["schemaVersion"] != 1:
        raise ValueError("Unsupported camera evidence schema version")
    current_input = _input(evidence["input"])
    image_ids = {image["id"] for image in current_input["images"]}
    state_ids: set[str] = set()
    for state in _array(evidence.get("inputStates", [])):
        _object(state, {"imageId", "state", "reason"})
        identifier = _image_reference(state["imageId"], image_ids)
        if identifier in state_ids or state["state"] not in {
            "available",
            "unavailable",
            "not-acquired",
        }:
            raise ValueError("Camera availability state is invalid or duplicated")
        state_ids.add(identifier)
        _text(state["reason"])
    runs: dict[str, dict[str, Any]] = {}
    run_pins: set[str] = set()
    inventory_checksums: dict[str, str] = {}
    for run in _array(evidence["runs"]):
        _object(
            run,
            {
                "id",
                "inputPin",
                "recipe",
                "predictions",
                "completedImageIds",
                "failures",
                "createdAt",
            },
        )
        identifier = _text(run["id"], 128)
        if identifier in runs or re.fullmatch(r"sha256:[0-9a-f]{64}", identifier) is None:
            raise ValueError("Camera run identifiers must be unique SHA256 identifiers")
        runs[identifier] = run
        pin = _input(run["inputPin"], pin=True)
        pinned_ids = {image["id"] for image in pin["images"]}
        recipe = _object(run["recipe"], {"name", "version", "model", "modelVersion", "parameters"})
        for field in ("name", "version", "model", "modelVersion"):
            _text(recipe[field], 300)
        if not isinstance(recipe["parameters"], dict):
            raise ValueError("Camera recipe parameters must be an object")
        input_key = _semantic_key(_without_checksum(pin))
        if (
            input_key in inventory_checksums
            and inventory_checksums[input_key] != pin["inventorySha256"]
        ):
            raise ValueError("Identical camera inventories must retain the same checksum assertion")
        inventory_checksums[input_key] = pin["inventorySha256"]
        run_key = _semantic_key({"input": _without_checksum(pin), "recipe": recipe})
        if run_key in run_pins:
            raise ValueError(
                "The same camera inventory and recipe cannot be relabeled as a new run"
            )
        run_pins.add(run_key)
        _timestamp(run["createdAt"])
        predicted: set[str] = set()
        for prediction in _array(run["predictions"]):
            _object(prediction, {"imageId", "raw", "components", "importedAt"})
            image_id = _image_reference(prediction["imageId"], pinned_ids)
            if image_id in predicted or not isinstance(prediction["raw"], dict):
                raise ValueError(
                    "Camera predictions must be unique per image and retain a raw object"
                )
            predicted.add(image_id)
            image = next(image for image in pin["images"] if image["id"] == image_id)
            raw = prediction["raw"]
            if (
                raw.get("filepath") != image["path"]
                or ("imageId" in raw and raw["imageId"] != image_id)
                or ("sha256" in raw and raw["sha256"] != image["sha256"])
                or not {"prediction", "classifications", "detections"} & raw.keys()
                or raw.get("error")
                or raw.get("failures")
                or any(
                    raw.get(field) is not None and raw[field] != recipe["modelVersion"]
                    for field in ("model_version", "speciesnet_version")
                )
            ):
                raise ValueError("Camera prediction must match its exact pinned image")
            components = _object(
                prediction["components"],
                set(),
                {"detectorVersion", "classifierVersion", "ensembleVersion"},
            )
            for component in components.values():
                _text(component, 300)
            _timestamp(prediction["importedAt"])
        completed = _array(run["completedImageIds"])
        if (
            any(not isinstance(item, str) for item in completed)
            or set(completed) != predicted
            or len(completed) != len(predicted)
        ):
            raise ValueError("Camera completion must match the images with retained predictions")
        for failure in _array(run["failures"], 96):
            _object(failure, {"imageId", "reason", "createdAt"}, {"raw"})
            image_id = _image_reference(failure["imageId"], pinned_ids)
            _text(failure["reason"])
            _timestamp(failure["createdAt"])
            if "raw" in failure:
                image = next(image for image in pin["images"] if image["id"] == image_id)
                if (
                    not isinstance(failure["raw"], dict)
                    or failure["raw"].get("filepath") != image["path"]
                ):
                    raise ValueError("Camera failure must match its exact pinned image")
    active = evidence["activeRunId"]
    if active is not None and (
        not isinstance(active, str)
        or active not in runs
        or not _same(_without_checksum(runs[active]["inputPin"]), current_input)
    ):
        raise ValueError("Active camera run must match the current inventory")
    review_ids: set[str] = set()
    for review in _array(evidence["reviews"], 192):
        _object(
            review,
            {"id", "runId", "imageId", "decision", "reason", "reviewerId", "createdAt"},
            {"labels"},
        )
        identifier = _text(review["id"], 128)
        if (
            identifier in review_ids
            or not isinstance(review["runId"], str)
            or review["runId"] not in runs
        ):
            raise ValueError("Camera review identifier or run is invalid")
        review_ids.add(identifier)
        run = runs[review["runId"]]
        _image_reference(review["imageId"], {image["id"] for image in run["inputPin"]["images"]})
        if review["imageId"] not in run["completedImageIds"]:
            raise ValueError("Only completed camera predictions can be reviewed")
        if review["decision"] not in {"accept", "correct", "reject", "unresolved"}:
            raise ValueError("Camera review decision is invalid")
        _text(review["reason"])
        _uuid(review["reviewerId"])
        _timestamp(review["createdAt"])
        if "labels" in review:
            _labels(review["labels"])
        if review["decision"] == "correct" and not review.get("labels"):
            raise ValueError("A camera correction requires replacement labels")
    return evidence


def camera_evidence_from_document(document: dict[str, Any]) -> dict[str, Any] | None:
    found = None
    for level in ("normalized", "curated", "inferred"):
        for assertion in document["metadata"][level]:
            if assertion.get("property") != CAMERA_EVIDENCE_PROPERTY:
                continue
            if (
                found is not None
                or level != "normalized"
                or set(assertion) != {"subject", "property", "value", "provenance"}
                or assertion["subject"] != "resource"
                or assertion["provenance"] != "derived"
            ):
                raise ValueError("Camera evidence requires one normalized resource assertion")
            found = validate_camera_evidence(assertion["value"])
    return found


def reject_non_dataset_camera_evidence(document: dict[str, Any]) -> None:
    """Reserve the guarded property; generic descriptive stores cannot bypass it."""
    if any(
        assertion.get("property")
        in {
            CAMERA_EVIDENCE_PROPERTY,
            "https://opengeo.tools/ns/analysisEvidence",
            "https://opengeo.tools/ns/fieldMediaEvidence",
            "https://opengeo.tools/ns/retainedEvidencePackage",
        }
        for level in ("normalized", "curated", "inferred")
        for assertion in document["metadata"][level]
    ):
        raise ValueError("Camera evidence is only supported in dataset knowledge")


def prepare_camera_evidence_edit(
    candidate: dict[str, Any],
    previous: dict[str, Any],
    actor_id: UUID,
    *,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Preserve committed pins/results/events and bind every new review to its actor."""
    result = deepcopy(candidate)
    new = camera_evidence_from_document(result)
    old = camera_evidence_from_document(previous)
    if old is not None and new is None:
        raise ValueError("Camera evidence history cannot be removed")
    if new is None:
        return result
    old_runs = old["runs"] if old else []
    if len(new["runs"]) < len(old_runs):
        raise ValueError("Camera runs cannot be removed")
    for index, prior in enumerate(old_runs):
        run = new["runs"][index]
        for field in ("id", "inputPin", "recipe", "createdAt"):
            if not _same(run[field], prior[field]):
                raise ValueError("Camera source pins and recipes cannot be rewritten")
        for field in ("predictions", "failures"):
            if not _same(run[field][: len(prior[field])], prior[field]):
                raise ValueError("Camera completed results cannot be rewritten or removed")
        if not set(prior["completedImageIds"]) <= set(run["completedImageIds"]):
            raise ValueError("Camera completion cannot be removed")
    for run in new["runs"][len(old_runs) :]:
        if not _same(_without_checksum(run["inputPin"]), new["input"]):
            raise ValueError("A new camera run must pin the current inventory")
    prior_reviews = old["reviews"] if old else []
    if not _same(new["reviews"][: len(prior_reviews)], prior_reviews):
        raise ValueError("Camera review history cannot be rewritten or removed")
    timestamp = (now or datetime.now(UTC)).isoformat().replace("+00:00", "Z")
    for review in new["reviews"][len(prior_reviews) :]:
        if review["reviewerId"] != str(actor_id):
            raise ValueError("Camera reviews must identify the authenticated reviewer")
        review["createdAt"] = timestamp
    validate_camera_evidence(new)
    return result


async def authorize_camera_evidence(
    transaction: TenantTransaction,
    context: TenantContext,
    document: dict[str, Any],
    *,
    archive_authority: "ArchiveAuthority | None" = None,
) -> None:
    from opengeo_api.evidence_knowledge import authorize_knowledge_evidence

    await authorize_knowledge_evidence(
        transaction, context, document, archive_authority=archive_authority
    )


async def authorize_evidence_version_map(
    transaction: TenantTransaction, context: TenantContext, expected: dict[UUID, UUID]
) -> None:
    if not expected:
        return
    if len(expected) > 64:
        raise CameraEvidenceAccessDenied("Camera media reference count exceeds its bound")
    # Check exact version ownership, then the same independent authorization used
    # by feature attachments. No parent metadata grant enters either query.
    rows = await transaction.fetch_all(
        """SELECT id, dataset_id FROM app.dataset_versions
        WHERE organization_id = %s AND id = ANY(%s::uuid[])
          AND state::text = 'active'""",
        (context.organization_id, sorted(expected, key=str)),
    )
    if {row[0]: row[1] for row in rows} != expected:
        raise CameraEvidenceAccessDenied("Camera media is unavailable")
    try:
        await authorize_attachment_versions(transaction, context, set(expected))
    except (ValueError, AuthorizationDenied) as error:
        raise CameraEvidenceAccessDenied("Camera media is unavailable") from error
