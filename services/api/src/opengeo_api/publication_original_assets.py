"""Closed metadata contract for approved Archive originals outside compilation."""

import re
from collections.abc import Mapping
from typing import Any
from uuid import UUID

ORIGINAL_APPROVAL_SCHEMA = "opengeo.observable-input-distribution-approval.3.0.0"
MAX_ORIGINAL_ASSETS = 4
MAX_ORIGINAL_ASSET_BYTES = 268_435_456
ORIGINAL_LICENSES = frozenset({"ODbL-1.0", "MIT", "CC0-1.0", "CC-BY-4.0", "PDDL-1.0"})
ORIGINAL_ACKNOWLEDGMENT = "publish-exact-archive-original"
ORIGINAL_PIN_KEYS = frozenset(
    {
        "sessionId",
        "ordinal",
        "originalPath",
        "path",
        "bucket",
        "key",
        "versionId",
        "expectedBucketOwner",
        "region",
        "checksumSha256",
        "sizeBytes",
        "contentType",
        "license",
        "attribution",
        "terms",
        "acknowledgment",
    }
)
ORIGINAL_APPROVAL_KEYS = frozenset(
    {
        "schemaVersion",
        "organizationId",
        "projectId",
        "sourceProjectId",
        "sourceRevisionId",
        "sourceManifestChecksumSha256",
        "compilerImageDigest",
        "outputProfile",
        "artifactInputsChecksumSha256",
        "dataAttachments",
        "archiveRights",
        "artifacts",
        "originalAssets",
    }
)


def original_asset_pin(value: Any) -> dict[str, Any]:
    """Validate server-derived facts; never accept caller-selected storage paths."""
    invalid = ValueError("publication_original_asset_invalid")
    if not isinstance(value, Mapping) or set(value) != ORIGINAL_PIN_KEYS:
        raise invalid
    try:
        if str(UUID(value["sessionId"])) != value["sessionId"]:
            raise invalid
        for key in ("originalPath", "path"):
            path = value[key]
            if (
                not isinstance(path, str)
                or len(path) > 512
                or not re.fullmatch(
                    r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}(?:/[A-Za-z0-9][A-Za-z0-9._-]{0,99}){0,7}",
                    path,
                )
                or any(part in {".", ".."} for part in path.split("/"))
                or not path.endswith(".tar")
            ):
                raise invalid
        if not value["path"].startswith("data/"):
            raise invalid
        canonical_prefix = f"/uploads/{value['sessionId']}/originals/"
        canonical_path = (
            value["key"].split(canonical_prefix, 1)[1]
            if isinstance(value["key"], str) and canonical_prefix in value["key"]
            else ""
        )
        if (
            type(value["ordinal"]) is not int
            or not 0 <= value["ordinal"] < 100_000
            or type(value["sizeBytes"]) is not int
            or not 1 <= value["sizeBytes"] <= MAX_ORIGINAL_ASSET_BYTES
            or value["contentType"] != "application/x-tar"
            or value["region"] != "us-east-1"
            or not re.fullmatch(r"[0-9]{12}", value["expectedBucketOwner"])
            or not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", value["bucket"])
            or not isinstance(value["versionId"], str)
            or not 1 <= len(value["versionId"]) <= 1024
            or value["versionId"] == "null"
            or not re.fullmatch(r"[a-f0-9]{64}", value["checksumSha256"])
            or not isinstance(value["key"], str)
            or not 1 <= len(value["key"]) <= 2048
            or any(part in {".", ".."} for part in value["key"].split("/"))
            or not re.fullmatch(
                r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}(?:/[A-Za-z0-9][A-Za-z0-9._-]{0,99}){0,7}",
                canonical_path,
            )
            or not canonical_path.endswith(".tar")
            or value["license"] not in ORIGINAL_LICENSES
            or value["acknowledgment"] != ORIGINAL_ACKNOWLEDGMENT
        ):
            raise invalid
        for key, maximum in (("attribution", 2000), ("terms", 8000)):
            if not isinstance(value[key], str) or not 1 <= len(value[key].strip()) <= maximum:
                raise invalid
    except (TypeError, KeyError, AttributeError) as error:
        raise invalid from error
    return dict(value)


def original_asset_public_manifest(assets: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Only delivery facts and actual terms belong in a public dependency index."""
    return [
        {
            key: pin[key]
            for key in (
                "path",
                "sizeBytes",
                "checksumSha256",
                "contentType",
                "license",
                "attribution",
                "terms",
            )
        }
        for pin in (original_asset_pin(asset) for asset in assets)
    ]


def original_asset_etag_is_pinned(value: Any) -> bool:
    """A public null-version pin needs a strong HTTP entity tag, never If-Match *."""
    return isinstance(value, str) and re.fullmatch(r'"[\x21\x23-\x7e]{1,1022}"', value) is not None


def original_asset_source(value: Any, *, public_bucket: str | None = None) -> dict[str, Any]:
    """Validate a private sealed-plan copy pin or an exact inherited public pin."""
    if not isinstance(value, Mapping):
        raise ValueError("publication_original_asset_invalid")
    asset = original_asset_pin(value.get("originalAsset"))
    approval = value.get("originalApproval")
    try:
        if (
            not isinstance(approval, Mapping)
            or set(approval) != {"id", "manifestChecksumSha256"}
            or str(UUID(approval["id"])) != approval["id"]
            or not re.fullmatch(r"[a-f0-9]{64}", approval["manifestChecksumSha256"])
        ):
            raise ValueError("publication_original_asset_invalid")
    except (TypeError, KeyError, AttributeError) as error:
        raise ValueError("publication_original_asset_invalid") from error
    if any(
        value.get(key) != asset[field]
        for key, field in (
            ("sizeBytes", "sizeBytes"),
            ("checksumSha256", "checksumSha256"),
            ("contentType", "contentType"),
        )
    ):
        raise ValueError("publication_original_asset_invalid")
    if value.get("bucket") == asset["bucket"]:
        if value.get("objectKey") != asset["key"] or value.get("s3VersionId") != asset["versionId"]:
            raise ValueError("publication_original_asset_invalid")
    elif (
        public_bucket is None
        or value.get("bucket") != public_bucket
        or not isinstance(value.get("objectKey"), str)
        or not re.fullmatch(
            r"releases/(?:framework-[0-9a-f-]{36}|[A-Za-z0-9_-]+)/.+", value["objectKey"]
        )
        or not isinstance(value.get("s3VersionId"), str)
        or not 1 <= len(value["s3VersionId"]) <= 1024
        or (
            value["s3VersionId"] == "null"
            and not original_asset_etag_is_pinned(value.get("etag"))
        )
    ):
        raise ValueError("publication_original_asset_invalid")
    return asset
