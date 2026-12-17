"""Exact originals use bounded verified transfers outside compilation."""

import asyncio
import hashlib
import io
import tempfile
from copy import deepcopy
from types import SimpleNamespace
from uuid import UUID

import pytest

from opengeo_api.framework_publication_aws import (
    PublicationDependencyUnavailable,
    S3PublicationStorage,
    _withdrawal_objects,
)
from opengeo_api.framework_publisher import (
    PublicationConflict,
    _jsonb_checksum,
    checksum,
    plan_publication,
)
from opengeo_api.publication_original_assets import (
    ORIGINAL_ACKNOWLEDGMENT,
    ORIGINAL_APPROVAL_SCHEMA,
    original_asset_pin,
    original_asset_public_manifest,
    original_asset_source,
)


def original():
    session = str(UUID(int=40))
    return {
        "sessionId": session,
        "ordinal": 7,
        "originalPath": "archives/city.tar",
        "path": "data/living-boston-city.tar",
        "bucket": "archive-private",
        "key": f"private/uploads/{session}/originals/archives/city.tar",
        "versionId": "source-v1",
        "expectedBucketOwner": "123456789012",
        "region": "us-east-1",
        "checksumSha256": "c" * 64,
        "sizeBytes": 204_677_120,
        "contentType": "application/x-tar",
        "license": "ODbL-1.0",
        "attribution": "Original author and OpenStreetMap contributors",
        "terms": "ODbL 1.0; retain separate component terms and source attribution.",
        "acknowledgment": ORIGINAL_ACKNOWLEDGMENT,
    }


def fixture():
    from test_framework_publisher import native_fixture

    args = native_fixture()
    request = args["build_request"]
    manifest = {
        "schemaVersion": ORIGINAL_APPROVAL_SCHEMA,
        "organizationId": str(args["organization_id"]),
        "projectId": str(args["project_id"]),
        "sourceProjectId": str(args["source_project_id"]),
        "sourceRevisionId": request["sourceRevisionId"],
        "sourceManifestChecksumSha256": request["sourceManifestChecksumSha256"],
        "compilerImageDigest": request["compilerImageDigest"],
        "outputProfile": "default-32m",
        "artifactInputsChecksumSha256": None,
        "dataAttachments": [],
        "archiveRights": [],
        "artifacts": [],
        "originalAssets": [original()],
    }
    args["input_distribution"] = {
        "id": str(UUID(int=41)),
        "manifest": manifest,
        "manifest_checksum_sha256": _jsonb_checksum(manifest),
    }
    return args


def original_entry():
    return next(
        file for file in plan_publication(**fixture())["files"] if file["kind"] == "original-asset"
    )


def standard_fixture():
    args = fixture()
    request = args["build_request"]
    request.update(
        schemaVersion="opengeo.observable-build-request.1.0.0",
        frameworkVersion="1.13.4",
        networkPolicy="deny_all",
    )
    request.pop("outputRepresentation")
    args["build_result"].update(
        schemaVersion="opengeo.observable-build-result.1.0.0",
        requestChecksumSha256=_jsonb_checksum(request),
    )
    args["build_result"].pop("outputRepresentation")
    args["build_result"].pop("localizedOutput")
    index = args["build_result"]["outputManifest"]["files"][0]
    for path, mime in [("city-view.html", "text/html"), ("_observablehq/theme.css", "text/css")]:
        args["build_result"]["outputManifest"]["files"].append(
            {
                **index,
                "path": "dist/" + path,
                "objectKey": args["build_result"]["outputPrefix"] + path,
                "contentType": mime,
            }
        )
    args["build_result"]["routeManifest"].append(
        {"file": "dist/city-view.html", "path": "/city-view"}
    )
    args["private_origin"] = True
    return args


def test_standard_framework_two_page_preview_accepts_original_outside_32mb_output():
    args = standard_fixture()
    plan = plan_publication(**args)
    assert "editionPath" not in plan
    assert len([entry for entry in plan["files"] if entry["kind"] == "original-asset"]) == 1
    assert any(entry["path"].endswith("city-view.html") for entry in plan["files"])
    assert args["build_request"]["resourceLimits"]["maxOutputBytes"] == 33_554_432


def test_standard_original_tree_withdrawal_includes_css_and_two_pages_and_archive():
    args = standard_fixture()
    plan = plan_publication(**args)
    # The SQL withdrawal projection supplies only files owned by this mount.
    plan["files"] = [
        entry
        for entry in plan["files"]
        if entry["path"].startswith(args["mount_path"].lstrip("/"))
        or entry["path"] in {args["mount_path"].strip("/"), args["mount_path"].strip("/") + ".html"}
    ]
    claim = {
        "review_id": str(args["review_id"]),
        "target_prefix": plan["targetPrefix"],
        "mount_path": args["mount_path"],
        "origin": {"bucket": "public", "active_release_prefix": plan["targetPrefix"]},
        "reserved_mounts": list(args["reserved_mounts"]),
        "is_current_mount_edition": True,
        "current_mount_review_id": str(args["review_id"]),
        "target_plan": plan,
        "current_release_plan": deepcopy(plan),
    }
    objects = _withdrawal_objects(claim)
    assert any(item["contentType"] == "text/css" for item in objects)
    assert any(item["contentType"] == "application/x-tar" for item in objects)
    changed = next(
        entry for entry in claim["current_release_plan"]["files"] if entry["kind"] == "copy"
    )
    changed["source"]["checksumSha256"] = "f" * 64
    with pytest.raises(PublicationConflict):
        _withdrawal_objects(claim)


def test_205mb_original_does_not_change_source_or_compiler_limits_and_public_index_is_closed():
    args = fixture()
    before = deepcopy(args["build_request"])
    plan = plan_publication(**args)
    entry = next(file for file in plan["files"] if file["kind"] == "original-asset")
    assert args["build_request"] == before
    assert args["build_request"]["resourceLimits"]["maxOutputBytes"] == 33_554_432
    assert entry["source"]["sizeBytes"] == 204_677_120
    public = original_asset_public_manifest([entry["source"]["originalAsset"]])[0]
    assert set(public) == {
        "path",
        "sizeBytes",
        "checksumSha256",
        "contentType",
        "license",
        "attribution",
        "terms",
    }
    assert public["license"] == "ODbL-1.0"
    assert "sessionId" not in public and "bucket" not in public and "key" not in public


@pytest.mark.parametrize(
    "change",
    ["checksum", "revision", "compiler", "revoked", "license", "path", "bytes", "extra", "binding"],
)
def test_original_plan_rejects_changed_approval_or_unbounded_asset(change):
    args = fixture()
    approval = args["input_distribution"]
    manifest = approval["manifest"]
    asset = manifest["originalAssets"][0]
    if change == "checksum":
        approval["manifest_checksum_sha256"] = "d" * 64
    elif change == "revision":
        manifest["sourceRevisionId"] = str(UUID(int=99))
    elif change == "compiler":
        manifest["compilerImageDigest"] = "sha256:" + "f" * 64
    elif change == "revoked":
        approval["revoked"] = True
    elif change == "license":
        asset["license"] = "Unknown"
    elif change == "path":
        asset["path"] = "../other/city.tar"
    elif change == "bytes":
        asset["sizeBytes"] = 268_435_457
    elif change == "extra":
        manifest["extra"] = True
    elif change == "binding":
        manifest["dataAttachments"] = [{"path": "city.tar"}]
    if change != "checksum":
        approval["manifest_checksum_sha256"] = _jsonb_checksum(manifest)
    with pytest.raises(PublicationConflict):
        plan_publication(**args)


def test_original_alias_keeps_exact_canonical_storage_pin():
    asset = original()
    asset["originalPath"] = "archives/alias.tar"
    assert original_asset_pin(asset)["key"].endswith("/originals/archives/city.tar")


PAYLOAD = b"bounded original fixture" * 13


def upload_entry():
    entry = original_entry()
    for pin in (entry["source"], entry["source"]["originalAsset"]):
        pin["sizeBytes"] = len(PAYLOAD)
        pin["checksumSha256"] = hashlib.sha256(PAYLOAD).hexdigest()
    return entry


class UploadAws:
    def __init__(self, *, lost_response=False, race=False):
        self.calls, self.spools, self.writes = [], [], 0
        self.destination, self.lost_response, self.race = None, lost_response, race
        self.missing_destination_status = 403
        self.download_hash = hashlib.sha256(PAYLOAD).hexdigest()
        self.source = {
            "content-length": str(len(PAYLOAD)),
            "x-amz-meta-sha256": self.download_hash,
            "x-amz-version-id": "source-v1",
            "x-amz-server-side-encryption": "AES256",
            "etag": '\"source-etag\"',
        }

    async def request(self, service, method, path, **kwargs):
        self.calls.append((method, path, kwargs))
        assert service == "s3"
        if method == "HEAD":
            if path.startswith("/archive-private/"):
                return 200, self.source, b""
            return (200, self.destination, b"") if self.destination else (
                self.missing_destination_status, {}, b""
            )
        if method == "GET":
            assert kwargs["query"] == {"versionId": "source-v1"}
            assert kwargs["headers"] == {
                "if-match": '\"source-etag\"', "x-amz-expected-bucket-owner": "123456789012"
            }
            spool = kwargs["response_file"]
            self.spools.append(spool)
            spool.write(PAYLOAD)
            spool.flush()
            return 200, {
                **self.source, "opengeo-stream-sha256": self.download_hash,
                "opengeo-stream-size": str(len(PAYLOAD)),
            }, b""
        assert method == "PUT"
        headers = kwargs["headers"]
        assert headers["if-none-match"] == "*"
        assert not any("copy" in key or "tagging" in key or "annotation" in key for key in headers)
        assert kwargs["body_size"] == len(PAYLOAD)
        assert kwargs["body_sha256"] == hashlib.sha256(PAYLOAD).hexdigest()
        assert kwargs["body_file"].read() == PAYLOAD
        self.destination = {
            **{k: v for k, v in headers.items() if k.startswith("x-amz-")},
            "content-length": str(len(PAYLOAD)), "content-type": headers["content-type"],
            "cache-control": headers["cache-control"], "x-amz-version-id": "destination-v1",
            "etag": '\"destination-etag\"',
        }
        if self.race:
            return 412, {}, b""
        self.writes += 1
        if self.lost_response:
            self.lost_response = False
            raise TimeoutError("Upload succeeded but response was lost")
        return 200, {}, b""


def apply_upload(aws):
    asyncio.run(S3PublicationStorage(aws, "private", "public").apply(
        "public", "releases/framework-" + str(UUID(int=1)), upload_entry()
    ))


def test_stream_lost_response_reconciles_without_another_download_or_upload():
    aws = UploadAws(lost_response=True)
    with pytest.raises(TimeoutError):
        apply_upload(aws)
    assert all(spool.closed for spool in aws.spools)
    apply_upload(aws)
    assert [method for method, _, _ in aws.calls].count("GET") == 1
    assert [method for method, _, _ in aws.calls].count("PUT") == 1
    assert aws.writes == 1


def test_stream_initial403_is_conditional_and412_is_exactly_reconciled():
    aws = UploadAws(race=True)
    apply_upload(aws)
    assert [method for method, _, _ in aws.calls] == ["HEAD", "HEAD", "GET", "PUT", "HEAD"]
    assert aws.writes == 0
    assert all(spool.closed for spool in aws.spools)


@pytest.mark.parametrize("field", ["x-amz-meta-sha256", "x-amz-version-id", "content-length"])
def test_changed_original_head_prevents_stream(field):
    aws = UploadAws()
    aws.source[field] = "changed"
    with pytest.raises(PublicationConflict):
        apply_upload(aws)
    assert not aws.spools


def test_stream_hash_mismatch_prevents_upload_and_cleans_spool():
    aws = UploadAws()
    aws.download_hash = "0" * 64
    with pytest.raises(PublicationConflict):
        apply_upload(aws)
    assert not any(method == "PUT" for method, _, _ in aws.calls)
    assert all(spool.closed for spool in aws.spools)


@pytest.mark.parametrize("missing_status", [403, 404])
def test_stream_final_missing_destination_is_never_accepted(missing_status):
    class DisappearingUpload(UploadAws):
        async def request(self, service, method, path, **kwargs):
            result = await super().request(service, method, path, **kwargs)
            if method == "PUT":
                self.destination = None
            return result
    aws = DisappearingUpload()
    aws.missing_destination_status = missing_status
    with pytest.raises((PublicationConflict, PublicationDependencyUnavailable)):
        apply_upload(aws)
    assert all(spool.closed for spool in aws.spools)


def test_stream_foreign_destination_fails_before_transfer():
    aws = UploadAws()
    aws.destination = {"content-length": str(len(PAYLOAD)), "x-amz-meta-opengeo-sha256": "wrong"}
    with pytest.raises(PublicationConflict):
        apply_upload(aws)
    assert not aws.spools and aws.writes == 0


@pytest.mark.parametrize("version", [None, "null"])
def test_private_original_still_requires_real_version_in_pin_and_head(version):
    asset = original()
    asset["versionId"] = version
    with pytest.raises(ValueError, match="publication_original_asset_invalid"):
        original_asset_pin(asset)
    aws = UploadAws()
    if version is None:
        aws.source.pop("x-amz-version-id")
    else:
        aws.source["x-amz-version-id"] = version
    with pytest.raises(PublicationConflict, match="publication_original_object_mismatch"):
        apply_upload(aws)
    assert [method for method, _, _ in aws.calls] == ["HEAD"]


@pytest.mark.parametrize("version", [None, "null", "destination-v1"])
def test_existing_public_original_reuses_strict_head_without_transfer(version):
    aws = UploadAws()
    apply_upload(aws)
    if version is None:
        aws.destination.pop("x-amz-version-id")
    else:
        aws.destination["x-amz-version-id"] = version
    aws.calls.clear()
    apply_upload(aws)
    assert [method for method, _, _ in aws.calls] == ["HEAD", "HEAD"]
    assert aws.calls[0][2]["query"] == {"versionId": "source-v1"}
    assert aws.calls[1][2]["query"] == {}
    assert aws.writes == 1


@pytest.mark.parametrize("field", [
    "etag", "content-length", "content-type", "cache-control", "content-encoding",
    "x-amz-meta-opengeo-sha256", "x-amz-meta-opengeo-original-asset",
    "x-amz-meta-opengeo-original-approval", "x-amz-meta-opengeo-release",
    "x-amz-server-side-encryption", "x-amz-server-side-encryption-aws-kms-key-id",
    "x-amz-server-side-encryption-bucket-key-enabled",
])
def test_unversioned_public_destination_keeps_full_proof_and_encryption(field):
    aws = UploadAws()
    apply_upload(aws)
    aws.destination.pop("x-amz-version-id")
    aws.destination[field] = "changed"
    aws.calls.clear()
    with pytest.raises(PublicationConflict, match="publication_original_object_mismatch"):
        apply_upload(aws)
    assert [method for method, _, _ in aws.calls] == ["HEAD", "HEAD"]
    assert aws.writes == 1


def inherited_entry():
    entry = upload_entry()
    entry["source"].update(
        bucket="public", objectKey="releases/old/" + entry["path"],
        s3VersionId="null", etag='\"inherited-etag\"',
    )
    return entry


@pytest.mark.parametrize("etag", [None, "", "*", "unquoted", 'W/"weak"'])
def test_public_null_source_requires_strong_etag(etag):
    source = inherited_entry()["source"]
    source["etag"] = etag
    with pytest.raises(ValueError, match="publication_original_asset_invalid"):
        original_asset_source(source, public_bucket="public")


class InheritedUploadAws(UploadAws):
    def __init__(self, *, downloaded=None):
        super().__init__()
        entry = inherited_entry()
        source = entry["source"]
        self.inherited = {
            "content-length": str(len(PAYLOAD)), "content-type": "application/x-tar",
            "cache-control": "no-cache", "etag": source["etag"],
            "x-amz-server-side-encryption": "AES256",
            "x-amz-meta-opengeo-sha256": self.download_hash,
            "x-amz-meta-opengeo-original-asset": checksum(source["originalAsset"]),
            "x-amz-meta-opengeo-original-approval": source["originalApproval"][
                "manifestChecksumSha256"
            ],
            "x-amz-meta-opengeo-release": "old",
        }
        self.downloaded = downloaded or {}
        self.inherited_path = "/public/" + source["objectKey"]

    async def request(self, service, method, path, **kwargs):
        if path != self.inherited_path:
            result = await super().request(service, method, path, **kwargs)
            if method == "PUT":
                self.destination.pop("x-amz-version-id")
            return result
        self.calls.append((method, path, kwargs))
        assert service == "s3" and method in {"HEAD", "GET"}
        # The null sentinel must not require GetObjectVersion permission.
        assert kwargs["query"] == {}
        assert kwargs["headers"] == {"if-match": '\"inherited-etag\"'}
        if method == "HEAD":
            return 200, dict(self.inherited), b""
        spool = kwargs["response_file"]
        self.spools.append(spool)
        spool.write(PAYLOAD)
        spool.flush()
        return 200, {
            **self.inherited, "opengeo-stream-sha256": self.download_hash,
            "opengeo-stream-size": str(len(PAYLOAD)), **self.downloaded,
        }, b""


def test_inherited_public_null_stream_uses_if_match_hash_and_conditional_put():
    aws = InheritedUploadAws()
    asyncio.run(S3PublicationStorage(aws, "private", "public").apply(
        "public", "releases/framework-" + str(UUID(int=2)), inherited_entry()
    ))
    assert [method for method, _, _ in aws.calls] == ["HEAD", "HEAD", "GET", "PUT", "HEAD"]
    assert aws.writes == 1
    assert all(spool.closed for spool in aws.spools)


@pytest.mark.parametrize("field", [
    "opengeo-stream-sha256", "opengeo-stream-size", "x-amz-version-id", "etag",
    "x-amz-meta-opengeo-original-asset", "x-amz-meta-opengeo-original-approval",
    "x-amz-meta-opengeo-release", "x-amz-server-side-encryption",
])
def test_inherited_public_null_changed_get_prevents_put(field):
    aws = InheritedUploadAws(downloaded={field: "changed"})
    with pytest.raises(PublicationConflict, match="publication_original_object_mismatch"):
        asyncio.run(S3PublicationStorage(aws, "private", "public").apply(
            "public", "releases/framework-" + str(UUID(int=2)), inherited_entry()
        ))
    assert not any(method == "PUT" for method, _, _ in aws.calls)
    assert all(spool.closed for spool in aws.spools)


def test_inventory_retains_unversioned_original_as_etag_conditioned_null_pin(monkeypatch):
    entry = inherited_entry()
    aws = InheritedUploadAws()
    storage = S3PublicationStorage(aws, "private", "public")
    async def listing(bucket, prefix):
        assert bucket == "public" and prefix == "releases/old"
        return [{
            "path": entry["path"], "bucket": bucket,
            "objectKey": "releases/old/" + entry["path"], "sizeBytes": len(PAYLOAD),
            "etag": '\"inherited-etag\"',
        }]
    monkeypatch.setattr(storage, "_listing", listing)
    files = asyncio.run(storage.inventory(
        "public", "releases/old", previous_release_plan={
            "schema": "opengeo.framework-publication-plan.1.0.0",
            "bucket": "public", "targetPrefix": "releases/old", "files": [entry],
        }
    ))
    assert len(files) == 1
    assert files[0]["s3VersionId"] == "null"
    assert files[0]["etag"] == '\"inherited-etag\"'
    assert original_asset_source(files[0], public_bucket="public") == (
        entry["source"]["originalAsset"]
    )
    assert [method for method, _, _ in aws.calls] == ["HEAD"]


class StreamResponse(io.BytesIO):
    def __init__(self, data, expected):
        super().__init__(data)
        self.headers, self.status, self.read_sizes = {"content-length": str(expected)}, 200, []
    def read(self, size=-1):
        assert 0 < size <= 1_048_576
        self.read_sizes.append(size)
        return super().read(size)


@pytest.mark.parametrize("difference", [-1, 0, 1])
def test_stream_transport_bounded_chunks_and_exact_size(difference, monkeypatch):
    from opengeo_api.framework_publication_aws import PublicationAws
    size = 2_097_169
    response = StreamResponse(b"x" * (size + difference), size)
    opener = SimpleNamespace(open=lambda request, timeout: response)
    credentials = SimpleNamespace(load=lambda: SimpleNamespace(
        access_key_id="fixture", secret_access_key="fixture", session_token=None
    ))
    monkeypatch.setattr("opengeo_api.framework_publication_aws.build_opener", lambda *args: opener)
    with tempfile.TemporaryFile() as target:
        def download():
            return PublicationAws("us-east-1", credentials)._request(
                "s3", "GET", "/fixture/key", {}, {}, b"", size, response_file=target
            )
        if difference:
            with pytest.raises((PublicationConflict, PublicationDependencyUnavailable)):
                download()
        else:
            status, metadata, body = download()
            assert status == 200 and body == b""
            assert metadata["opengeo-stream-sha256"] == hashlib.sha256(b"x" * size).hexdigest()
        assert target.tell() <= size
        assert max(response.read_sizes) <= 1_048_576


def test_stream_transport_signed_length_hash_and_bounded_file_reader(monkeypatch):
    from opengeo_api.framework_publication_aws import PublicationAws
    captured = []
    def open_request(request, timeout):
        captured.append(request)
        assert request.get_header("Content-length") == str(len(PAYLOAD))
        assert request.get_header("X-amz-content-sha256") == hashlib.sha256(PAYLOAD).hexdigest()
        assert request.get_header("Transfer-encoding") is None
        assert request.data.read() == PAYLOAD
        assert request.data.read() == b""
        return StreamResponse(b"", 0)
    credentials = SimpleNamespace(load=lambda: SimpleNamespace(
        access_key_id="fixture", secret_access_key="fixture", session_token=None
    ))
    monkeypatch.setattr(
        "opengeo_api.framework_publication_aws.build_opener",
        lambda *args: SimpleNamespace(open=open_request),
    )
    with tempfile.TemporaryFile() as source:
        source.write(PAYLOAD)
        source.flush()
        result = PublicationAws("us-east-1", credentials)
        status, _, _ = result._request(
            "s3", "PUT", "/fixture/key", {}, {"if-none-match": "*"}, b"", 8192,
            body_file=source, body_size=len(PAYLOAD),
            body_sha256=hashlib.sha256(PAYLOAD).hexdigest()
        )
        assert status == 200
    assert len(captured) == 1


def test_withdrawal_includes_exact_original_and_rejects_missing_current_copy():
    from test_framework_publication_aws import native_withdrawal_fixture

    claim = native_withdrawal_fixture()
    entry = original_entry()
    entry["path"] = claim["mount_path"].lstrip("/") + entry["source"]["originalAsset"]["path"]
    claim["target_plan"]["files"].append(deepcopy(entry))
    claim["current_release_plan"]["files"].append(deepcopy(entry))
    objects = _withdrawal_objects(claim)
    assets = [item for item in objects if item.get("contentType") == "application/x-tar"]
    assert len(assets) == 2
    assert all(item["sizeBytes"] == 204_677_120 for item in assets)
    claim["current_release_plan"]["files"].pop()
    with pytest.raises(PublicationConflict):
        _withdrawal_objects(claim)



def test_api_only_accepts_opaque_original_selection_and_actual_license():
    from pydantic import ValidationError

    from opengeo_api.observable_source_routes import CreateDistributionApprovalRequest

    selection = {
        "session_id": UUID(int=40),
        "ordinal": 7,
        "relative_path": "data/city.tar",
        "license": "ODbL-1.0",
        "attribution": "Author",
        "terms": "Original component terms",
        "acknowledgment": ORIGINAL_ACKNOWLEDGMENT,
    }
    body = {"approval_id": UUID(int=41), "original_assets": [selection]}
    assert CreateDistributionApprovalRequest(**body).original_assets[0].license == "ODbL-1.0"
    selection["bucket"] = "caller-selected"
    with pytest.raises(ValidationError):
        CreateDistributionApprovalRequest(**body)
