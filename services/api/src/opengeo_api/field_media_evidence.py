"""Immutable field media references and separately attributed observation events."""

from copy import deepcopy
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

from opengeo_api.camera_evidence import (
    _array,
    _bounded_json,
    _object,
    _same,
    _text,
    _timestamp,
    _uuid,
)
from opengeo_api.retained_evidence import validate_archive_binding, validate_execution_qualification

FIELD_MEDIA_EVIDENCE_PROPERTY = "https://opengeo.tools/ns/fieldMediaEvidence"
KINDS = {"photo", "video", "gps_track", "audio", "observation_table"}
MIME_TYPES = {
    "photo": {"image/jpeg", "image/png", "image/webp"},
    "video": {"video/mp4", "video/webm", "video/quicktime"},
    "gps_track": {"application/gpx+xml", "application/geo+json", "application/json", "text/csv"},
    "audio": {"audio/wav", "audio/x-wav", "audio/mpeg", "audio/ogg", "audio/flac", "audio/mp4"},
    "observation_table": {"text/csv", "application/json", "application/vnd.apache.parquet"},
}


def _optional_time(value: Any) -> None:
    if value is not None:
        _timestamp(value)


def _number(value: Any, *, minimum: float | None = None, maximum: float | None = None) -> None:
    if (
        type(value) not in {int, float}
        or (minimum is not None and value < minimum)
        or (maximum is not None and value > maximum)
    ):
        raise ValueError("Field media measurement is invalid")


def _position(value: Any) -> None:
    if value is None:
        return
    position = _object(value, {"coordinates", "accuracyMeters", "method"})
    coordinates = _array(position["coordinates"], 2)
    if len(coordinates) != 2:
        raise ValueError("Field media position requires longitude and latitude")
    _number(coordinates[0], minimum=-180, maximum=180)
    _number(coordinates[1], minimum=-90, maximum=90)
    if position["accuracyMeters"] is not None:
        _number(position["accuracyMeters"], minimum=0, maximum=40_000_000)
    _text(position["method"], 240)


def _hash(value: Any) -> None:
    text = _text(value, 64)
    if len(text) != 64 or any(char not in "0123456789abcdef" for char in text):
        raise ValueError("Field media checksum is invalid")


def _locator(value: Any, kind: str) -> None:
    if not isinstance(value, dict) or not isinstance(value.get("type"), str):
        raise ValueError("Field observation requires a typed locator")
    form = value["type"]
    if form == "whole":
        _object(value, {"type"})
    elif form == "frame" and kind == "video":
        _object(value, {"type", "frameIndex"})
        if type(value["frameIndex"]) is not int or value["frameIndex"] < 0:
            raise ValueError("Field video frame index is invalid")
    elif form == "clip" and kind in {"audio", "video"}:
        _object(value, {"type", "startSeconds", "endSeconds"})
        _number(value["startSeconds"], minimum=0)
        _number(value["endSeconds"], minimum=0)
        if value["endSeconds"] <= value["startSeconds"]:
            raise ValueError("Field media clip must end after it starts")
    elif form == "track" and kind == "gps_track":
        _object(value, {"type", "startIndex", "endIndex"})
        if (
            any(
                type(value[field]) is not int or value[field] < 0
                for field in ("startIndex", "endIndex")
            )
            or value["endIndex"] < value["startIndex"]
        ):
            raise ValueError("Field GPS track range is invalid")
    elif form == "row" and kind == "observation_table":
        _object(value, {"type", "rowIndex"})
        if type(value["rowIndex"]) is not int or value["rowIndex"] < 0:
            raise ValueError("Field observation row is invalid")
    elif form == "region" and kind in {"photo", "video"}:
        _object(value, {"type", "bbox"})
        bbox = _array(value["bbox"], 4)
        if len(bbox) != 4:
            raise ValueError("Field image region requires a normalized bounding box")
        for coordinate in bbox:
            _number(coordinate, minimum=0, maximum=1)
        if bbox[2] <= 0 or bbox[3] <= 0 or bbox[0] + bbox[2] > 1 or bbox[1] + bbox[3] > 1:
            raise ValueError("Field image region exceeds its image")
    else:
        raise ValueError("Field observation locator is incompatible with its media kind")


def _disclosure(value: Any) -> None:
    _object(value, {"derivativeSha256", "coordinates", "faces", "plates", "rights"})
    _hash(value["derivativeSha256"])
    coordinates = _object(value["coordinates"], {"decision", "position"})
    if coordinates["decision"] not in {"omit", "generalize", "retain"}:
        raise ValueError("Field coordinate disclosure decision is invalid")
    _position(coordinates["position"])
    if coordinates["decision"] == "omit" and coordinates["position"] is not None:
        raise ValueError("Omitted field coordinates cannot retain a position")
    if coordinates["decision"] != "omit" and coordinates["position"] is None:
        raise ValueError("Retained or generalized field coordinates require an explicit position")
    for field in ("faces", "plates"):
        _object(value[field], {"decision"})
        if value[field]["decision"] not in {"not-present", "redacted", "withheld", "unreviewed"}:
            raise ValueError("Field disclosure review decision is invalid")
    _object(value["rights"], {"decision"})
    if value["rights"]["decision"] not in {"approved", "unreviewed", "denied"}:
        raise ValueError("Field rights disclosure decision is invalid")


def validate_field_media_evidence(value: Any) -> dict[str, Any]:
    _bounded_json(value)
    result = _object(value, {"schemaVersion", "items", "observations", "links"})
    if type(result["schemaVersion"]) is not int or result["schemaVersion"] != 1:
        raise ValueError("Unsupported field media evidence schema")
    items: dict[str, dict[str, Any]] = {}
    paths: set[str] = set()
    for item in _array(result["items"], 64):
        _object(
            item,
            {
                "id",
                "kind",
                "path",
                "mimeType",
                "sizeBytes",
                "pin",
                "custody",
                "sourcePins",
                "capture",
                "rights",
                "sensitivity",
            },
        )
        identity = _text(item["id"], 128)
        if identity in items or item["kind"] not in KINDS:
            raise ValueError("Field media identities must be unique and typed")
        path = _text(item["path"], 240)
        if path in paths:
            raise ValueError("Field media paths must be unique")
        paths.add(path)
        if (
            path.startswith("/")
            or any(char in path for char in "\\:%?#")
            or any(part in {"", ".", ".."} for part in path.split("/"))
            or any(ord(char) < 32 for char in path)
        ):
            raise ValueError("Field media requires a safe relative path")
        _text(item["mimeType"], 200)
        if item["mimeType"] not in MIME_TYPES[item["kind"]]:
            raise ValueError("Field media kind and media type must agree")
        maximum_bytes = (
            5 * 1024**4
            if isinstance(item["pin"], dict) and "archiveBinding" in item["pin"]
            else 64 * 1024 * 1024
        )
        if type(item["sizeBytes"]) is not int or not 1 <= item["sizeBytes"] <= maximum_bytes:
            raise ValueError("Field media byte length is invalid")
        pin = _object(
            item["pin"], {"version", "sha256", "datasetId", "datasetVersionId"}, {"archiveBinding"}
        )
        _text(pin["version"], 240)
        _hash(pin["sha256"])
        if (pin["datasetId"] is None) != (pin["datasetVersionId"] is None):
            raise ValueError("Field media dataset and version must be supplied together")
        if "archiveBinding" in pin:
            binding = validate_archive_binding(pin["archiveBinding"])
            if (
                pin["datasetId"] is not None
                or pin["datasetVersionId"] is not None
                or pin["version"] != binding["versionId"]
                or pin["sha256"] != binding["sha256"]
                or item["sizeBytes"] != binding["sizeBytes"]
            ):
                raise ValueError(
                    "Field Archive binding must match the exact item version, checksum and length"
                )
        elif pin["datasetId"] is not None:
            _uuid(pin["datasetId"])
            _uuid(pin["datasetVersionId"])
        elif pin["version"] != "sha256:" + pin["sha256"]:
            raise ValueError("Device-only field media must retain a checksum version")
        sources = _array(item["sourcePins"], 16)
        if (
            item["custody"] not in {"original", "derived"}
            or (item["custody"] == "original" and sources)
            or (item["custody"] == "derived" and not sources)
        ):
            raise ValueError("Field media must distinguish original and derived custody")
        capture = _object(
            item["capture"],
            {
                "observedAt",
                "availableAt",
                "clockOffsetSeconds",
                "position",
                "headingDegrees",
                "visitId",
                "siteId",
                "sequenceFamilyId",
                "samplingEffort",
            },
        )
        for field in ("observedAt", "availableAt"):
            _optional_time(capture[field])
        if capture["clockOffsetSeconds"] is not None:
            _number(capture["clockOffsetSeconds"], minimum=-315576000, maximum=315576000)
        _position(capture["position"])
        if capture["headingDegrees"] is not None:
            _number(capture["headingDegrees"], minimum=0, maximum=359.999999999)
        for field in ("visitId", "siteId", "sequenceFamilyId"):
            if capture[field] is not None:
                _text(capture[field], 128)
        if capture["samplingEffort"] is not None:
            effort = _object(capture["samplingEffort"], {"value", "unit", "method"})
            _number(effort["value"], minimum=0)
            _text(effort["unit"], 80)
            _text(effort["method"], 512)
        rights = _object(item["rights"], {"license", "accessRights", "attribution", "sourceUrl"})
        for text in rights.values():
            if text is not None:
                _text(text, 2048)
        if rights["sourceUrl"] is not None:
            url = urlsplit(rights["sourceUrl"])
            if (
                url.scheme != "https"
                or not url.hostname
                or url.username
                or url.password
                or url.query
                or url.fragment
            ):
                raise ValueError(
                    "Field media source URL cannot contain credentials or query locators"
                )
        sensitivity = _object(item["sensitivity"], {"ecological", "cultural", "personal"})
        if any(flag is not None and type(flag) is not bool for flag in sensitivity.values()):
            raise ValueError("Field sensitivity must be explicit boolean or unknown")
        items[identity] = item
    visiting: set[str] = set()
    visited: set[str] = set()

    def ancestry(identity: str) -> None:
        if identity in visiting:
            raise ValueError("Field derived custody cannot contain a cycle")
        if identity in visited:
            return
        visiting.add(identity)
        seen_sources: set[str] = set()
        for source in items[identity]["sourcePins"]:
            _object(source, {"mediaId", "version", "sha256"})
            source_id = _text(source["mediaId"], 128)
            if source_id in seen_sources or source_id not in items:
                raise ValueError("Derived field media requires unique retained source items")
            seen_sources.add(source_id)
            prior = items[source_id]["pin"]
            if source["version"] != prior["version"] or source["sha256"] != prior["sha256"]:
                raise ValueError(
                    "Derived field media source pin does not match its retained source"
                )
            ancestry(source_id)
        visiting.remove(identity)
        visited.add(identity)

    for identity in items:
        ancestry(identity)
    observations: dict[str, dict[str, Any]] = {}
    for observation in _array(result["observations"], 256):
        _object(
            observation,
            {
                "id",
                "layer",
                "mediaId",
                "locator",
                "observedAt",
                "availableAt",
                "createdAt",
                "method",
                "uncertainty",
                "value",
                "parentId",
                "review",
            },
        )
        identity = _text(observation["id"], 128)
        if (
            identity in observations
            or observation["mediaId"] not in items
            or observation["layer"] not in {"source", "raw", "proposal", "review"}
        ):
            raise ValueError("Field observation identity, media or layer is invalid")
        media = items[observation["mediaId"]]
        _locator(observation["locator"], media["kind"])
        _optional_time(observation["observedAt"])
        _optional_time(observation["availableAt"])
        _timestamp(observation["createdAt"])
        method = _object(observation["method"], {"id", "version", "kind", "parameters"})
        _text(method["id"], 240)
        _text(method["version"], 240)
        if method["kind"] not in {"source", "manual", "model"} or not isinstance(
            method["parameters"], dict
        ):
            raise ValueError("Field observation method must remain separately qualified")
        if "qualification" in method["parameters"]:
            validate_execution_qualification(method["parameters"]["qualification"])
        uncertainty = _object(observation["uncertainty"], {"status", "description"})
        if uncertainty["status"] not in {"unknown", "declared"}:
            raise ValueError("Field observation uncertainty is invalid")
        _text(uncertainty["description"], 2048)
        parent_id = observation["parentId"]
        parent = observations.get(parent_id) if isinstance(parent_id, str) else None
        if parent_id is not None and (
            parent is None or parent["mediaId"] != observation["mediaId"]
        ):
            raise ValueError("Field observation parent must be retained on the same media")
        if observation["layer"] == "proposal" and (
            parent is None or parent["layer"] not in {"source", "raw"}
        ):
            raise ValueError("Field proposals must retain their source or raw parent")
        if observation["layer"] in {"source", "raw"} and parent_id is not None:
            raise ValueError("Source and raw observations retain independent source authority")
        if observation["layer"] == "review":
            review = _object(observation["review"], {"purpose", "decision", "reviewerId", "reason"})
            _uuid(review["reviewerId"])
            _text(review["reason"], 2048)
            if review["purpose"] == "annotation":
                if (
                    parent is None
                    or parent["layer"] not in {"source", "raw", "proposal"}
                    or review["decision"] not in {"accept", "correct", "reject", "unresolved"}
                ):
                    raise ValueError("Field annotation review requires a retained observation")
            elif review["purpose"] == "disclosure":
                if parent_id is not None or review["decision"] not in {"approved", "rejected"}:
                    raise ValueError("Field disclosure review must target its media")
                _disclosure(observation["value"])
            else:
                raise ValueError("Field review purpose is invalid")
        elif observation["review"] is not None:
            raise ValueError("Only field review events can identify a reviewer")
        observations[identity] = observation
    links: set[str] = set()
    for link in _array(result["links"], 256):
        _object(
            link, {"id", "fromObservationId", "toObservationId", "relation", "reason", "createdAt"}
        )
        identity = _text(link["id"], 128)
        if (
            identity in links
            or link["fromObservationId"] not in observations
            or link["toObservationId"] not in observations
            or link["fromObservationId"] == link["toObservationId"]
            or link["relation"] not in {"supports", "contradicts"}
        ):
            raise ValueError("Field evidence link must connect distinct retained observations")
        links.add(identity)
        _text(link["reason"], 2048)
        _timestamp(link["createdAt"])
    return result


def prepare_field_media_evidence_edit(
    candidate: Any, previous: Any, actor_id: UUID
) -> dict[str, Any]:
    new = deepcopy(validate_field_media_evidence(candidate))
    old = (
        validate_field_media_evidence(previous)
        if previous is not None
        else {"items": [], "observations": [], "links": []}
    )
    for field in ("items", "observations", "links"):
        if not _same(new[field][: len(old[field])], old[field]):
            raise ValueError("Field media pins, observations and evidence links are append-only")
    now = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    for observation in new["observations"][len(old["observations"]) :]:
        if observation["layer"] == "review":
            if observation["review"]["reviewerId"] != str(actor_id):
                raise ValueError("Field review must identify its authenticated actor")
            observation["createdAt"] = now
        value = observation["value"]
        if isinstance(value, dict) and value.get("kind") == "capture-context":
            if value.get("actorId") != str(actor_id):
                raise ValueError("Field capture context must identify its authenticated actor")
            observation["createdAt"] = now
    return validate_field_media_evidence(new)
