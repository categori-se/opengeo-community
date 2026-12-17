"""Bounded AWS adapters for immutable Framework releases, with no compiler authority."""

import asyncio
import base64
import copy
import hashlib
import hmac
import json
import os
import re
import tempfile
import time
from collections.abc import Mapping
from datetime import UTC, datetime
from typing import Any, BinaryIO, cast
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import UUID
from xml.etree import ElementTree as ET

from opengeo_api.cognito_provisioning import AwsCredentialProvider
from opengeo_api.framework_publisher import (
    PublicationConflict,
    _owner,
    _path,
    _withdrawn_mounts,
    checksum,
    localized_output_proof,
    retained_localized_files,
    retained_original_files,
)
from opengeo_api.publication_graph import GRAPH_NAME, manifest_bytes, redirect_body
from opengeo_api.publication_original_assets import (
    original_asset_etag_is_pinned,
    original_asset_source,
)


class PublicationDependencyUnavailable(RuntimeError):
    pass


class _WithdrawalPending(Exception):
    pass


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


class _PublicationFileBody:
    def __init__(self, file: BinaryIO, size: int) -> None:
        self.file, self.remaining, self.deadline = file, size, time.monotonic() + 240

    def read(self, size: int = -1) -> bytes:
        if not self.remaining:
            return b""
        if time.monotonic() > self.deadline:
            raise TimeoutError("Publication upload deadline")
        chunk = self.file.read(min(size if size > 0 else 1_048_576, 1_048_576, self.remaining))
        if not chunk:
            raise OSError("Publication upload ended before verified size")
        self.remaining -= len(chunk)
        return chunk


class PublicationAws:
    def __init__(self, region: str, credentials: Any = None, *, opener: Any = None) -> None:
        if region != "us-east-1":
            raise ValueError("Publication delivery must use the reviewed region")
        self.region = region
        self.credentials = credentials or AwsCredentialProvider()
        self.opener = opener

    async def request(
        self,
        service: str,
        method: str,
        path: str,
        *,
        query: dict[str, str] | None = None,
        headers: dict[str, str] | None = None,
        body: bytes = b"",
        maximum: int = 1_048_576,
        body_file: BinaryIO | None = None,
        body_size: int | None = None,
        body_sha256: str | None = None,
        response_file: BinaryIO | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        return await asyncio.to_thread(
            self._request,
            service,
            method,
            path,
            query or {},
            headers or {},
            body,
            maximum,
            body_file,
            body_size,
            body_sha256,
            response_file,
        )

    def _request(
        self,
        service: str,
        method: str,
        path: str,
        query: dict[str, str],
        headers: dict[str, str],
        body: bytes,
        maximum: int,
        body_file: BinaryIO | None = None,
        body_size: int | None = None,
        body_sha256: str | None = None,
        response_file: BinaryIO | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        if (
            service not in {"s3", "cloudfront"}
            or method not in {"GET", "HEAD", "PUT", "POST", "DELETE"}
            or not path.startswith("/")
        ):
            raise ValueError("Invalid publication AWS request")
        if body_file is not None:
            if (
                method != "PUT"
                or body
                or type(body_size) is not int
                or not 0 < body_size <= 268_435_456
                or not isinstance(body_sha256, str)
                or not re.fullmatch(r"[0-9a-f]{64}", body_sha256)
                or os.fstat(body_file.fileno()).st_size != body_size
            ):
                raise ValueError("Invalid verified publication body")
            body_file.seek(0)
            headers = {**headers, "content-length": str(body_size)}
        elif body_size is not None or body_sha256 is not None:
            raise ValueError("Unexpected publication body proof")
        if response_file is not None and (
            method != "GET" or body_file is not None or not 0 < maximum <= 268_435_456
        ):
            raise ValueError("Invalid publication stream")
        host = f"s3.{self.region}.amazonaws.com" if service == "s3" else "cloudfront.amazonaws.com"
        credential = self.credentials.load()
        stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
        encoded_path = quote(path, safe="/-_.~")
        encoded_query = "&".join(
            f"{quote(k, safe='-_.~')}={quote(v, safe='-_.~')}" for k, v in sorted(query.items())
        )
        signed = {k.lower(): " ".join(v.split()) for k, v in headers.items()}
        signed.update(
            {
                "host": host,
                "x-amz-date": stamp,
                "x-amz-content-sha256": body_sha256 or hashlib.sha256(body).hexdigest(),
            }
        )
        if credential.session_token:
            signed["x-amz-security-token"] = credential.session_token
        names = ";".join(sorted(signed))
        canonical = "\n".join(
            (
                method,
                encoded_path,
                encoded_query,
                "".join(f"{k}:{signed[k]}\n" for k in sorted(signed)),
                names,
                signed["x-amz-content-sha256"],
            )
        )
        scope = f"{stamp[:8]}/{self.region}/{service}/aws4_request"
        signing = ("AWS4" + credential.secret_access_key).encode()
        for part in (stamp[:8], self.region, service, "aws4_request"):
            signing = hmac.new(signing, part.encode(), hashlib.sha256).digest()
        to_sign = (
            f"AWS4-HMAC-SHA256\n{stamp}\n{scope}\n{hashlib.sha256(canonical.encode()).hexdigest()}"
        )
        signature = hmac.new(signing, to_sign.encode(), hashlib.sha256).hexdigest()
        signed["authorization"] = (
            f"AWS4-HMAC-SHA256 Credential={credential.access_key_id}/{scope}, "
            f"SignedHeaders={names}, Signature={signature}"
        )
        request = Request(
            f"https://{host}{encoded_path}" + (f"?{encoded_query}" if encoded_query else ""),
            method=method,
            headers=signed,
            data=_PublicationFileBody(body_file, cast(int, body_size))
            if body_file is not None
            else body
            if method in {"PUT", "POST"}
            else None,
        )
        try:
            try:
                response = (self.opener or build_opener(_NoRedirect())).open(request, timeout=30)
            except HTTPError as error:
                response = error
            with response:
                metadata = {k.lower(): v for k, v in response.headers.items()}
                if response_file is not None and response.status == 200:
                    if metadata.get("content-length") != str(maximum):
                        raise PublicationConflict("publication_original_object_mismatch")
                    digest, count, deadline = hashlib.sha256(), 0, time.monotonic() + 240
                    while chunk := response.read(min(1_048_576, maximum - count + 1)):
                        if time.monotonic() > deadline:
                            raise TimeoutError("Publication download deadline")
                        count += len(chunk)
                        if count > maximum:
                            raise PublicationDependencyUnavailable("publication_response_limit")
                        digest.update(chunk)
                        response_file.write(chunk)
                    if count != maximum:
                        raise PublicationConflict("publication_original_object_mismatch")
                    response_file.flush()
                    metadata["opengeo-stream-sha256"] = digest.hexdigest()
                    metadata["opengeo-stream-size"] = str(count)
                    return response.status, metadata, b""
                response_limit = 8192 if response_file is not None else maximum
                data = response.read(response_limit + 1)
                if len(data) > response_limit:
                    raise PublicationDependencyUnavailable("publication_response_limit")
                return response.status, metadata, data
        except (OSError, TimeoutError) as error:
            raise PublicationDependencyUnavailable("publication_aws_unavailable") from error


def _xml(body: bytes) -> ET.Element:
    try:
        if b"<!DOCTYPE" in body or b"<!ENTITY" in body:
            raise ValueError("XML declarations not accepted")
        return ET.fromstring(body)
    except (ValueError, ET.ParseError) as error:
        raise PublicationDependencyUnavailable("publication_xml_invalid") from error


def _ok(status: int) -> None:
    if not 200 <= status < 300:
        if status in {400, 401, 403, 404, 409, 412}:
            raise PublicationConflict(f"publication_aws_rejected_{status}")
        raise PublicationDependencyUnavailable("publication_aws_unavailable")


def withdrawal_policy_statements(
    bucket: str, distribution_arn: str, publisher_role_arn: str
) -> list[dict[str, Any]]:
    """Static, operator-installed fence; withdrawal never edits bucket policies."""
    resource = f"arn:aws:s3:::{bucket}/releases/framework-*/*"
    writes = ["s3:PutObjectTagging", "s3:PutObjectVersionTagging"]
    return [
        {
            "Sid": "DenyWithdrawnFrameworkPublicationDelivery",
            "Effect": "Deny",
            "Principal": {"Service": "cloudfront.amazonaws.com"},
            "Action": ["s3:GetObject", "s3:GetObjectVersion"],
            "Resource": resource,
            "Condition": {
                "StringEquals": {
                    "AWS:SourceArn": distribution_arn,
                    "s3:ExistingObjectTag/opengeo-withdrawn": "true",
                }
            },
        },
        {
            "Sid": "DenyFrameworkPublicationTaggingOutsidePublisher",
            "Effect": "Deny",
            "Principal": "*",
            "Action": writes,
            "Resource": resource,
            "Condition": {"ArnNotEquals": {"aws:PrincipalArn": publisher_role_arn}},
        },
        {
            "Sid": "DenyFrameworkPublicationTaggingWithoutWithdrawal",
            "Effect": "Deny",
            "Principal": "*",
            "Action": writes,
            "Resource": resource,
            "Condition": {
                "StringNotEquals": {
                    "s3:RequestObjectTag/opengeo-withdrawn": "true",
                }
            },
        },
        {
            "Sid": "DenyFrameworkPublicationTagDeletion",
            "Effect": "Deny",
            "Principal": "*",
            "Resource": resource,
            "Action": ["s3:DeleteObjectTagging", "s3:DeleteObjectVersionTagging"],
        },
    ]


def _graph_body(entry: Mapping[str, Any]) -> bytes:
    try:
        return manifest_bytes(entry)
    except (ValueError, TypeError, UnicodeError) as error:
        raise PublicationConflict("publication_graph_invalid") from error


def _private_redirect_body(location: str) -> bytes:
    try:
        return redirect_body(location, private_origin=True)
    except ValueError as error:
        raise PublicationConflict("publication_redirect_invalid") from error


def _original_tree_withdrawal_objects(
    claim: dict[str, Any],
    plan: dict[str, Any],
    bucket: str,
    mount: str,
    mounts: list[str],
) -> list[dict[str, Any]]:
    """Withdraw a sealed source-only Framework tree with approved originals."""
    invalid = "publication_withdrawal_original_tree_invalid"
    expected: dict[str, tuple[Any, Any, Any, Any, Any]] = {}
    originals = 0
    for entry in plan["files"]:
        path = _path(entry.get("path"), directory=True)
        if path in expected or _owner(path, tuple(mounts)) != mount:
            raise PublicationConflict(invalid)
        kind, source = entry.get("kind"), entry.get("source", {})
        if kind == "original-asset":
            try:
                asset = original_asset_source(source, public_bucket=bucket)
            except ValueError as error:
                raise PublicationConflict(invalid) from error
            if path != mount.lstrip("/") + asset["path"]:
                raise PublicationConflict(invalid)
            originals += 1
            expected[path] = (
                source["checksumSha256"],
                source["sizeBytes"],
                source["contentType"],
                asset,
                source["originalApproval"],
            )
        elif kind == "release-manifest" and path == mount.lstrip("/") + GRAPH_NAME:
            body = _graph_body(entry)
            expected[path] = (
                hashlib.sha256(body).hexdigest(),
                len(body),
                "application/json",
                None,
                None,
            )
        elif kind == "copy":
            from opengeo_api.framework_publisher import _pin

            _pin(source)
            expected[path] = (
                source["checksumSha256"],
                source["sizeBytes"],
                source["contentType"],
                None,
                None,
            )
        elif (
            kind == "redirect"
            and isinstance(entry.get("location"), str)
            and entry["location"].startswith(mount)
        ):
            body = _private_redirect_body(entry["location"])
            expected[path] = (hashlib.sha256(body).hexdigest(), len(body), "text/html", None, None)
        else:
            raise PublicationConflict(invalid)
    if not 1 <= originals <= 4 or len(expected) - originals > 513 or len(expected) > 517:
        raise PublicationConflict(invalid)
    if mount.lstrip("/") + "index.html" not in expected:
        raise PublicationConflict(invalid)
    candidates: list[Any] = [plan]
    if claim["is_current_mount_edition"]:
        candidates.append(claim.get("current_release_plan"))
    objects = []
    for position, candidate in enumerate(candidates):
        if (
            not isinstance(candidate, dict)
            or candidate.get("bucket") != bucket
            or candidate.get("schema") != "opengeo.framework-publication-plan.1.0.0"
            or candidate.get("privateOrigin") is not True
            or not isinstance(candidate.get("files"), list)
            or len(candidate["files"]) > 517
            or (
                position
                and candidate.get("targetPrefix") != claim["origin"].get("active_release_prefix")
            )
            or not re.fullmatch(
                r"releases/framework-[0-9a-f-]{36}", candidate.get("targetPrefix", "")
            )
        ):
            raise PublicationConflict(invalid)
        names = set()
        for entry in candidate["files"]:
            path = _path(entry.get("path"), directory=True)
            if path not in expected or path in names or _owner(path, tuple(mounts)) != mount:
                raise PublicationConflict(invalid)
            names.add(path)
            pin = entry.get("source", {})
            if entry.get("kind") == "redirect":
                if not isinstance(entry.get("location"), str) or not entry["location"].startswith(
                    mount
                ):
                    raise PublicationConflict(invalid)
                body = _private_redirect_body(entry["location"])
                facts = (hashlib.sha256(body).hexdigest(), len(body), "text/html", None, None)
            elif entry.get("kind") == "release-manifest" and path == mount.lstrip("/") + GRAPH_NAME:
                body = _graph_body(entry)
                facts = (
                    hashlib.sha256(body).hexdigest(),
                    len(body),
                    "application/json",
                    None,
                    None,
                )
            else:
                facts = (
                    pin.get("checksumSha256"),
                    pin.get("sizeBytes"),
                    pin.get("contentType"),
                    pin.get("originalAsset"),
                    pin.get("originalApproval"),
                )
                if entry.get("kind") != ("original-asset" if facts[3] else "copy"):
                    raise PublicationConflict(invalid)
            if facts != expected[path]:
                raise PublicationConflict(invalid)
            objects.append(
                {
                    "bucket": bucket,
                    "key": f"{candidate['targetPrefix']}/{path}",
                    "checksumSha256": facts[0],
                    "sizeBytes": facts[1],
                    "contentType": facts[2],
                    "release": candidate["targetPrefix"].split("/")[1],
                }
            )
        if names != set(expected) and not (position and not names):
            raise PublicationConflict(invalid)
    return list({item["key"]: item for item in objects}.values())


def _withdrawal_objects(claim: dict[str, Any]) -> list[dict[str, Any]]:
    """Exact sealed native objects, including directory HTML and redirect aliases."""
    invalid = "publication_withdrawal_plan_invalid"
    review, target, mount = (
        claim.get("review_id"),
        claim.get("target_prefix"),
        claim.get("mount_path"),
    )
    origin, mounts = claim.get("origin"), claim.get("reserved_mounts")
    if (
        not isinstance(review, str)
        or not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", review)
        or target != f"releases/framework-{review}"
        or not isinstance(origin, dict)
        or not isinstance(mount, str)
        or not re.fullmatch(r"/(?:[a-z0-9][a-z0-9-]{0,79}/){0,8}", mount)
        or not isinstance(mounts, list)
        or not 1 <= len(mounts) <= 2048
        or any(
            not isinstance(m, str) or not re.fullmatch(r"/(?:[a-z0-9][a-z0-9-]{0,79}/){0,8}", m)
            for m in mounts
        )
        or len(set(mounts)) != len(mounts)
        or mount not in mounts
        or type(claim.get("is_current_mount_edition")) is not bool
        or claim["is_current_mount_edition"] != (claim.get("current_mount_review_id") == review)
    ):
        raise PublicationConflict(invalid)
    bucket = origin.get("bucket")
    if not isinstance(bucket, str) or not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", bucket):
        raise PublicationConflict(invalid)
    mounted, stem = mount.lstrip("/"), mount.strip("/")
    index = mounted + "index.html"
    expected = {index, mounted, stem, stem + ".html"} if stem else {index}
    plan = claim.get("target_plan")
    if (
        not isinstance(plan, dict)
        or plan.get("reviewId") != review
        or plan.get("targetPrefix") != target
        or plan.get("mountPath") != mount
    ):
        raise PublicationConflict(invalid)
    entries = plan.get("files")
    if not isinstance(entries, list):
        raise PublicationConflict(invalid)
    if plan.get("editionPath") != f"/{target}/{index}":
        if plan.get("editionPath") is None and any(
            isinstance(entry, dict) and entry.get("kind") == "original-asset" for entry in entries
        ):
            return _original_tree_withdrawal_objects(claim, plan, bucket, mount, mounts)
        raise PublicationConflict(invalid)
    original_assets = {}
    for entry in entries:
        if not isinstance(entry, dict) or entry.get("kind") != "original-asset":
            continue
        try:
            asset = original_asset_source(entry.get("source"), public_bucket=bucket)
        except ValueError as error:
            raise PublicationConflict(invalid) from error
        path = entry.get("path")
        if (
            path != mounted + asset["path"]
            or _owner(path, tuple(mounts)) != mount
            or path in original_assets
        ):
            raise PublicationConflict(invalid)
        original_assets[path] = entry["source"]
    if len(original_assets) > 4:
        raise PublicationConflict(invalid)
    expected.update(original_assets)
    graphs = [entry for entry in entries if entry.get("kind") == "release-manifest"]
    graph_seal = None
    if graphs:
        if len(graphs) != 1 or graphs[0].get("path") != mounted + GRAPH_NAME:
            raise PublicationConflict(invalid)
        body = _graph_body(graphs[0])
        graph_seal = (hashlib.sha256(body).hexdigest(), len(body), "application/json")
        expected.add(mounted + GRAPH_NAME)
    first = next((f for f in entries if isinstance(f, dict) and f.get("path") == index), {})
    source = first.get("source", {})
    if not isinstance(source, dict):
        raise PublicationConflict(invalid)
    localized_output_proof(source.get("localizedOutput"), source)
    seal = (source.get("checksumSha256"), source.get("sizeBytes"), source.get("contentType"))
    objects = []
    plans = [plan]
    if claim["is_current_mount_edition"]:
        current_plan = claim.get("current_release_plan")
        if not isinstance(current_plan, dict):
            raise PublicationConflict(invalid)
        plans.append(current_plan)
    for position, candidate in enumerate(plans):
        if (
            not isinstance(candidate, dict)
            or candidate.get("bucket") != bucket
            or candidate.get("schema") != "opengeo.framework-publication-plan.1.0.0"
            or candidate.get("privateOrigin") is not True
            or not isinstance(candidate.get("files"), list)
            or len(candidate["files"]) > 9
        ):
            raise PublicationConflict(invalid)
        prefix = candidate.get("targetPrefix")
        if (
            not isinstance(prefix, str)
            or not re.fullmatch(
                r"releases/framework-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", prefix
            )
            or (position and prefix != origin.get("active_release_prefix"))
        ):
            raise PublicationConflict(invalid)
        names = set()
        for entry in candidate["files"]:
            if not isinstance(entry, dict) or not isinstance(entry.get("path"), str):
                raise PublicationConflict(invalid)
            path = _path(entry["path"], directory=True)
            if path not in expected or path in names or _owner(path, tuple(mounts)) != mount:
                raise PublicationConflict(invalid)
            names.add(path)
            content_type: Any = None
            digest: Any = None
            size: Any = None
            if path == mounted + GRAPH_NAME and graph_seal:
                if entry.get("kind") == "release-manifest":
                    body = _graph_body(entry)
                    actual = (hashlib.sha256(body).hexdigest(), len(body), "application/json")
                elif entry.get("kind") == "copy":
                    pin = entry.get("source", {})
                    actual = tuple(
                        pin.get(key) for key in ("checksumSha256", "sizeBytes", "contentType")
                    )
                else:
                    raise PublicationConflict(invalid)
                if actual != graph_seal:
                    raise PublicationConflict(invalid)
                digest, size, content_type = graph_seal
            elif entry.get("kind") == "original-asset" and path in original_assets:
                pin = entry.get("source", {})
                expected_original = original_assets[path]
                if any(
                    pin.get(key) != expected_original.get(key)
                    for key in (
                        "originalAsset",
                        "originalApproval",
                        "sizeBytes",
                        "checksumSha256",
                        "contentType",
                    )
                ):
                    raise PublicationConflict(invalid)
                digest, size = pin["checksumSha256"], pin["sizeBytes"]
                content_type = pin["contentType"]
            elif entry.get("kind") == "copy":
                pin = entry.get("source")
                if (
                    not isinstance(pin, dict)
                    or (pin.get("checksumSha256"), pin.get("sizeBytes"), pin.get("contentType"))
                    != seal
                    or path not in {index, mounted}
                ):
                    raise PublicationConflict(invalid)
                digest, size = seal[:2]
            elif entry.get("kind") == "redirect" and entry.get("location") == mount:
                body = _private_redirect_body(mount)
                digest, size = hashlib.sha256(body).hexdigest(), len(body)
            else:
                raise PublicationConflict(invalid)
            objects.append(
                {
                    "bucket": bucket,
                    "key": f"{prefix}/{path}",
                    "checksumSha256": digest,
                    "sizeBytes": size,
                    "release": prefix.rsplit("/", 1)[1],
                    **({"contentType": content_type} if content_type else {}),
                }
            )
        # An intervening sibling release may already have omitted the pending
        # withdrawal. Partial/foreign mount projections are never accepted.
        if names != expected and not (position and not names):
            raise PublicationConflict(invalid)
    return list({item["key"]: item for item in objects}.values())


class S3PublicationStorage:
    def __init__(
        self,
        aws: PublicationAws,
        source_bucket: str,
        public_bucket: str,
        *,
        private_origin: bool = False,
    ) -> None:
        self.aws, self.source_bucket, self.public_bucket = aws, source_bucket, public_bucket
        self.private_origin = private_origin

    def _redirect_body(self, location: str) -> bytes:
        if not self.private_origin:
            return b""
        return _private_redirect_body(location)

    async def _original_head(
        self,
        source: dict[str, Any],
        *,
        destination: bool = False,
        release: str | None = None,
    ) -> dict[str, str] | None:
        try:
            asset = original_asset_source(source, public_bucket=self.public_bucket)
        except ValueError as error:
            raise PublicationConflict("publication_original_asset_invalid") from error
        public = source["bucket"] == self.public_bucket
        headers = {}
        if source["bucket"] == asset["bucket"]:
            headers["x-amz-expected-bucket-owner"] = asset["expectedBucketOwner"]
        if source.get("etag"):
            headers["if-match"] = source["etag"]
        status, metadata, _ = await self.aws.request(
            "s3",
            "HEAD",
            f"/{source['bucket']}/{source['objectKey']}",
            query={"versionId": source["s3VersionId"]}
            if source.get("s3VersionId")
            and not destination
            and not (public and source["s3VersionId"] == "null")
            else {},
            headers=headers,
            maximum=8192,
        )
        if status == 404 and destination:
            return None
        _ok(status)
        expected_hash = (
            metadata.get("x-amz-meta-opengeo-sha256")
            if public
            else metadata.get("x-amz-meta-sha256")
        )
        # S3 omits this header on an unversioned public origin. "null" is a
        # sentinel for an ETag-conditioned current object, not a real version.
        version = metadata.get("x-amz-version-id")
        if public:
            version = version or "null"
        if (
            metadata.get("content-length") != str(asset["sizeBytes"])
            or expected_hash != asset["checksumSha256"]
            or (not public and (not version or version == "null"))
            or (
                public
                and version == "null"
                and not original_asset_etag_is_pinned(metadata.get("etag"))
            )
            or (source.get("etag") and metadata.get("etag") != source["etag"])
            or (not destination and version != source.get("s3VersionId"))
            or metadata.get("x-amz-server-side-encryption") not in {"AES256", "aws:kms"}
        ):
            raise PublicationConflict("publication_original_object_mismatch")
        if public and (
            metadata.get("content-type") != asset["contentType"]
            or metadata.get("cache-control") != "no-cache"
            or metadata.get("content-encoding")
            or metadata.get("x-amz-meta-opengeo-original-asset") != checksum(asset)
            or metadata.get("x-amz-meta-opengeo-original-approval")
            != source["originalApproval"]["manifestChecksumSha256"]
            or metadata.get("x-amz-meta-opengeo-release")
            != (release or source["objectKey"].split("/", 2)[1])
        ):
            raise PublicationConflict("publication_original_object_mismatch")
        return metadata

    async def _apply_original(self, bucket: str, prefix: str, file: dict[str, Any]) -> None:
        source = file["source"]
        try:
            asset = original_asset_source(source, public_bucket=self.public_bucket)
        except ValueError as error:
            raise PublicationConflict("publication_original_asset_invalid") from error
        path = _path(file["path"])
        if not path.endswith(asset["path"]):
            raise PublicationConflict("publication_original_asset_invalid")
        destination = {
            **source,
            "bucket": bucket,
            "objectKey": f"{prefix}/{path}",
            "s3VersionId": "pending",
            "etag": None,
        }
        metadata = await self._original_head(source)
        if metadata is None or not metadata.get("etag"):
            raise PublicationConflict("publication_original_source_unavailable")

        def verify_encryption(copied: dict[str, str]) -> None:
            if any(
                copied.get(field) != metadata.get(field)
                for field in (
                    "x-amz-server-side-encryption",
                    "x-amz-server-side-encryption-aws-kms-key-id",
                    "x-amz-server-side-encryption-bucket-key-enabled",
                )
            ):
                raise PublicationConflict("publication_original_object_mismatch")

        # Missing objects can return403 without bucket listing authority. Only
        # this initial probe permits uncertainty; the conditional PUT protects
        # existing bytes and every post-write/412 HEAD must prove the exact asset.
        try:
            existing = await self._original_head(
                destination, destination=True, release=prefix.split("/")[1]
            )
        except PublicationConflict as error:
            if str(error) != "publication_aws_rejected_403":
                raise
            existing = None
        if existing is not None:
            verify_encryption(existing)
            return
        headers = {
            "if-none-match": "*",
            "content-type": asset["contentType"],
            "cache-control": "no-cache",
            "x-amz-meta-opengeo-sha256": asset["checksumSha256"],
            "x-amz-meta-opengeo-original-asset": checksum(asset),
            "x-amz-meta-opengeo-original-approval": source["originalApproval"][
                "manifestChecksumSha256"
            ],
            "x-amz-meta-opengeo-release": prefix.split("/")[1],
            "x-amz-server-side-encryption": metadata["x-amz-server-side-encryption"],
        }
        for field in (
            "x-amz-server-side-encryption-aws-kms-key-id",
            "x-amz-server-side-encryption-bucket-key-enabled",
        ):
            if metadata.get(field):
                headers[field] = metadata[field]
        source_headers = {"if-match": metadata["etag"]}
        if source["bucket"] == asset["bucket"]:
            source_headers["x-amz-expected-bucket-owner"] = asset["expectedBucketOwner"]
        # One bounded disk spool, never a complete original body in memory.
        # Context cleanup covers transfer/hash/write/verification failures.
        disk = os.statvfs("/tmp")
        if disk.f_bavail * disk.f_frsize < asset["sizeBytes"] + 8_388_608:
            raise PublicationDependencyUnavailable("publication_original_spool_unavailable")
        with tempfile.TemporaryFile(prefix="opengeo-publication-original-", dir="/tmp") as spool:
            status, downloaded, _ = await self.aws.request(
                "s3",
                "GET",
                f"/{source['bucket']}/{source['objectKey']}",
                query={}
                if source["bucket"] == self.public_bucket and source["s3VersionId"] == "null"
                else {"versionId": source["s3VersionId"]},
                headers=source_headers,
                maximum=asset["sizeBytes"],
                response_file=spool,
            )
            _ok(status)
            downloaded_version = downloaded.get("x-amz-version-id")
            if source["bucket"] == self.public_bucket:
                downloaded_version = downloaded_version or "null"
            if (
                downloaded.get("opengeo-stream-sha256") != asset["checksumSha256"]
                or downloaded.get("opengeo-stream-size") != str(asset["sizeBytes"])
                or downloaded_version != source["s3VersionId"]
                or os.fstat(spool.fileno()).st_size != asset["sizeBytes"]
            ):
                raise PublicationConflict("publication_original_object_mismatch")
            # The current public object can be replaced without a new version
            # ID. Verify the GET's entity tag and complete HEAD proof as well
            # as the streamed bytes before conditional PUT.
            if (
                source["bucket"] == self.public_bucket
                and source["s3VersionId"] == "null"
                and any(
                    downloaded.get(field) != metadata.get(field)
                    for field in (
                        "etag",
                        "content-length",
                        "content-type",
                        "cache-control",
                        "content-encoding",
                        "x-amz-meta-opengeo-sha256",
                        "x-amz-meta-opengeo-original-asset",
                        "x-amz-meta-opengeo-original-approval",
                        "x-amz-meta-opengeo-release",
                        "x-amz-server-side-encryption",
                        "x-amz-server-side-encryption-aws-kms-key-id",
                        "x-amz-server-side-encryption-bucket-key-enabled",
                    )
                )
            ):
                raise PublicationConflict("publication_original_object_mismatch")
            spool.seek(0)
            status, _, _ = await self.aws.request(
                "s3",
                "PUT",
                f"/{bucket}/{prefix}/{path}",
                headers=headers,
                maximum=8192,
                body_file=spool,
                body_size=asset["sizeBytes"],
                body_sha256=asset["checksumSha256"],
            )
            if status != 412:
                _ok(status)
        copied_metadata = await self._original_head(
            destination, destination=True, release=prefix.split("/")[1]
        )
        if copied_metadata is None:
            raise PublicationDependencyUnavailable("publication_original_copy_incomplete")
        verify_encryption(copied_metadata)

    async def _listing(self, bucket: str, prefix: str) -> list[dict[str, Any]]:
        if bucket != self.public_bucket or not prefix.startswith("releases/") or ".." in prefix:
            raise PublicationConflict("publication_inventory_scope_invalid")
        files: list[dict[str, Any]] = []
        token = None
        for _ in range(3):
            query = {"list-type": "2", "prefix": prefix + "/", "max-keys": "1000"}
            if token:
                query["continuation-token"] = token
            status, _, body = await self.aws.request("s3", "GET", f"/{bucket}", query=query)
            _ok(status)
            xml = _xml(body)
            for item in xml.findall("{*}Contents"):
                key = item.findtext("{*}Key", "")
                if not key.startswith(prefix + "/"):
                    raise PublicationConflict("publication_inventory_scope_invalid")
                files.append(
                    {
                        "path": key[len(prefix) + 1 :],
                        "bucket": bucket,
                        "objectKey": key,
                        "etag": item.findtext("{*}ETag"),
                        "sizeBytes": int(item.findtext("{*}Size", "-1")),
                    }
                )
            if len(files) > 2048 or sum(file["sizeBytes"] for file in files) > 1_073_741_824:
                raise PublicationConflict("publication_inventory_limit")
            if xml.findtext("{*}IsTruncated") == "false":
                return files
            token = xml.findtext("{*}NextContinuationToken")
            if not token:
                break
        raise PublicationConflict("publication_inventory_limit")

    async def _read(
        self, file: dict[str, Any], *, maximum_bytes: int = 33_554_432
    ) -> tuple[dict[str, str], bytes]:
        bucket, key = file["bucket"], file["objectKey"]
        if bucket == self.public_bucket:
            valid = key.startswith("releases/")
        else:
            valid = (
                bucket == self.source_bucket
                and key.startswith("organizations/")
                and "/builds/" in key
                and "/output/" in key
            )
        native = maximum_bytes == 100_663_296
        if native:
            localized_output_proof(file.get("localizedOutput"), file)
            if bucket == self.source_bucket and not key.endswith("/output/index.html"):
                raise PublicationConflict("publication_read_scope_invalid")
        if (
            maximum_bytes not in {33_554_432, 67_108_864, 100_663_296}
            or not valid
            or ".." in key
            or not 0 <= file["sizeBytes"] <= maximum_bytes
        ):
            raise PublicationConflict("publication_read_scope_invalid")
        query = {"versionId": file["s3VersionId"]} if file.get("s3VersionId") else {}
        headers = {"if-match": file["etag"]} if file.get("etag") else {}
        status, metadata, body = await self.aws.request(
            "s3", "GET", f"/{bucket}/{key}", query=query, headers=headers, maximum=file["sizeBytes"]
        )
        _ok(status)
        if (
            len(body) != file["sizeBytes"]
            or file.get("checksumSha256", hashlib.sha256(body).hexdigest())
            != hashlib.sha256(body).hexdigest()
            or (native and metadata.get("content-type") != "text/html")
        ):
            raise PublicationConflict("publication_object_checksum_mismatch")
        return metadata, body

    async def inventory(
        self,
        bucket: str,
        prefix: str,
        *,
        previous_release_plan: Mapping[str, Any] | None = None,
        excluded_mounts: tuple[str, ...] = (),
        reserved_mounts: tuple[str, ...] = (),
    ) -> list[dict[str, Any]]:
        excluded = _withdrawn_mounts(excluded_mounts, reserved_mounts)
        retained = retained_localized_files(previous_release_plan, prefix, bucket)
        retained_originals = retained_original_files(previous_release_plan, prefix, bucket)
        files = await self._listing(bucket, prefix)
        # A newly provisioned, explicitly paired OAC host has no prior objects.
        # Never relax this check for an established release or website origin.
        if not files and not (self.private_origin and prefix == "releases/bootstrap"):
            raise PublicationConflict("publication_previous_release_empty")
        if excluded:
            # Listing is metadata-only. Never decrypt/download bytes that the
            # next composition must omit, including their redirect aliases.
            files = [
                file for file in files if _owner(file["path"], reserved_mounts) not in excluded
            ]
        for file in files:
            original = retained_originals.get(file["path"])
            if original is not None:
                file.update(
                    {
                        key: original[key]
                        for key in (
                            "checksumSha256",
                            "contentType",
                            "originalAsset",
                            "originalApproval",
                        )
                    }
                )
                # Listing gives an ETag; HEAD pins the current version, or an
                # explicit ETag-conditioned null sentinel on unversioned public
                # origins, without downloading an inherited original's body.
                file["s3VersionId"] = "pending"
                metadata = await self._original_head(file, destination=True)
                if metadata is None:
                    raise PublicationConflict("publication_original_retained_object_missing")
                file["s3VersionId"] = metadata.get("x-amz-version-id") or "null"
                file["delivery"] = {
                    "content-type": file["contentType"],
                    "cache-control": "no-cache",
                }
                continue
            proof = retained.get(file["path"])
            if proof is not None:
                if proof["sizeBytes"] != file["sizeBytes"]:
                    raise PublicationConflict("publication_retained_object_mismatch")
                file.update(
                    {
                        key: proof[key]
                        for key in ("contentType", "checksumSha256", "localizedOutput")
                    }
                )
            metadata, body = await self._read(
                file, maximum_bytes=100_663_296 if proof is not None else 67_108_864
            )
            file.update(
                {
                    "s3VersionId": metadata.get("x-amz-version-id"),
                    "checksumSha256": hashlib.sha256(body).hexdigest(),
                    "contentType": metadata.get("content-type", "application/octet-stream"),
                    "delivery": {
                        key: metadata[key]
                        for key in (
                            "content-type",
                            "content-encoding",
                            "cache-control",
                            "x-amz-website-redirect-location",
                        )
                        if key in metadata
                    },
                }
            )
        return files

    async def apply(self, bucket: str, prefix: str, file: dict[str, Any]) -> None:
        if bucket != self.public_bucket or not prefix.startswith("releases/framework-"):
            raise PublicationConflict("publication_write_scope_invalid")
        UUID(prefix.removeprefix("releases/framework-"))
        if file.get("kind") == "original-asset":
            await self._apply_original(bucket, prefix, file)
            return
        if file["kind"] == "release-manifest":
            try:
                body = _graph_body(file)
            except ValueError as error:
                raise PublicationConflict("publication_graph_invalid") from error
            if file["document"]["namespace"] != prefix:
                raise PublicationConflict("publication_graph_scope_invalid")
            headers = {"content-type": "application/json", "cache-control": "no-cache"}
        elif file["kind"] == "copy":
            metadata, body = await self._read(
                file["source"], maximum_bytes=file.get("maximumBytes", 33_554_432)
            )
            if metadata.get("content-encoding") and "delivery" not in file["source"]:
                # Build manifests currently describe unencoded bytes. Do not
                # silently add delivery semantics absent from approved output.
                raise PublicationConflict("publication_output_encoding_unreviewed")
            headers = dict(
                file["source"].get(
                    "delivery",
                    {"content-type": file["source"]["contentType"], "cache-control": "no-cache"},
                )
            )
            # Preserve content encoding when copying built or inherited objects.
            if metadata.get("content-encoding"):
                headers["content-encoding"] = metadata["content-encoding"]
        elif (
            file["kind"] == "redirect"
            and file["location"].startswith("/")
            and not file["location"].startswith("//")
        ):
            body = self._redirect_body(file["location"])
            headers = {
                "content-type": "text/html",
                "cache-control": "no-cache",
                "x-amz-website-redirect-location": file["location"],
            }
        else:
            raise PublicationConflict("publication_operation_invalid")
        headers.update(
            {
                "if-none-match": "*",
                "x-amz-meta-opengeo-sha256": hashlib.sha256(body).hexdigest(),
                "x-amz-meta-opengeo-release": prefix.rsplit("/", 1)[1],
            }
        )
        status, _, _ = await self.aws.request(
            "s3", "PUT", f"/{bucket}/{prefix}/{file['path']}", headers=headers, body=body
        )
        if status != 412:
            _ok(status)
        # Also reconciles a lost successful PUT response; never replace another object.
        await self._verify_file(bucket, prefix, file)

    async def _verify_file(self, bucket: str, prefix: str, file: dict[str, Any]) -> None:
        if file.get("kind") == "original-asset":
            source = {
                **file["source"],
                "bucket": bucket,
                "objectKey": f"{prefix}/{file['path']}",
                "s3VersionId": "pending",
                "etag": None,
            }
            if (
                await self._original_head(source, destination=True, release=prefix.split("/")[1])
                is None
            ):
                raise PublicationConflict("publication_original_object_missing")
            return
        if file.get("kind") == "release-manifest":
            expected = _graph_body(file)
            status, headers, body = await self.aws.request(
                "s3", "GET", f"/{bucket}/{prefix}/{file['path']}", maximum=len(expected)
            )
            _ok(status)
            if (
                body != expected
                or headers.get("content-type") != "application/json"
                or headers.get("x-amz-meta-opengeo-release") != prefix.rsplit("/", 1)[1]
            ):
                raise PublicationConflict("publication_written_graph_mismatch")
            return
        source = file.get("source", {})
        if file.get("maximumBytes") == 100_663_296:
            localized_output_proof(source.get("localizedOutput"), source)
        redirect_body = self._redirect_body(file["location"]) if file["kind"] == "redirect" else b""
        size = source.get("sizeBytes", len(redirect_body))
        status, headers, body = await self.aws.request(
            "s3", "GET", f"/{bucket}/{prefix}/{file['path']}", maximum=size
        )
        _ok(status)
        expected = source.get("checksumSha256", hashlib.sha256(redirect_body).hexdigest())
        redirect = (
            source.get("delivery", {}).get("x-amz-website-redirect-location")
            if file["kind"] == "copy"
            else file["location"]
        )
        delivery = (
            source.get(
                "delivery", {"content-type": source["contentType"], "cache-control": "no-cache"}
            )
            if file["kind"] == "copy"
            else {"content-type": "text/html", "cache-control": "no-cache"}
        )
        if (
            len(body) != size
            or hashlib.sha256(body).hexdigest() != expected
            or headers.get("x-amz-meta-opengeo-release") != prefix.rsplit("/", 1)[1]
            or headers.get("x-amz-website-redirect-location") != redirect
            or any(
                headers.get(name) != delivery.get(name)
                for name in ("content-type", "content-encoding", "cache-control")
            )
        ):
            raise PublicationConflict("publication_written_object_mismatch")

    async def verify(self, plan: dict[str, Any]) -> None:
        listing = await self._listing(plan["bucket"], plan["targetPrefix"])
        if sorted(file["path"] for file in listing) != sorted(
            file["path"] for file in plan["files"]
        ):
            raise PublicationConflict("publication_written_inventory_mismatch")
        for file in plan["files"]:
            await self._verify_file(plan["bucket"], plan["targetPrefix"], file)


class CloudFrontPublicationEdge:
    def __init__(
        self, aws: PublicationAws, distribution_id: str, *, origin_access_control_id: str = ""
    ) -> None:
        self.aws, self.distribution_id = aws, distribution_id
        self.origin_access_control_id = origin_access_control_id

    @staticmethod
    def _required(element: ET.Element, name: str) -> ET.Element:
        child = element.find("{*}" + name)
        if child is None:
            raise PublicationConflict("publication_distribution_collection_invalid")
        return child

    @staticmethod
    def _collection(config: ET.Element, name: str, child: str) -> list[ET.Element]:
        collection = config.find("{*}" + name)
        if collection is None and name == "CacheBehaviors":
            return []
        if collection is None:
            raise PublicationConflict("publication_distribution_collection_invalid")
        entries = collection.findall("{*}Items/{*}" + child)
        if collection.findtext("{*}Quantity") != str(len(entries)):
            raise PublicationConflict("publication_distribution_collection_invalid")
        return entries

    @staticmethod
    def _edition_origin_id(origin: dict[str, Any]) -> str:
        return "opengeo-editions-" + hashlib.sha256(origin["origin_id"].encode()).hexdigest()[:16]

    def _edition_configuration(
        self, config: ET.Element, selected: ET.Element, origin: dict[str, Any], path: str
    ) -> tuple[ET.Element, ET.Element, bool]:
        if not self.origin_access_control_id:
            raise PublicationConflict("publication_edition_requires_private_origin")
        if not re.fullmatch(
            r"/releases/framework-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/"
            r"(?:[a-z0-9][a-z0-9-]{0,79}/){0,8}index\.html",
            path,
        ):
            raise PublicationConflict("publication_edition_path_invalid")
        origins = self._collection(config, "Origins", "Origin")
        behaviors = self._collection(config, "CacheBehaviors", "CacheBehavior")
        ids = [item.findtext("{*}Id") for item in origins]
        patterns = [(item.findtext("{*}PathPattern") or "").lstrip("/") for item in behaviors]
        if len(set(ids)) != len(ids) or len(set(patterns)) != len(patterns):
            raise PublicationConflict("publication_distribution_collection_invalid")
        # These are conservative application limits, not claims about AWS quotas.
        # Never remove an older route to make room for another edition.
        edition_id = self._edition_origin_id(origin)
        exists = edition_id in ids
        for item, existing_pattern in zip(behaviors, patterns, strict=True):
            destination = item.findtext("{*}TargetOriginId")
            if destination != origin["origin_id"] and (
                destination != edition_id
                or not re.fullmatch(
                    r"releases/framework-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/"
                    r"(?:[a-z0-9][a-z0-9-]{0,79}/){0,8}index\.html",
                    existing_pattern,
                )
            ):
                raise PublicationConflict("publication_edition_existing_route_unsupported")
            for association in ("FunctionAssociations", "LambdaFunctionAssociations"):
                attached = item.find("{*}" + association)
                if attached is not None and (
                    attached.findtext("{*}Quantity") != "0" or attached.find("{*}Items") is not None
                ):
                    raise PublicationConflict("publication_edition_rewrite_unsupported")
        if len(behaviors) >= 25 and path.lstrip("/") not in patterns:
            raise PublicationConflict("publication_edition_route_capacity")
        if len(origins) >= 5 and not exists:
            raise PublicationConflict("publication_edition_origin_capacity")
        public = copy.deepcopy(selected)
        self._required(public, "Id").text = edition_id
        origin_path = public.find("{*}OriginPath")
        if origin_path is None:
            raise PublicationConflict("publication_distribution_path_missing")
        origin_path.text = ""
        if exists and self._fingerprint(origins[ids.index(edition_id)], "") != self._fingerprint(
            public, ""
        ):
            raise PublicationConflict("publication_edition_origin_conflict")
        default = config.find("{*}DefaultCacheBehavior")
        if default is None or default.findtext("{*}ViewerProtocolPolicy") not in {
            "https-only",
            "redirect-to-https",
        }:
            raise PublicationConflict("publication_edition_behavior_invalid")
        for association in ("FunctionAssociations", "LambdaFunctionAssociations"):
            entries = default.find("{*}" + association)
            if entries is not None and (
                entries.findtext("{*}Quantity") != "0" or entries.find("{*}Items") is not None
            ):
                raise PublicationConflict("publication_edition_rewrite_unsupported")
        behavior = copy.deepcopy(default)
        namespace = config.tag.split("}")[0] + "}" if "}" in config.tag else ""
        behavior.tag = namespace + "CacheBehavior"
        pattern = ET.Element(namespace + "PathPattern")
        pattern.text = path.lstrip("/")
        behavior.insert(0, pattern)
        target = behavior.find("{*}TargetOriginId")
        if target is None:
            raise PublicationConflict("publication_edition_behavior_invalid")
        target.text = edition_id
        if pattern.text in patterns and self._fingerprint(
            behaviors[patterns.index(pattern.text)], ""
        ) != self._fingerprint(behavior, ""):
            raise PublicationConflict("publication_edition_route_conflict")
        if pattern.text in patterns and patterns.index(pattern.text) != 0:
            raise PublicationConflict("publication_edition_route_shadowed")
        return public, behavior, exists

    @staticmethod
    def _append_configuration(
        config: ET.Element, name: str, entry: ET.Element, *, first: bool = False
    ) -> None:
        namespace = config.tag.split("}")[0] + "}" if "}" in config.tag else ""
        collection = config.find("{*}" + name)
        if collection is None:
            collection = ET.Element(namespace + name)
            ET.SubElement(collection, namespace + "Quantity").text = "0"
            default = config.find("{*}DefaultCacheBehavior")
            if default is None:
                raise PublicationConflict("publication_edition_behavior_invalid")
            config.insert(list(config).index(default) + 1, collection)
        items = collection.find("{*}Items")
        if items is None:
            items = ET.SubElement(collection, namespace + "Items")
        items.insert(0 if first else len(items), entry)
        CloudFrontPublicationEdge._required(collection, "Quantity").text = str(len(items))

    def _activation_fingerprint(
        self,
        config: ET.Element,
        selected: ET.Element,
        origin: dict[str, Any],
        snapshot: dict[str, Any],
    ) -> str:
        path = snapshot.get("editionPath")
        if path is None:
            return self._fingerprint(config, origin["origin_id"])
        public, _, _ = self._edition_configuration(config, selected, origin, path)
        frozen = copy.deepcopy(config)
        collection = frozen.find("{*}CacheBehaviors")
        if collection is not None:
            items = collection.find("{*}Items")
            if items is not None:
                for item in list(items):
                    if item.findtext("{*}PathPattern") == path.lstrip("/"):
                        items.remove(item)
                self._required(collection, "Quantity").text = str(len(items))
                if not len(items) and snapshot["editionItemsAbsent"]:
                    collection.remove(items)
            if snapshot["editionBehaviorsAbsent"] and not collection.findall(
                "{*}Items/{*}CacheBehavior"
            ):
                frozen.remove(collection)
        if not snapshot["editionOriginExisted"]:
            origins = self._required(frozen, "Origins")
            items = self._required(origins, "Items")
            for item in list(items):
                if item.findtext("{*}Id") == public.findtext("{*}Id"):
                    items.remove(item)
            self._required(origins, "Quantity").text = str(len(items))
        return self._fingerprint(frozen, origin["origin_id"])

    async def _config(self, origin: dict[str, Any]) -> tuple[str, ET.Element, ET.Element]:
        if origin["distribution_id"] != self.distribution_id:
            raise PublicationConflict("publication_distribution_scope_invalid")
        status, headers, body = await self.aws.request(
            "cloudfront", "GET", f"/2020-05-31/distribution/{self.distribution_id}/config"
        )
        _ok(status)
        config = _xml(body)
        candidates = [
            item
            for item in config.findall("{*}Origins/{*}Items/{*}Origin")
            if item.findtext("{*}Id") == origin["origin_id"]
        ]
        if (
            len(candidates) != 1
            or config.findtext("{*}DefaultCacheBehavior/{*}TargetOriginId") != origin["origin_id"]
            or origin["hostname"]
            not in [item.text for item in config.findall("{*}Aliases/{*}Items/{*}CNAME")]
            or config.findtext("{*}Enabled") != "true"
        ):
            raise PublicationConflict("publication_distribution_identity_invalid")
        selected = candidates[0]
        if self.origin_access_control_id:
            expected_domain = f"{origin['bucket']}.s3.us-east-1.amazonaws.com"
            if (
                selected.findtext("{*}DomainName") != expected_domain
                or selected.findtext("{*}OriginAccessControlId") != self.origin_access_control_id
                or selected.find("{*}S3OriginConfig") is None
                or selected.findtext("{*}S3OriginConfig/{*}OriginAccessIdentity") not in (None, "")
            ):
                raise PublicationConflict("publication_private_origin_mismatch")
        elif selected.findtext("{*}DomainName") not in {
            f"{origin['bucket']}.s3-website-us-east-1.amazonaws.com",
            f"{origin['bucket']}.s3-website.us-east-1.amazonaws.com",
        }:
            raise PublicationConflict("publication_requires_reviewed_website_origin")
        if not headers.get("etag"):
            raise PublicationConflict("publication_distribution_etag_missing")
        return headers["etag"], config, selected

    @staticmethod
    def _fingerprint(config: ET.Element, origin_id: str) -> str:
        frozen = copy.deepcopy(config)
        for origin in frozen.findall("{*}Origins/{*}Items/{*}Origin"):
            if origin.findtext("{*}Id") == origin_id:
                path = origin.find("{*}OriginPath")
                if path is not None:
                    path.text = ""

        def value(element: ET.Element) -> Any:
            return [
                element.tag,
                sorted(element.attrib.items()),
                (element.text or "").strip(),
                [value(child) for child in element],
            ]

        return checksum(value(frozen))

    async def prepare(
        self, origin: dict[str, Any], previous: str, *, edition_path: str | None = None
    ) -> dict[str, Any]:
        etag, config, selected = await self._config(origin)
        if selected.findtext("{*}OriginPath") != "/" + previous:
            raise PublicationConflict("publication_public_pointer_changed")
        snapshot: dict[str, Any] = {
            "etag": etag,
            "fingerprint": self._fingerprint(config, origin["origin_id"]),
            "previousPrefix": previous,
        }
        if edition_path is not None:
            _, _, existed = self._edition_configuration(config, selected, origin, edition_path)
            if any(
                item.findtext("{*}PathPattern") == edition_path.lstrip("/")
                for item in self._collection(config, "CacheBehaviors", "CacheBehavior")
            ):
                raise PublicationConflict("publication_edition_route_already_exists")
            snapshot.update(
                editionPath=edition_path,
                editionOriginExisted=existed,
                editionBehaviorsAbsent=config.find("{*}CacheBehaviors") is None,
                editionItemsAbsent=config.find("{*}CacheBehaviors/{*}Items") is None,
            )
        return snapshot

    async def activate(
        self, origin: dict[str, Any], snapshot: dict[str, Any], target: str, review: UUID
    ) -> dict[str, Any] | None:
        etag, config, selected = await self._config(origin)
        edition_path = snapshot.get("editionPath")
        if edition_path is not None and not edition_path.startswith(f"/{target}/"):
            raise PublicationConflict("publication_edition_path_invalid")
        if target != f"releases/framework-{review}":
            raise PublicationConflict("publication_plan_identity_invalid")
        if (
            self._activation_fingerprint(config, selected, origin, snapshot)
            != snapshot["fingerprint"]
        ):
            raise PublicationConflict("publication_distribution_changed")
        path = selected.find("{*}OriginPath")
        if path is None:
            raise PublicationConflict("publication_distribution_path_missing")
        if path.text != "/" + target:
            if path.text != "/" + snapshot["previousPrefix"] or etag != snapshot["etag"]:
                raise PublicationConflict("publication_public_pointer_changed")
            path.text = "/" + target
            if edition_path is not None:
                public, behavior, existed = self._edition_configuration(
                    config, selected, origin, edition_path
                )
                if not existed:
                    self._append_configuration(config, "Origins", public)
                self._append_configuration(config, "CacheBehaviors", behavior, first=True)
            status, _, _ = await self.aws.request(
                "cloudfront",
                "PUT",
                f"/2020-05-31/distribution/{self.distribution_id}/config",
                headers={"if-match": etag, "content-type": "application/xml"},
                body=ET.tostring(config, encoding="utf-8"),
            )
            if status == 412:
                return None  # Reobserve, never adopt a fresh ETag for another update.
            _ok(status)
            return None
        if edition_path is not None and not any(
            item.findtext("{*}PathPattern") == edition_path.lstrip("/")
            for item in self._collection(config, "CacheBehaviors", "CacheBehavior")
        ):
            raise PublicationConflict("publication_edition_route_missing")
        status, _, body = await self.aws.request(
            "cloudfront", "GET", f"/2020-05-31/distribution/{self.distribution_id}"
        )
        _ok(status)
        if _xml(body).findtext("{*}Status") != "Deployed":
            return None
        invalidation = ET.Element(
            "InvalidationBatch", xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/"
        )
        paths = ET.SubElement(invalidation, "Paths")
        ET.SubElement(paths, "Quantity").text = "1"
        ET.SubElement(ET.SubElement(paths, "Items"), "Path").text = "/*"
        ET.SubElement(invalidation, "CallerReference").text = f"studio-framework-{review}"
        status, _, body = await self.aws.request(
            "cloudfront",
            "POST",
            f"/2020-05-31/distribution/{self.distribution_id}/invalidation",
            headers={"content-type": "application/xml"},
            body=ET.tostring(invalidation, encoding="utf-8"),
        )
        _ok(status)
        document = _xml(body)
        if document.findtext("{*}Status") != "Completed":
            return None
        current_etag, current_config, current_origin = await self._config(origin)
        if (
            current_origin.findtext("{*}OriginPath") != "/" + target
            or self._activation_fingerprint(current_config, current_origin, origin, snapshot)
            != snapshot["fingerprint"]
            or (
                edition_path is not None
                and not any(
                    item.findtext("{*}PathPattern") == edition_path.lstrip("/")
                    for item in self._collection(current_config, "CacheBehaviors", "CacheBehavior")
                )
            )
        ):
            raise PublicationConflict("publication_public_pointer_changed")
        receipt = {
            "distributionId": self.distribution_id,
            "originId": origin["origin_id"],
            "etag": current_etag,
            "previousPrefix": snapshot["previousPrefix"],
            "targetPrefix": target,
            "status": "Deployed",
            "invalidationId": document.findtext("{*}Id"),
            "invalidationStatus": "Completed",
        }
        if edition_path is not None:
            receipt["editionPath"] = edition_path
        return receipt

    async def withdraw(self, claim: dict[str, Any]) -> dict[str, Any] | None:
        """Monotonic origin denial; preserve bytes and resume one cache invalidation.

        Tag sets are exclusively owned by the publisher under the origin lease.
        Unknown existing tags stop the operation instead of erasing metadata.
        No object content, policy or distribution configuration is written here.
        """
        if not self.origin_access_control_id:
            raise PublicationConflict("publication_withdrawal_requires_private_origin")
        objects = _withdrawal_objects(claim)
        origin = claim["origin"]
        deadline = asyncio.get_running_loop().time() + 180
        attempts = 0

        def budget() -> None:
            nonlocal attempts
            if attempts >= 80 or asyncio.get_running_loop().time() >= deadline:
                raise _WithdrawalPending()
            attempts += 1

        async def request(service: str, method: str, path: str, **kwargs: Any) -> Any:
            budget()
            return await self.aws.request(service, method, path, **kwargs)

        async def configuration() -> tuple[ET.Element, str]:
            budget()
            _, config, selected = await self._config(origin)
            if selected.findtext("{*}OriginPath") != "/" + origin["active_release_prefix"]:
                raise PublicationConflict("publication_withdrawal_pointer_changed")
            if config.findtext("{*}CustomErrorResponses/{*}Quantity", "0") != "0":
                raise PublicationConflict("publication_withdrawal_error_rewrite_unsupported")
            if config.findtext("{*}OriginGroups/{*}Quantity", "0") != "0":
                raise PublicationConflict("publication_withdrawal_failover_unsupported")
            origins = self._collection(config, "Origins", "Origin")
            ids = [item.findtext("{*}Id") for item in origins]
            edition_id = self._edition_origin_id(origin)
            if len(ids) != len(set(ids)):
                raise PublicationConflict("publication_distribution_collection_invalid")
            for item in origins:
                if item.findtext("{*}Id") == edition_id:
                    expected = copy.deepcopy(selected)
                    self._required(expected, "Id").text = edition_id
                    self._required(expected, "OriginPath").text = ""
                    if self._fingerprint(item, "") != self._fingerprint(expected, ""):
                        raise PublicationConflict("publication_edition_origin_conflict")
            behaviors = [
                self._required(config, "DefaultCacheBehavior"),
                *self._collection(config, "CacheBehaviors", "CacheBehavior"),
            ]
            for behavior in behaviors:
                if behavior.findtext("{*}TargetOriginId") not in {origin["origin_id"], edition_id}:
                    raise PublicationConflict("publication_withdrawal_route_unsupported")
                for name in ("FunctionAssociations", "LambdaFunctionAssociations"):
                    attached = behavior.find("{*}" + name)
                    if attached is not None and (
                        attached.findtext("{*}Quantity") != "0"
                        or attached.find("{*}Items") is not None
                    ):
                        raise PublicationConflict("publication_withdrawal_rewrite_unsupported")
            return config, self._fingerprint(config, "")

        async def forwarding(config: ET.Element) -> None:
            # Reject versionId/presigned-query forwarding, including policies
            # inherited by exact immutable edition behaviors.
            policies: set[tuple[str, str]] = set()
            for behavior in [
                self._required(config, "DefaultCacheBehavior"),
                *self._collection(config, "CacheBehaviors", "CacheBehavior"),
            ]:
                cache = behavior.findtext("{*}CachePolicyId")
                legacy = behavior.find("{*}ForwardedValues")
                if cache:
                    policies.add(("cache-policy", cache))
                elif legacy is None or legacy.findtext("{*}QueryString") != "false":
                    raise PublicationConflict("publication_withdrawal_query_forwarding")
                origin_policy = behavior.findtext("{*}OriginRequestPolicyId")
                if origin_policy:
                    policies.add(("origin-request-policy", origin_policy))
            if len(policies) > 8:
                raise PublicationConflict("publication_withdrawal_policy_limit")
            for kind, identity in sorted(policies):
                if not re.fullmatch(r"[A-Za-z0-9-]{1,128}", identity):
                    raise PublicationConflict("publication_withdrawal_policy_invalid")
                status, _, body = await request(
                    "cloudfront", "GET", f"/2020-05-31/{kind}/{identity}"
                )
                _ok(status)
                if _xml(body).findtext(".//{*}QueryStringsConfig/{*}QueryStringBehavior") != "none":
                    raise PublicationConflict("publication_withdrawal_query_forwarding")

        async def fence(account: str, distribution_arn: str) -> str:
            headers = {"x-amz-expected-bucket-owner": account}
            status, _, body = await request(
                "s3",
                "GET",
                f"/{origin['bucket']}",
                query={"publicAccessBlock": ""},
                headers=headers,
            )
            _ok(status)
            block = _xml(body)
            if any(
                block.findtext("{*}" + key) != "true"
                for key in (
                    "BlockPublicAcls",
                    "IgnorePublicAcls",
                    "BlockPublicPolicy",
                    "RestrictPublicBuckets",
                )
            ):
                raise PublicationConflict("publication_withdrawal_public_bucket")
            status, _, body = await request(
                "s3",
                "GET",
                f"/{origin['bucket']}",
                query={"policy": ""},
                headers=headers,
                maximum=20_480,
            )
            _ok(status)
            try:
                policy = json.loads(body)
                statements = policy["Statement"]
                if not isinstance(statements, list) or any(
                    not isinstance(s, dict) for s in statements
                ):
                    raise ValueError()
                tagged = {s["Sid"]: s for s in statements if "Sid" in s}
                if len(tagged) != sum("Sid" in s for s in statements):
                    raise ValueError()
                role = tagged["DenyFrameworkPublicationTaggingOutsidePublisher"]["Condition"][
                    "ArnNotEquals"
                ]["aws:PrincipalArn"]
                if not isinstance(role, str) or not re.fullmatch(
                    rf"arn:aws:iam::{account}:role/[A-Za-z0-9+=,.@_/-]{{1,512}}", role
                ):
                    raise ValueError()
                for expected in withdrawal_policy_statements(
                    origin["bucket"], distribution_arn, role
                ):
                    if tagged.get(expected["Sid"]) != expected:
                        raise ValueError()
                # The OAC fence must not be bypassable through a direct public
                # S3 URL. Public ACLs are ignored; anonymous policies fail closed.
                for statement in statements:
                    if statement.get("Effect") != "Allow":
                        continue
                    principal = statement.get("Principal")
                    if (
                        "NotPrincipal" in statement
                        or principal == "*"
                        or not isinstance(principal, dict)
                    ):
                        raise ValueError()
                    if any("*" in str(value) for value in principal.values()):
                        raise ValueError()
            except (ValueError, TypeError, KeyError) as error:
                raise PublicationConflict("publication_withdrawal_fence_invalid") from error
            return checksum(policy)

        async def head(item: dict[str, Any], account: str) -> str:
            status, metadata, _ = await request(
                "s3",
                "HEAD",
                f"/{item['bucket']}/{item['key']}",
                headers={"x-amz-expected-bucket-owner": account},
            )
            _ok(status)
            version = metadata.get("x-amz-version-id", "null")
            if (
                not isinstance(version, str)
                or metadata.get("x-amz-meta-opengeo-sha256") != item["checksumSha256"]
                or metadata.get("x-amz-meta-opengeo-release") != item["release"]
                or metadata.get("content-length") != str(item["sizeBytes"])
                or metadata.get("content-type") != item.get("contentType", "text/html")
                or not metadata.get("etag")
                or not re.fullmatch(r"[A-Za-z0-9+/_=.-]{1,1024}", version)
            ):
                raise PublicationConflict("publication_withdrawal_object_changed")
            return version

        async def tags(item: dict[str, Any], version: str, account: str) -> bool:
            status, metadata, body = await request(
                "s3",
                "GET",
                f"/{item['bucket']}/{item['key']}",
                query={"tagging": "", "versionId": version},
                headers={"x-amz-expected-bucket-owner": account},
                maximum=8192,
            )
            _ok(status)
            if metadata.get("x-amz-version-id", version) != version:
                raise PublicationConflict("publication_withdrawal_object_changed")
            document = _xml(body)
            entries = document.findall("{*}TagSet/{*}Tag")
            if document.find("{*}TagSet") is None or len(entries) > 1:
                raise PublicationConflict("publication_withdrawal_unknown_tags")
            if not entries:
                return False
            if (
                entries[0].findtext("{*}Key") != "opengeo-withdrawn"
                or entries[0].findtext("{*}Value") != "true"
            ):
                raise PublicationConflict("publication_withdrawal_unknown_tags")
            return True

        try:
            config, fingerprint = await configuration()
            await forwarding(config)
            status, _, body = await request(
                "cloudfront", "GET", f"/2020-05-31/distribution/{self.distribution_id}"
            )
            _ok(status)
            distribution = _xml(body)
            distribution_arn = distribution.findtext("{*}ARN", "")
            identity = re.fullmatch(
                rf"arn:aws:cloudfront::([0-9]{{12}}):distribution/{re.escape(self.distribution_id)}",
                distribution_arn,
            )
            if identity is None:
                raise PublicationConflict("publication_distribution_identity_invalid")
            if distribution.findtext("{*}Status") != "Deployed":
                return None
            account = identity[1]
            policy_hash = await fence(account, distribution_arn)
            pinned = []
            # Preflight every tag set before the first monotonic write.
            for item in objects:
                version = await head(item, account)
                pinned.append((item, version, await tags(item, version, account)))
            for item, version, withdrawn in pinned:
                if not withdrawn:
                    document = ET.Element(
                        "Tagging", xmlns="http://s3.amazonaws.com/doc/2006-03-01/"
                    )
                    tag = ET.SubElement(ET.SubElement(document, "TagSet"), "Tag")
                    ET.SubElement(tag, "Key").text = "opengeo-withdrawn"
                    ET.SubElement(tag, "Value").text = "true"
                    encoded = ET.tostring(document, encoding="utf-8")
                    status, _, _ = await request(
                        "s3",
                        "PUT",
                        f"/{item['bucket']}/{item['key']}",
                        query={"tagging": "", "versionId": version},
                        headers={
                            "x-amz-expected-bucket-owner": account,
                            "content-type": "application/xml",
                            "content-md5": base64.b64encode(
                                hashlib.md5(encoded, usedforsecurity=False).digest()
                            ).decode(),
                        },
                        body=encoded,
                    )
                    _ok(status)
                    if not await tags(item, version, account):
                        raise PublicationConflict("publication_withdrawal_tag_unconfirmed")
            invalidation = ET.Element(
                "InvalidationBatch", xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/"
            )
            paths = ET.SubElement(invalidation, "Paths")
            ET.SubElement(paths, "Quantity").text = "1"
            ET.SubElement(ET.SubElement(paths, "Items"), "Path").text = "/*"
            ET.SubElement(
                invalidation, "CallerReference"
            ).text = f"studio-framework-withdraw-{claim['review_id']}"
            status, _, body = await request(
                "cloudfront",
                "POST",
                f"/2020-05-31/distribution/{self.distribution_id}/invalidation",
                headers={"content-type": "application/xml"},
                body=ET.tostring(invalidation, encoding="utf-8"),
            )
            _ok(status)
            result = _xml(body)
            if result.findtext("{*}Status") != "Completed":
                return None
            invalidation_id = result.findtext("{*}Id", "")
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", invalidation_id):
                raise PublicationConflict("publication_withdrawal_invalidation_invalid")
            final_config, final = await configuration()
            if final != fingerprint or await fence(account, distribution_arn) != policy_hash:
                raise PublicationConflict("publication_withdrawal_fence_changed")
            await forwarding(final_config)
            status, _, body = await request(
                "cloudfront", "GET", f"/2020-05-31/distribution/{self.distribution_id}"
            )
            _ok(status)
            observed = _xml(body)
            if (
                observed.findtext("{*}Status") != "Deployed"
                or observed.findtext("{*}ARN") != distribution_arn
            ):
                return None
            for item, version, _ in pinned:
                if await head(item, account) != version or not await tags(item, version, account):
                    raise PublicationConflict("publication_withdrawal_object_changed")
            if asyncio.get_running_loop().time() >= deadline:
                return None
            return {
                "schema": "opengeo.framework-publication-revocation-receipt.1.0.0",
                "reviewId": claim["review_id"],
                "targetPrefix": claim["target_prefix"],
                "originId": origin["id"],
                "confirmed": True,
                "delivery": "s3-withdrawal-tag-and-cloudfront-invalidation",
                "distributionId": self.distribution_id,
                "policySHA256": policy_hash,
                "invalidationId": invalidation_id,
                "invalidationStatus": "Completed",
                "objects": [
                    {"key": item["key"], "versionId": version} for item, version, _ in pinned
                ],
                "cacheContract": (
                    "Previously downloaded browser or proxy copies remain outside server control"
                ),
            }
        except _WithdrawalPending:
            return None
