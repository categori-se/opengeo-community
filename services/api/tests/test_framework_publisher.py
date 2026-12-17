"""Project ownership, route compatibility and interrupted publisher recovery."""

import asyncio
import hashlib
from copy import deepcopy
from uuid import UUID

import pytest

from opengeo_api.framework_publication_aws import S3PublicationStorage
from opengeo_api.framework_publisher import (
    PublicationConflict,
    _jsonb_checksum,
    _owner,
    plan_publication,
    publish_step,
    revoke_step,
)


def fixture():
    ids = [UUID(int=n) for n in range(1, 6)]
    review, build, source, organization, project = ids
    prefix = (
        f"organizations/{organization}/projects/{project}/"
        f"source-projects/{source}/builds/{build}/output/"
    )
    pin = {"checksumSha256": "a" * 64, "sizeBytes": 12, "contentType": "text/html"}
    result = {
        "buildJobId": str(build),
        "outputPrefix": prefix,
        "outputManifest": {
            "files": [
                {
                    **pin,
                    "path": "dist/index.html",
                    "bucket": "private",
                    "objectKey": prefix + "index.html",
                    "s3VersionId": "v1",
                }
            ]
        },
        "routeManifest": [{"file": "dist/index.html", "path": "/"}],
    }
    current = [
        {
            **pin,
            "path": path,
            "bucket": "public",
            "objectKey": "releases/old/" + path,
            "etag": '"old"',
        }
        for path in (
            "index.html",
            "about.html",
            "_observablehq/theme-near-midnight,wide.377480a2.css",
            "analysis/noaa/index.html",
            "analysis/noaa/stale.js",
            "bhutan/index.html",
        )
    ]
    return dict(
        review_id=review,
        build_id=build,
        source_project_id=source,
        organization_id=organization,
        project_id=project,
        source_bucket="private",
        public_bucket="public",
        previous_prefix="releases/old",
        mount_path="/analysis/noaa/",
        reserved_mounts=("/", "/analysis/noaa/", "/bhutan/"),
        build_result=result,
        current_files=current,
    )


def test_plan_omits_withdrawn_current_siblings_and_preserves_nested_owner_and_new_edition():
    args = fixture()
    args["reserved_mounts"] += ("/bhutan/nested/",)
    template = args["current_files"][-1]
    for path in ("bhutan", "bhutan.html", "bhutan/", "bhutan/nested/index.html"):
        args["current_files"].append(
            {**template, "path": path, "objectKey": args["previous_prefix"] + "/" + path}
        )
    plan = plan_publication(**args, withdrawn_mounts=("/bhutan/", args["mount_path"]))
    paths = {entry["path"] for entry in plan["files"]}
    assert not {"bhutan", "bhutan.html", "bhutan/", "bhutan/index.html"} & paths
    assert "bhutan/nested/index.html" in paths
    assert "index.html" in paths
    assert "analysis/noaa/index.html" in paths
    assert plan["withdrawnMounts"] == ["/bhutan/"]


@pytest.mark.parametrize(
    "withdrawn",
    ["/bhutan/", ("/unknown/",), ("/bhutan/",) * 2, ("/bhutan/",) * 2049, (None,)],
)
def test_plan_rejects_unbounded_or_unregistered_withdrawal_identity(withdrawn):
    with pytest.raises(PublicationConflict, match="publication_withdrawn_mounts_invalid"):
        plan_publication(**fixture(), withdrawn_mounts=withdrawn)


def native_fixture(*, size=12, data=False, expanded=False):
    args = fixture()
    revision = {
        "schemaVersion": "opengeo.observable-source-revision.2.0.0"
        if data
        else "opengeo.observable-source-revision.1.0.0",
        "sourceProjectId": str(args["source_project_id"]),
        "revisionId": str(UUID(int=21)),
        "revisionNumber": 1,
        "entryPath": "index.md",
        "lockfilePath": None,
        "files": [{"path": "index.md", "sizeBytes": 12, "checksumSha256": "d" * 64}],
    }
    if data:
        revision["dataAttachments"] = [
            {"path": "data/original.tif", "sizeBytes": 64_912_721, "checksumSha256": "e" * 64}
        ]
    request = {
        "schemaVersion": "opengeo.observable-build-request.4.0.0",
        "outputRepresentation": "single-html",
        "sourceProjectId": str(args["source_project_id"]),
        "sourceRevisionId": revision["revisionId"],
        "sourceRevisionNumber": 1,
        "sourceManifestChecksumSha256": _jsonb_checksum(revision),
        "compilerImageDigest": "sha256:" + "a" * 64,
        "purpose": "preview",
        "outputProfile": "archive-96m" if expanded else "default-32m",
        "sizeAcknowledgment": "allow-up-to-96-mib-output" if expanded else None,
        "distributionApprovalId": None,
        "distributionApprovalChecksumSha256": None,
        "resourceLimits": {"maxOutputBytes": 33_554_432},
    }
    result = args["build_result"]
    output = result["outputManifest"]["files"][0]
    output["sizeBytes"] = size
    manifest_output = {
        key: output[key] for key in ("path", "sizeBytes", "contentType", "checksumSha256")
    }
    manifest = {
        "schemaVersion": "opengeo.framework-localized-output.1.0.0",
        "entryPath": "dist/index.html",
        "inputFiles": [{**manifest_output, "sizeBytes": 12}],
        "assets": [],
        "output": manifest_output,
        "outputBytes": size,
        "publicationAuthorized": False,
        "fontFallback": None,
        "sourceOutputTreeChecksumSha256": "f" * 64,
        "unsupportedLazyImports": [],
    }
    result.update(
        schemaVersion="opengeo.observable-build-result.2.0.0",
        outputRepresentation="single-html",
        requestChecksumSha256=_jsonb_checksum(request),
        compilerImageDigest=request["compilerImageDigest"],
        inputManifestChecksumSha256=request["sourceManifestChecksumSha256"],
        validationReport={"publicationAuthorized": False},
        localizedOutput={"manifest": manifest, "manifestChecksumSha256": _jsonb_checksum(manifest)},
    )
    approval = None
    if data:
        approved = {
            "schemaVersion": "opengeo.observable-input-distribution-approval.1.0.0",
            "organizationId": str(args["organization_id"]),
            "projectId": str(args["project_id"]),
            "sourceProjectId": str(args["source_project_id"]),
            "sourceRevisionId": revision["revisionId"],
            "compilerImageDigest": request["compilerImageDigest"],
            "sourceManifestChecksumSha256": request["sourceManifestChecksumSha256"],
            "outputProfile": request["outputProfile"],
            "artifactInputsChecksumSha256": None,
            "dataAttachments": revision["dataAttachments"],
            "archiveRights": [],
            "artifacts": [],
        }
        approval = {
            "id": str(UUID(int=22)),
            "manifest": approved,
            "manifest_checksum_sha256": _jsonb_checksum(approved),
        }
    args.update(build_request=request, source_manifest=revision, input_distribution=approval)
    return args


def referenced_fixture(*, native=True, expanded=True, archive=False):
    args = native_fixture(size=88_347_591 if native and expanded else 12, expanded=expanded)
    revision, request = args["source_manifest"], args["build_request"]
    revision["schemaVersion"] = "opengeo.observable-source-revision.3.0.0"
    revision["dataAttachments"] = (
        [
            {
                "path": "data/backup.tif",
                "attachmentId": str(UUID(int=31)),
                "sizeBytes": 16,
                "checksumSha256": "c" * 64,
            }
        ]
        if archive
        else []
    )
    revision["referencedFiles"] = [
        {
            "kind": "referenced-public-file",
            "custody": "referenced",
            "referenceId": str(UUID(int=32)),
            "path": "data/original.tif",
            "datasetId": str(UUID(int=33)),
            "sourceVersion": 1,
            "resourceId": str(UUID(int=34)),
            "resourceVersionId": str(UUID(int=35)),
            "resourceVersionNumber": 1,
            "distributionId": "tiff",
            "url": "https://catalog.example.test/original.tif",
            "contentType": "image/tiff",
            "sizeBytes": 64_912_721,
            "checksumSha256": "e" * 64,
        }
    ]
    request["purpose"] = "release_candidate"
    approved = {
        "schemaVersion": "opengeo.observable-input-distribution-approval.2.0.0",
        "organizationId": str(args["organization_id"]),
        "projectId": str(args["project_id"]),
        "sourceProjectId": str(args["source_project_id"]),
        "sourceRevisionId": revision["revisionId"],
        "compilerImageDigest": request["compilerImageDigest"],
        "outputProfile": request["outputProfile"],
        "artifactInputsChecksumSha256": None,
        "dataAttachments": deepcopy(revision["dataAttachments"]),
        "artifacts": [],
        "referencedFiles": deepcopy(revision["referencedFiles"]),
        "archiveRights": (
            [
                {
                    "path": "data/backup.tif",
                    "attachmentId": str(UUID(int=31)),
                    "resourceId": str(UUID(int=36)),
                    "resourceVersionId": str(UUID(int=37)),
                    "license": "CC-BY-4.0",
                    "attribution": "Archive owner",
                    "acknowledgment": "publish-exact-archive-file",
                }
            ]
            if archive
            else []
        ),
        "referenceRights": [
            {
                "referenceId": str(UUID(int=32)),
                "path": "data/original.tif",
                "resourceId": str(UUID(int=34)),
                "resourceVersionId": str(UUID(int=38)),
                "distributionId": "tiff",
                "license": "CC-BY-4.0",
                "attribution": "Catalog owner",
                "acknowledgment": "publish-exact-referenced-file",
            }
        ],
    }
    args["input_distribution"] = {"id": str(UUID(int=22)), "manifest": approved}
    if not native:
        request["schemaVersion"] = "opengeo.observable-build-request.3.0.0"
        del request["outputRepresentation"]
        result = args["build_result"]
        result["schemaVersion"] = "opengeo.observable-build-result.1.0.0"
        del result["outputRepresentation"], result["localizedOutput"]
        result["outputManifest"]["files"].append(
            {
                "path": "dist/data/original.tif",
                "bucket": "private",
                "objectKey": result["outputPrefix"] + "data/original.tif",
                "s3VersionId": "exact-tiff",
                "sizeBytes": 64_912_721,
                "checksumSha256": "e" * 64,
                "contentType": "image/tiff",
            }
        )
    reseal_referenced_fixture(args)
    return args


def reseal_referenced_fixture(args):
    revision, request, result = args["source_manifest"], args["build_request"], args["build_result"]
    approval = args["input_distribution"]
    request["sourceManifestChecksumSha256"] = _jsonb_checksum(revision)
    approval["manifest"]["sourceManifestChecksumSha256"] = request["sourceManifestChecksumSha256"]
    approval["manifest_checksum_sha256"] = _jsonb_checksum(approval["manifest"])
    request["distributionApprovalId"] = approval["id"]
    request["distributionApprovalChecksumSha256"] = approval["manifest_checksum_sha256"]
    result["requestChecksumSha256"] = _jsonb_checksum(request)
    result["inputManifestChecksumSha256"] = request["sourceManifestChecksumSha256"]


@pytest.mark.parametrize("native,expanded", [(True, True), (True, False), (False, True)])
@pytest.mark.parametrize("archive", [False, True])
def test_referenced_publication_plans_exact_approved_native_and_asset_tree_outputs(
    native, expanded, archive
):
    args = referenced_fixture(native=native, expanded=expanded, archive=archive)
    plan = plan_publication(**args, private_origin=True)
    outputs = [
        entry
        for entry in plan["files"]
        if entry["path"].startswith("analysis/noaa/") and entry["kind"] != "release-manifest"
    ]
    if native:
        for entry in outputs:
            assert entry["source"]["localizedOutput"] == args["build_result"]["localizedOutput"]
            assert entry.get("maximumBytes") == (100_663_296 if expanded else None)
    else:
        tiff = next(entry for entry in outputs if entry["path"].endswith(".tif"))
        assert tiff["maximumBytes"] == 67_108_864
        assert tiff["source"]["s3VersionId"] == "exact-tiff"


@pytest.mark.parametrize("native", [False, True])
@pytest.mark.parametrize(
    "change",
    [
        "approval-missing",
        "approval-id",
        "approval-seal",
        "approval-v1",
        "pin",
        "rights",
        "rights-ack",
        "archive-rights",
        "preview",
        "source-only",
        "profile",
        "result-seal",
    ],
)
def test_referenced_publication_denies_missing_or_tampered_consent_and_source_only_shortcuts(
    native, change
):
    args = referenced_fixture(native=native, archive=True)
    request, approval = args["build_request"], args["input_distribution"]
    if change == "approval-missing":
        args["input_distribution"] = None
    elif change == "approval-id":
        request["distributionApprovalId"] = None
        args["build_result"]["requestChecksumSha256"] = _jsonb_checksum(request)
    elif change == "approval-seal":
        approval["manifest_checksum_sha256"] = "b" * 64
    elif change == "result-seal":
        args["build_result"]["requestChecksumSha256"] = "b" * 64
    else:
        if change == "approval-v1":
            approval["manifest"]["schemaVersion"] = (
                "opengeo.observable-input-distribution-approval.1.0.0"
            )
        elif change == "pin":
            approval["manifest"]["referencedFiles"][0]["checksumSha256"] = "b" * 64
        elif change == "rights":
            approval["manifest"]["referenceRights"][0]["resourceId"] = str(UUID(int=99))
        elif change == "rights-ack":
            approval["manifest"]["referenceRights"][0]["acknowledgment"] = (
                "publish-exact-archive-file"
            )
        elif change == "archive-rights":
            approval["manifest"]["archiveRights"] = []
        elif change == "preview":
            request["purpose"] = "preview"
        elif change == "source-only":
            args["source_manifest"]["schemaVersion"] = "opengeo.observable-source-revision.1.0.0"
            args["source_manifest"]["referencedFiles"] = []
        else:
            request["outputProfile"] = "default-32m"
        reseal_referenced_fixture(args)
    with pytest.raises(PublicationConflict, match="referenced_authority_invalid"):
        plan_publication(**args)


@pytest.mark.parametrize("change", ["size", "checksum", "extension", "default-profile"])
def test_referenced_asset_tree_large_tiff_requires_exact_bytes_suffix_and_expanded_profile(change):
    args = referenced_fixture(native=False)
    output = args["build_result"]["outputManifest"]["files"][1]
    if change == "size":
        output["sizeBytes"] += 1
    elif change == "checksum":
        output["checksumSha256"] = "b" * 64
    elif change == "extension":
        output.update(
            path="dist/data/original.html",
            objectKey=args["build_result"]["outputPrefix"] + "data/original.html",
        )
    else:
        args["build_request"].update(outputProfile="default-32m", sizeAcknowledgment=None)
        args["input_distribution"]["manifest"]["outputProfile"] = "default-32m"
        reseal_referenced_fixture(args)
    with pytest.raises(PublicationConflict, match="pin_invalid"):
        plan_publication(**args)


@pytest.mark.parametrize("private", [False, True])
def test_native_source_only_default32_retains_exact_proof_without_input_approval(private):
    args = native_fixture()
    plan = plan_publication(**args, private_origin=private)
    entries = [
        entry
        for entry in plan["files"]
        if entry["kind"] == "copy" and entry["path"].startswith("analysis/noaa/")
    ]
    assert len(entries) == (2 if private else 1)
    for entry in entries:
        assert entry["source"]["localizedOutput"] == args["build_result"]["localizedOutput"]
        assert "maximumBytes" not in entry


def test_native_archive96_permits_only_the_sealed_generated_index_and_canonical_alias():
    args = native_fixture(size=88_347_591, data=True, expanded=True)
    plan = plan_publication(**args, private_origin=True)
    entries = [entry for entry in plan["files"] if entry.get("maximumBytes") == 100_663_296]
    assert {entry["path"] for entry in entries} == {"analysis/noaa/index.html", "analysis/noaa/"}
    assert all(
        entry["source"]["localizedOutput"] == args["build_result"]["localizedOutput"]
        for entry in entries
    )


@pytest.mark.parametrize(
    "change",
    [
        "approval",
        "ack",
        "data",
        "profile",
        "proof",
        "output-hash",
        "mime",
        "path",
        "extra-output",
        "source",
        "request",
        "compiler",
        "artifact",
        "limit",
    ],
)
def test_native_publication_rejects_unbound_or_changed_proof_and_consents(change):
    args = native_fixture(size=88_347_591, data=True, expanded=True)
    if change == "approval":
        args["input_distribution"] = None
    elif change == "ack":
        args["build_request"]["sizeAcknowledgment"] = None
    elif change == "data":
        args["source_manifest"]["dataAttachments"] = []
    elif change == "profile":
        args["build_request"]["outputProfile"] = "default-32m"
    elif change == "proof":
        args["build_result"]["localizedOutput"]["manifestChecksumSha256"] = "b" * 64
    elif change == "output-hash":
        args["build_result"]["outputManifest"]["files"][0]["checksumSha256"] = "b" * 64
    elif change == "mime":
        args["build_result"]["outputManifest"]["files"][0]["contentType"] = (
            "application/octet-stream"
        )
    elif change == "path":
        args["build_result"]["outputManifest"]["files"][0]["path"] = "dist/other.html"
    elif change == "extra-output":
        args["build_result"]["outputManifest"]["files"].append(
            deepcopy(args["build_result"]["outputManifest"]["files"][0])
        )
    elif change == "source":
        args["source_manifest"]["revisionId"] = str(UUID(int=99))
    elif change == "request":
        args["build_result"]["requestChecksumSha256"] = "b" * 64
    elif change == "compiler":
        args["build_result"]["compilerImageDigest"] = "sha256:" + "b" * 64
    elif change == "artifact":
        args["build_request"]["artifactInputsChecksumSha256"] = "b" * 64
    else:
        args["build_request"]["resourceLimits"]["maxOutputBytes"] = 100_663_296
    with pytest.raises(PublicationConflict):
        plan_publication(**args)


def retained_native_plan(args, *, size=88_347_591):
    previous = native_fixture(size=size, data=True, expanded=True)
    source = deepcopy(previous["build_result"]["outputManifest"]["files"][0])
    source["localizedOutput"] = previous["build_result"]["localizedOutput"]
    return {
        "schema": "opengeo.framework-publication-plan.1.0.0",
        "bucket": "public",
        "targetPrefix": args["previous_prefix"],
        "files": [{"path": "bhutan/index.html", "kind": "copy", "source": source}],
    }


@pytest.mark.parametrize("change", [None, "missing", "prefix", "checksum", "type", "unsealed"])
def test_native_large_sibling_requires_previous_deployed_plan_and_exact_public_pin(change):
    args = fixture()
    plan = retained_native_plan(args)
    sibling = next(file for file in args["current_files"] if file["path"] == "bhutan/index.html")
    sibling["sizeBytes"] = 88_347_591
    args["previous_release_plan"] = plan
    if change == "missing":
        args["previous_release_plan"] = None
    elif change == "prefix":
        plan["targetPrefix"] = "releases/other"
    elif change == "checksum":
        sibling["checksumSha256"] = "b" * 64
    elif change == "type":
        sibling["contentType"] = "application/octet-stream"
    elif change == "unsealed":
        plan["files"][0]["source"]["localizedOutput"]["manifestChecksumSha256"] = "b" * 64
    if change:
        with pytest.raises(PublicationConflict):
            plan_publication(**args)
    else:
        kept = next(
            entry
            for entry in plan_publication(**args)["files"]
            if entry["path"] == "bhutan/index.html"
        )
        assert kept["maximumBytes"] == 100_663_296
        assert kept["source"]["objectKey"] == "releases/old/bhutan/index.html"
        assert kept["source"]["localizedOutput"] == plan["files"][0]["source"]["localizedOutput"]


def test_child_release_preserves_root_and_siblings_and_canonical_routes():
    args = fixture()
    files = {item["path"]: item for item in plan_publication(**args)["files"]}
    for path in (
        "index.html",
        "about.html",
        "bhutan/index.html",
        "_observablehq/theme-near-midnight,wide.377480a2.css",
    ):
        assert files[path]["source"]["objectKey"] == "releases/old/" + path
    assert "analysis/noaa/stale.js" not in files
    assert files["analysis/noaa/index.html"]["source"]["s3VersionId"] == "v1"
    for alias in ("analysis/noaa", "analysis/noaa.html"):
        assert files[alias] == {"path": alias, "kind": "redirect", "location": "/analysis/noaa/"}


def test_private_origin_serves_directory_keys_without_changing_relative_url_depth():
    args = fixture()
    built = args["build_result"]["outputManifest"]["files"]
    built.append(
        {
            **built[0],
            "path": "dist/guide/index.html",
            "objectKey": args["build_result"]["outputPrefix"] + "guide/index.html",
        }
    )
    args["build_result"]["routeManifest"].append(
        {"file": "dist/guide/index.html", "path": "/guide/"}
    )
    plan = plan_publication(**args, private_origin=True)
    assert plan["privateOrigin"] is True
    files = {item["path"]: item for item in plan["files"]}
    for directory in ("analysis/noaa/", "analysis/noaa/guide/"):
        assert files[directory]["kind"] == "copy"
        assert files[directory]["source"] == files[directory + "index.html"]["source"]
    assert files["bhutan/index.html"]["source"]["objectKey"] == "releases/old/bhutan/index.html"
    assert "analysis/noaa/" not in {item["path"] for item in plan_publication(**args)["files"]}


def test_root_release_preserves_children_and_cannot_supply_their_files():
    args = fixture()
    args["mount_path"] = "/"
    files = {item["path"]: item for item in plan_publication(**args)["files"]}
    assert "about.html" not in files
    for path in ("analysis/noaa/index.html", "analysis/noaa/stale.js", "bhutan/index.html"):
        assert files[path]["source"]["objectKey"] == "releases/old/" + path
    forged = deepcopy(args["build_result"]["outputManifest"]["files"][0])
    forged.update(
        path="dist/bhutan/index.html",
        objectKey=args["build_result"]["outputPrefix"] + "bhutan/index.html",
    )
    args["build_result"]["outputManifest"]["files"].append(forged)
    with pytest.raises(PublicationConflict, match="sibling_path_collision"):
        plan_publication(**args)


def test_approved_output_cannot_reference_another_projects_source():
    args = fixture()
    args["build_result"]["outputManifest"]["files"][0]["objectKey"] = "other/index.html"
    with pytest.raises(PublicationConflict, match="output_scope_invalid"):
        plan_publication(**args)


def test_large_archived_output_requires_bound_distribution_and_exact_unchanged_file():
    args = fixture()
    revision_id = str(UUID(int=21))
    pin = {"path": "data/original.tif", "checksumSha256": "e" * 64, "sizeBytes": 64912721}
    request = {
        "schemaVersion": "opengeo.observable-build-request.3.0.0",
        "outputProfile": "archive-96m",
        "sizeAcknowledgment": "allow-up-to-96-mib-output",
        "sourceRevisionId": revision_id,
        "compilerImageDigest": "sha256:" + "a" * 64,
        "sourceManifestChecksumSha256": "b" * 64,
    }
    args.update(
        build_request=request,
        source_manifest={"dataAttachments": [pin]},
        input_distribution={
            "manifest_checksum_sha256": "c" * 64,
            "manifest": {
                "schemaVersion": "opengeo.observable-input-distribution-approval.1.0.0",
                "organizationId": str(args["organization_id"]),
                "projectId": str(args["project_id"]),
                "sourceProjectId": str(args["source_project_id"]),
                "sourceRevisionId": revision_id,
                "outputProfile": "archive-96m",
                "compilerImageDigest": request["compilerImageDigest"],
                "sourceManifestChecksumSha256": request["sourceManifestChecksumSha256"],
                "dataAttachments": [pin],
            },
        },
    )
    output = {
        **args["build_result"]["outputManifest"]["files"][0],
        **pin,
        "path": "dist/data/original.tif",
        "contentType": "application/octet-stream",
        "objectKey": args["build_result"]["outputPrefix"] + "data/original.tif",
    }
    args["build_result"]["outputManifest"]["files"].append(output)
    result = next(
        file for file in plan_publication(**args)["files"] if file["path"].endswith(".tif")
    )
    assert result["maximumBytes"] == 67_108_864
    for change in ("approval", "profile", "checksum", "extension", "size"):
        invalid = deepcopy(args)
        if change == "approval":
            invalid["input_distribution"] = None
        elif change == "profile":
            invalid["build_request"]["outputProfile"] = "default-32m"
        elif change == "checksum":
            invalid["build_result"]["outputManifest"]["files"][1]["checksumSha256"] = "f" * 64
        elif change == "extension":
            invalid["build_result"]["outputManifest"]["files"][1].update(
                path="dist/data/original.html",
                objectKey=args["build_result"]["outputPrefix"] + "data/original.html",
            )
        else:
            invalid["build_result"]["outputManifest"]["files"][1]["sizeBytes"] += 1
        with pytest.raises(PublicationConflict, match=r"size_limit|pin_invalid"):
            plan_publication(**invalid)


def test_already_public_large_sibling_is_preserved_with_exact_inventory_scope():
    args = fixture()
    args["current_files"].append(
        {
            "path": "bhutan/original.tif",
            "bucket": "public",
            "objectKey": "releases/old/bhutan/original.tif",
            "etag": "already-public",
            "checksumSha256": "e" * 64,
            "contentType": "image/tiff",
            "sizeBytes": 64912721,
        }
    )
    kept = next(file for file in plan_publication(**args)["files"] if file["path"].endswith(".tif"))
    assert kept["source"]["bucket"] == "public" and kept["maximumBytes"] == 67_108_864
    args["current_files"][-1]["sizeBytes"] = 67_108_865
    with pytest.raises(PublicationConflict, match="pin_invalid"):
        plan_publication(**args)


@pytest.mark.parametrize(
    "difference",
    [
        None,
        "checksumSha256",
        "sizeBytes",
        "contentType",
        "encoding",
        "cache",
        "redirect",
    ],
)
def test_output_reuse_requires_same_path_bytes_and_delivery(difference):
    args = fixture()
    previous = next(
        file for file in args["current_files"] if file["path"] == "analysis/noaa/index.html"
    )
    previous["delivery"] = {"content-type": "text/html", "cache-control": "no-cache"}
    if difference == "checksumSha256":
        previous[difference] = "b" * 64
    elif difference == "sizeBytes":
        previous[difference] += 1
    elif difference == "contentType":
        previous[difference] = "text/plain"
    elif difference == "encoding":
        previous["delivery"]["content-encoding"] = "gzip"
    elif difference == "cache":
        previous["delivery"]["cache-control"] = "max-age=3600"
    elif difference == "redirect":
        previous["delivery"]["x-amz-website-redirect-location"] = "/elsewhere/"
    plan = plan_publication(**args)
    output = next(file for file in plan["files"] if file["path"] == previous["path"])
    assert output["source"]["bucket"] == ("public" if difference is None else "private")
    if difference is None:
        assert output["source"] == previous
    assert plan["targetPrefix"] != plan["previousPrefix"]
    assert not any(file["path"] == "analysis/noaa/stale.js" for file in plan["files"])


def test_reused_output_still_validates_new_build_identity_and_cannot_take_a_sibling_path():
    args = fixture()
    for file in args["current_files"]:
        file["delivery"] = {"content-type": "text/html", "cache-control": "no-cache"}
    output = args["build_result"]["outputManifest"]["files"][0]
    output["objectKey"] = "unrelated/object"
    with pytest.raises(PublicationConflict, match="output_scope_invalid"):
        plan_publication(**args)
    output["objectKey"] = args["build_result"]["outputPrefix"] + "index.html"
    args["reserved_mounts"] += ("/analysis/noaa/index/",)
    # index.html is owned by the more specific child mount's alias.
    with pytest.raises(PublicationConflict, match="sibling_path_collision"):
        plan_publication(**args)


def test_reused_output_delivery_does_not_read_private_staging():
    args = fixture()
    body = b"<h1>Kept</h1>"
    previous = next(
        file for file in args["current_files"] if file["path"] == "analysis/noaa/index.html"
    )
    previous["delivery"] = {"content-type": "text/html", "cache-control": "no-cache"}
    for file in (previous, args["build_result"]["outputManifest"]["files"][0]):
        file.update(sizeBytes=len(body), checksumSha256=hashlib.sha256(body).hexdigest())
    plan = plan_publication(**args)
    output = next(file for file in plan["files"] if file["path"] == previous["path"])
    requests = []

    class Aws:
        async def request(self, service, method, path, **kwargs):
            requests.append((method, path))
            assert service == "s3" and path.startswith("/public/")
            if method == "PUT":
                assert kwargs["body"] == body
                assert kwargs["headers"]["if-none-match"] == "*"
                return 200, {}, b""
            if path.startswith("/public/releases/old/"):
                assert kwargs["headers"] == {"if-match": previous["etag"]}
                return 200, previous["delivery"], body
            return (
                200,
                {
                    **previous["delivery"],
                    "x-amz-meta-opengeo-release": plan["targetPrefix"].split("/")[1],
                },
                body,
            )

    asyncio.run(
        S3PublicationStorage(Aws(), "private", "public").apply(
            "public",
            plan["targetPrefix"],
            output,
        )
    )
    assert len(requests) == 3  # Exact public read, conditional write, target verification.


class Repository:
    def __init__(self, args):
        self.state = {
            key: str(args[key]) for key in ("source_project_id", "organization_id", "project_id")
        }
        self.state.update(
            status="claimed",
            build_job_id=str(args["build_id"]),
            origin={"bucket": "public"},
            previous_release_prefix="releases/old",
            mount_path=args["mount_path"],
            reserved_mounts=args["reserved_mounts"],
            build_result=args["build_result"],
            completed_files=0,
        )
        self.released = 0
        self.allowed = True
        self.confirmed_withdrawn_mounts = set()

    async def claim(self, review, token):
        return deepcopy(self.state)

    async def authorize(self, review, token):
        plan = self.state.get("plan")
        omitted = set(plan.get("withdrawnMounts", [])) if plan else set()
        revoked_siblings = self.confirmed_withdrawn_mounts - {self.state["mount_path"]}
        return self.allowed and (plan is None or revoked_siblings <= omitted)

    async def save_plan(self, review, token, plan, edge):
        self.state.update(plan=plan, edge_snapshot=edge)
        return True

    async def checkpoint(self, review, token, position):
        self.state["completed_files"] = position
        return True

    async def activating(self, review, token):
        return True

    async def complete(self, review, token, receipt):
        self.state.update(status="deployed", receipt=receipt)
        return True

    async def attention(self, review, token, code):
        self.state["error"] = code

    async def release(self, review, token):
        self.released += 1


class Storage:
    def __init__(self, args):
        self.current = args["current_files"]
        self.written = {}
        self.lose_response = True
        self.inventory_options = []
        self.inventory_reads = []

    async def inventory(self, bucket, prefix, *, excluded_mounts=(), reserved_mounts=()):
        self.inventory_options.append((excluded_mounts, reserved_mounts))
        files = [
            file
            for file in self.current
            if not excluded_mounts or _owner(file["path"], reserved_mounts) not in excluded_mounts
        ]
        self.inventory_reads.extend(file["path"] for file in files)
        return files

    async def apply(self, bucket, prefix, file):
        key = (prefix, file["path"])
        assert self.written.setdefault(key, file) == file
        if self.lose_response:
            self.lose_response = False
            raise TimeoutError("Write succeeded but response was lost")

    async def verify(self, plan):
        assert len(self.written) == len(plan["files"])


class Edge:
    def __init__(self):
        self.target = None
        self.calls = 0

    async def prepare(self, origin, previous):
        return {"etag": "old-edge", "previousPrefix": previous}

    async def activate(self, origin, snapshot, target, review):
        self.calls += 1
        if self.target is None:
            self.target = target
            raise TimeoutError("Activation succeeded but response was lost")
        assert self.target == target
        return {"targetPrefix": target, "status": "Deployed"}


def test_publisher_omits_requested_current_siblings_without_replanning_or_copying_them():
    async def run():
        args = fixture()
        repository, storage, edge = Repository(args), Storage(args), Edge()
        repository.state["withdrawn_mounts"] = ["/bhutan/", args["mount_path"]]
        storage.lose_response = False
        edge.target = f"releases/framework-{args['review_id']}"
        assert (
            await publish_step(
                args["review_id"],
                repository=repository,
                storage=storage,
                edge=edge,
                source_bucket="private",
                public_bucket="public",
            )
            == "deployed"
        )
        assert repository.state["plan"]["withdrawnMounts"] == ["/bhutan/"]
        assert storage.inventory_options == [(("/bhutan/",), args["reserved_mounts"])]
        assert "bhutan/index.html" not in storage.inventory_reads
        assert "analysis/noaa/index.html" in storage.inventory_reads
        assert not any(path.startswith("bhutan/") for _, path in storage.written)

    asyncio.run(run())


def test_sealed_publisher_serializes_pending_request_then_refuses_confirmed_withdrawal():
    async def run():
        args = fixture()
        repository, storage, edge = Repository(args), Storage(args), Edge()
        storage.lose_response = False
        edge.target = f"releases/framework-{args['review_id']}"
        options = dict(
            repository=repository,
            storage=storage,
            edge=edge,
            source_bucket="private",
            public_bucket="public",
            maximum_files=1,
        )
        assert await publish_step(args["review_id"], **options) == "continue"
        sealed = deepcopy(repository.state["plan"])
        repository.state["withdrawn_mounts"] = ["/bhutan/"]
        # A new request waits for this existing origin reservation, so the
        # in-flight publisher can progress without claiming withdrawal success.
        assert await publish_step(args["review_id"], **options) == "continue"
        assert repository.state["plan"] == sealed
        written = deepcopy(storage.written)
        repository.confirmed_withdrawn_mounts.add("/bhutan/")
        assert await publish_step(args["review_id"], **options) == "needs_attention"
        assert storage.written == written
        assert repository.state["plan"] == sealed
        assert edge.calls == 0

    asyncio.run(run())


def test_resumed_plan_cannot_claim_omissions_but_include_withdrawn_owned_files():
    async def run():
        args = fixture()
        repository, storage, edge = Repository(args), Storage(args), Edge()
        plan = plan_publication(**args)
        plan["withdrawnMounts"] = ["/bhutan/"]
        repository.state.update(plan=plan, edge_snapshot={"etag": "old"})
        assert (
            await publish_step(
                args["review_id"],
                repository=repository,
                storage=storage,
                edge=edge,
                source_bucket="private",
                public_bucket="public",
            )
            == "needs_attention"
        )
        assert repository.state["error"] == "publication_withdrawn_mount_plan_invalid"
        assert not storage.written
        assert edge.calls == 0

    asyncio.run(run())


@pytest.mark.parametrize("withdrawal", [None, "before-copy", "after-copy"])
def test_referenced_publisher_rechecks_current_authority_before_copy_and_activation(
    withdrawal,
):
    async def run():
        args = referenced_fixture()
        repository, storage, edge = Repository(args), Storage(args), Edge()
        repository.state.update(
            {key: args[key] for key in ("build_request", "source_manifest", "input_distribution")}
        )
        storage.lose_response = False
        edge.target = f"releases/framework-{args['review_id']}"
        repository.allowed = withdrawal != "before-copy"
        apply = storage.apply

        async def copy(bucket, prefix, entry):
            await apply(bucket, prefix, entry)
            if withdrawal == "after-copy":
                # The repository predicate includes current resource authority
                # and approval revocation, including after a durable checkpoint.
                repository.allowed = False

        storage.apply = copy
        status = await publish_step(
            args["review_id"],
            repository=repository,
            storage=storage,
            edge=edge,
            source_bucket="private",
            public_bucket="public",
        )
        if withdrawal:
            assert status == "needs_attention"
            assert len(storage.written) == (1 if withdrawal == "after-copy" else 0)
            assert edge.calls == 0
            assert repository.state["error"] == "publication_authority_or_lease_lost"
        else:
            assert status == "deployed" and edge.calls == 1
            index = next(
                entry
                for entry in repository.state["plan"]["files"]
                if entry["path"] == "analysis/noaa/index.html"
            )
            assert index["maximumBytes"] == 100_663_296
            assert index["source"]["localizedOutput"] == args["build_result"]["localizedOutput"]
            assert len(storage.written) == len(repository.state["plan"]["files"])
        assert repository.released == 1

    asyncio.run(run())


def test_native_publisher_passes_current_origin_deployed_plan_to_inventory_and_seals_proof():
    async def run():
        args = native_fixture()
        previous = retained_native_plan(args)
        repository, storage, edge = Repository(args), Storage(args), Edge()
        repository.state.update(
            build_request=args["build_request"],
            source_manifest=args["source_manifest"],
            input_distribution=args["input_distribution"],
            previous_release_plan=previous,
        )
        storage.lose_response = False
        edge.target = f"releases/framework-{args['review_id']}"
        original_inventory = storage.inventory

        async def inventory(bucket, prefix, **options):
            assert options == {"previous_release_plan": previous}
            return await original_inventory(bucket, prefix)

        # Use the actual current pin selected by that previous deployed plan.
        sibling = next(file for file in storage.current if file["path"] == "bhutan/index.html")
        sibling["sizeBytes"] = 88_347_591
        storage.inventory = inventory
        assert (
            await publish_step(
                args["review_id"],
                repository=repository,
                storage=storage,
                edge=edge,
                source_bucket="private",
                public_bucket="public",
            )
            == "deployed"
        )
        inherited = next(
            file
            for file in repository.state["plan"]["files"]
            if file["path"] == "bhutan/index.html"
        )
        assert inherited["maximumBytes"] == 100_663_296
        assert (
            inherited["source"]["localizedOutput"]
            == previous["files"][0]["source"]["localizedOutput"]
        )

    asyncio.run(run())


@pytest.mark.parametrize("routed", [False, True])
def test_chunks_resume_after_lost_storage_and_activation_responses(routed):
    async def run():
        args = fixture()
        repository, storage, edge = Repository(args), Storage(args), Edge()
        options = dict(
            repository=repository,
            storage=storage,
            edge=edge,
            source_bucket="private",
            public_bucket="public",
            maximum_files=2,
        )
        if routed:

            class Router:
                def resolve(self, origin):
                    assert origin == repository.state["origin"]
                    return "public", storage, edge

            options.update(
                destination_router=Router(),
                public_bucket="unused-default",
                storage=object(),
                edge=object(),
            )
        statuses = []
        for _ in range(10):
            try:
                status = await publish_step(args["review_id"], **options)
            except TimeoutError:
                continue
            statuses.append(status)
            if status == "deployed":
                break
        assert statuses[-1] == "deployed"
        assert "continue" in statuses
        assert edge.calls == 2
        assert repository.released >= 4
        assert {prefix for prefix, path in storage.written} == {
            f"releases/framework-{args['review_id']}"
        }
        assert await publish_step(args["review_id"], **options) == "deployed"
        assert edge.calls == 2

    asyncio.run(run())


def test_revoked_authority_stops_before_any_remote_write():
    async def run():
        args = fixture()
        repository, storage, edge = Repository(args), Storage(args), Edge()
        repository.allowed = False

        class ForbiddenRouter:
            def resolve(self, origin):
                pytest.fail("Revoked claim must not resolve a destination")

        assert (
            await publish_step(
                args["review_id"],
                repository=repository,
                storage=storage,
                edge=edge,
                source_bucket="private",
                public_bucket="public",
                destination_router=ForbiddenRouter(),
            )
            == "needs_attention"
        )
        assert not storage.written
        assert edge.calls == 0

    asyncio.run(run())


class RevocationRepository:
    def __init__(self):
        self.review = UUID(int=1)
        self.origin = UUID(int=9)
        self.state = "pending"
        self.claim_status = None
        self.token = None
        self.origin_reserved = None
        self.receipt = None
        self.errors = []
        self.complete_calls = 0
        self.pending_calls = 0
        self.reject_pending = False
        self.reject_acknowledgement = False
        self.lose_acknowledgement = False

    async def claim_revocation(self, review, token):
        assert review == self.review
        if self.claim_status is not None:
            return {"status": self.claim_status}
        if self.state == "revoked":
            return {"status": "revoked"}
        assert self.token is None
        self.token = token
        self.origin_reserved = review
        return {
            "status": "claimed",
            "review_id": str(review),
            "target_prefix": f"releases/framework-{review}",
            "origin": {"id": str(self.origin)},
        }

    async def complete_revocation(self, review, token, receipt):
        assert review == self.origin_reserved and token == self.token
        self.complete_calls += 1
        if self.reject_acknowledgement:
            self.reject_acknowledgement = False
            return False
        self.state = "revoked"
        self.receipt = deepcopy(receipt)
        self.token = None
        self.origin_reserved = None
        if self.lose_acknowledgement:
            self.lose_acknowledgement = False
            raise TimeoutError("Revocation committed; acknowledgement lost")
        return True

    async def fail_revocation(self, review, token, code):
        self.errors.append(code)
        if self.state == "revoked":
            return False
        assert review == self.origin_reserved and token == self.token
        self.state = "needs_attention"
        self.token = None
        return True

    async def pending_revocation(self, review, token):
        assert review == self.origin_reserved and token == self.token
        self.pending_calls += 1
        if self.reject_pending:
            return False
        self.state = "pending"
        self.token = None
        return True


class WithdrawalEdge:
    def __init__(self, repository):
        self.calls = 0
        self.withdrawals = 0
        self.receipt = {
            "schema": "opengeo.framework-publication-revocation-receipt.1.0.0",
            "reviewId": str(repository.review),
            "originId": str(repository.origin),
            "targetPrefix": f"releases/framework-{repository.review}",
            "confirmed": True,
            "delivery": "local-completed-denial-fence",
            "cacheContract": "Previously downloaded bytes remain outside server control",
        }
        self.denied = set()
        self.lose_response = False
        self.failure = None
        self.pending_steps = 0

    async def withdraw(self, claim):
        self.calls += 1
        if self.failure is not None:
            raise self.failure
        if self.pending_steps:
            self.pending_steps -= 1
            return None
        assert claim["review_id"] == self.receipt["reviewId"]
        if claim["target_prefix"] not in self.denied:
            self.denied.add(claim["target_prefix"])
            self.withdrawals += 1
        if self.lose_response:
            self.lose_response = False
            raise TimeoutError("Delivery withdrawn; response lost")
        return deepcopy(self.receipt)


@pytest.mark.parametrize("status", ["busy", "unavailable", "revoked"])
def test_revocation_unclaimed_status_never_calls_delivery(status):
    async def run():
        repository = RevocationRepository()
        repository.claim_status = status
        edge = WithdrawalEdge(repository)
        assert await revoke_step(repository.review, repository=repository, edge=edge) == status
        assert edge.calls == repository.complete_calls == 0
        assert repository.errors == []

    asyncio.run(run())


def test_revocation_acknowledges_exact_withdrawal_and_completed_replay_skips_edge():
    async def run():
        repository = RevocationRepository()
        edge = WithdrawalEdge(repository)
        assert await revoke_step(repository.review, repository=repository, edge=edge) == "revoked"
        assert repository.receipt == edge.receipt
        assert edge.denied == {f"releases/framework-{repository.review}"}
        assert repository.origin_reserved is repository.token is None
        assert await revoke_step(repository.review, repository=repository, edge=edge) == "revoked"
        assert edge.calls == edge.withdrawals == repository.complete_calls == 1

    asyncio.run(run())


def test_revocation_pending_releases_only_lease_and_resumes_exact_withdrawal():
    async def run():
        repository = RevocationRepository()
        edge = WithdrawalEdge(repository)
        edge.pending_steps = 1
        assert await revoke_step(repository.review, repository=repository, edge=edge) == "pending"
        assert repository.state == "pending"
        assert repository.token is None
        assert repository.origin_reserved == repository.review
        assert repository.receipt is None
        assert repository.pending_calls == 1
        assert repository.complete_calls == 0
        assert repository.errors == []
        assert await revoke_step(repository.review, repository=repository, edge=edge) == "revoked"
        assert edge.calls == 2
        assert repository.complete_calls == 1
        assert repository.receipt == edge.receipt

    asyncio.run(run())


def test_revocation_pending_lost_acknowledgment_keeps_origin_for_same_review_retry():
    async def run():
        repository = RevocationRepository()
        repository.reject_pending = True
        edge = WithdrawalEdge(repository)
        edge.pending_steps = 1
        assert await revoke_step(repository.review, repository=repository, edge=edge) == "retry"
        assert repository.state == "needs_attention"
        assert repository.origin_reserved == repository.review
        assert repository.token is None
        assert repository.complete_calls == 0
        assert repository.errors == ["publication_revocation_pending_acknowledgement_lost"]

    asyncio.run(run())


@pytest.mark.parametrize("denied", [False, True])
def test_revocation_resolves_only_the_claimed_operator_destination(denied):
    async def run():
        repository = RevocationRepository()
        configured_edge = WithdrawalEdge(repository)
        fallback = WithdrawalEdge(repository)
        origins = []

        class Router:
            def resolve(self, origin):
                origins.append(origin)
                if denied:
                    raise PublicationConflict("publication_destination_scope_invalid")
                return "configured-public-bucket", object(), configured_edge

        status = await revoke_step(
            repository.review, repository=repository, edge=fallback, destination_router=Router()
        )
        assert origins == [{"id": str(repository.origin)}]
        assert fallback.calls == 0
        if denied:
            assert status == "needs_attention"
            assert configured_edge.calls == repository.complete_calls == 0
            assert repository.errors == ["publication_destination_scope_invalid"]
            assert repository.origin_reserved == repository.review
        else:
            assert status == "revoked"
            assert configured_edge.calls == repository.complete_calls == 1

    asyncio.run(run())


@pytest.mark.parametrize(
    "field,value",
    [
        ("review_id", str(UUID(int=99))),
        ("target_prefix", "releases/framework-other-edition"),
        ("origin", {"id": "invalid"}),
    ],
)
def test_revocation_rejects_misbound_claim_before_delivery(field, value):
    async def run():
        repository = RevocationRepository()
        claim = repository.claim_revocation

        async def misbound(review, token):
            result = await claim(review, token)
            result[field] = value
            return result

        repository.claim_revocation = misbound
        edge = WithdrawalEdge(repository)
        assert (
            await revoke_step(repository.review, repository=repository, edge=edge)
            == "needs_attention"
        )
        assert edge.calls == repository.complete_calls == 0
        assert repository.errors == ["publication_revocation_claim_identity_invalid"]
        assert repository.origin_reserved == repository.review and repository.token is None

    asyncio.run(run())


@pytest.mark.parametrize(
    "field,value",
    [
        ("schema", "other-receipt"),
        ("reviewId", str(UUID(int=99))),
        ("targetPrefix", "releases/framework-other-edition"),
        ("originId", str(UUID(int=99))),
        ("confirmed", 1),
        ("delivery", ""),
        ("delivery", "x" * 101),
        ("delivery", None),
        ("extra", "x" * 100_000),
    ],
)
def test_revocation_rejects_unconfirmed_or_misbound_delivery_receipt(field, value):
    async def run():
        repository = RevocationRepository()
        edge = WithdrawalEdge(repository)
        withdraw = edge.withdraw

        async def invalid_receipt(claim):
            receipt = await withdraw(claim)
            receipt[field] = value
            return receipt

        edge.withdraw = invalid_receipt
        assert (
            await revoke_step(repository.review, repository=repository, edge=edge)
            == "needs_attention"
        )
        assert repository.complete_calls == 0 and repository.receipt is None
        assert repository.errors == ["publication_revocation_receipt_invalid"]
        assert (
            repository.state == "needs_attention"
            and repository.origin_reserved == repository.review
        )

    asyncio.run(run())


@pytest.mark.parametrize("lost_at", ["withdrawal", "acknowledgement"])
def test_revocation_recovers_lost_delivery_and_database_responses_without_replaying_publication(
    lost_at,
):
    async def run():
        repository = RevocationRepository()
        edge = WithdrawalEdge(repository)
        edge.lose_response = lost_at == "withdrawal"
        repository.lose_acknowledgement = lost_at == "acknowledgement"
        with pytest.raises(TimeoutError):
            await revoke_step(repository.review, repository=repository, edge=edge)
        assert repository.errors == ["publication_revocation_transport_failed"]
        assert repository.token is None
        if lost_at == "withdrawal":
            assert (
                repository.state == "needs_attention"
                and repository.origin_reserved == repository.review
            )
        else:
            assert repository.state == "revoked" and repository.origin_reserved is None
        assert await revoke_step(repository.review, repository=repository, edge=edge) == "revoked"
        assert edge.withdrawals == repository.complete_calls == 1
        assert edge.calls == (2 if lost_at == "withdrawal" else 1)

    asyncio.run(run())


def test_revocation_unacknowledged_completion_releases_attempt_but_reserves_origin_for_retry():
    async def run():
        repository = RevocationRepository()
        repository.reject_acknowledgement = True
        edge = WithdrawalEdge(repository)
        assert await revoke_step(repository.review, repository=repository, edge=edge) == "retry"
        assert repository.errors == ["publication_revocation_acknowledgement_lost"]
        assert repository.state == "needs_attention" and repository.token is None
        assert repository.origin_reserved == repository.review
        assert await revoke_step(repository.review, repository=repository, edge=edge) == "revoked"
        assert edge.calls == repository.complete_calls == 2 and edge.withdrawals == 1

    asyncio.run(run())


def test_revocation_retains_structured_adapter_failure_without_unbounded_error_text():
    async def run():
        repository = RevocationRepository()
        edge = WithdrawalEdge(repository)
        edge.failure = PublicationConflict("Adapter error contains private details / unsupported")
        assert (
            await revoke_step(repository.review, repository=repository, edge=edge)
            == "needs_attention"
        )
        assert repository.errors == ["publication_revocation_failed"]
        assert repository.complete_calls == edge.withdrawals == 0
        assert repository.origin_reserved == repository.review

    asyncio.run(run())


def test_only_private_native_localized_output_gets_exact_immutable_html_entry():
    for native, private in ((False, True), (True, False), (True, True)):
        args = native_fixture() if native else fixture()
        plan = plan_publication(**args, private_origin=private)
        expected = f"/{plan['targetPrefix']}/analysis/noaa/index.html"
        assert plan.get("editionPath") == (expected if native and private else None)


@pytest.mark.parametrize("where", ["retained", "mount"])
def test_reserved_release_namespace_cannot_shadow_or_expose_edition_delivery(where):
    args = fixture()
    if where == "retained":
        file = args["current_files"][0]
        file.update(
            path="releases/unsafe/index.html", objectKey="releases/old/releases/unsafe/index.html"
        )
    else:
        args.update(mount_path="/releases/", reserved_mounts=("/", "/releases/", "/bhutan/"))
    with pytest.raises(PublicationConflict, match="publication_reserved_delivery_path"):
        plan_publication(**args, private_origin=True)


def test_native_publisher_persists_and_resumes_exact_index_delivery_with_real_edge_adapter():
    async def run():
        from test_framework_publication_aws import native_edge_fixture

        args = native_fixture()
        aws, origin, edge = native_edge_fixture()
        aws.config.find("{*}Origins/{*}Items/{*}Origin/{*}OriginPath").text = "/releases/old"
        repository, storage = Repository(args), Storage(args)
        repository.state.update(
            origin=origin,
            **{
                key: args[key] for key in ("build_request", "source_manifest", "input_distribution")
            },
        )
        storage.private_origin = True
        storage.lose_response = False
        for expected in ("retry", "deployed"):
            assert (
                await publish_step(
                    args["review_id"],
                    repository=repository,
                    storage=storage,
                    edge=edge,
                    source_bucket="private",
                    public_bucket="public",
                )
                == expected
            )
        receipt = repository.state["receipt"]
        assert receipt["editionPath"] == (
            f"/releases/framework-{args['review_id']}/analysis/noaa/index.html"
        )
        assert aws.writes == 1

    asyncio.run(run())


@pytest.mark.parametrize("change", ["path", "snapshot", "proof"])
def test_native_resume_rejects_unproven_immutable_entry_before_copy(change):
    async def run():
        args = native_fixture()
        plan = plan_publication(**args, private_origin=True)
        snapshot = {"editionPath": plan["editionPath"]}
        if change == "path":
            plan["editionPath"] = plan["editionPath"].replace("index.html", "other.html")
        elif change == "snapshot":
            snapshot["editionPath"] = None
        else:
            file = next(
                item for item in plan["files"] if item["path"] == "analysis/noaa/index.html"
            )
            file["source"].pop("localizedOutput")
        repository, storage = Repository(args), Storage(args)
        repository.state.update(plan=plan, edge_snapshot=snapshot)
        storage.private_origin = True
        status = await publish_step(
            args["review_id"],
            repository=repository,
            storage=storage,
            edge=Edge(),
            source_bucket="private",
            public_bucket="public",
        )
        assert status == "needs_attention"
        assert not storage.written

    asyncio.run(run())


def test_release_graph_binds_every_file_without_exporting_storage_or_inventing_offline():
    from opengeo_api.publication_graph import canonical_bytes, manifest_bytes

    args = fixture()
    plan = plan_publication(**args)
    entry = next(item for item in plan["files"] if item["kind"] == "release-manifest")
    graph = entry["document"]
    assert graph["namespace"] == plan["targetPrefix"]
    assert {item["path"] for item in graph["files"]} == {
        item["path"] for item in plan["files"] if item["kind"] != "release-manifest"
    }
    assert graph["networkDeclaration"] == "unreported" and graph["liveDependencies"] is None
    assert b"private" not in canonical_bytes(graph) and b"objectKey" not in canonical_bytes(graph)
    assert manifest_bytes(entry) == canonical_bytes(graph)
    entry["document"]["namespace"] = "releases/another"
    with pytest.raises(ValueError, match="identity"):
        manifest_bytes(entry)


def test_retention_keeps_approved_old_graphs_and_their_transitive_dependencies():
    from opengeo_api.publication_graph import GRAPH_SCHEMA, retention_plan

    graphs = [
        {
            "schemaVersion": GRAPH_SCHEMA,
            "namespace": f"releases/{name}",
            "retainedNamespaces": dependencies,
        }
        for name, dependencies in (("current", ["releases/shared"]), ("old", []), ("shared", []))
    ]
    plan = retention_plan(
        graphs,
        approved_namespaces=["releases/old"],
        current_namespace="releases/current",
        candidates=["releases/old", "releases/shared", "releases/staging"],
    )
    assert plan["eligible"] == ["releases/staging"]
    assert plan["retain"] == ["releases/current", "releases/old", "releases/shared"]
    with pytest.raises(ValueError, match="incomplete"):
        retention_plan(
            graphs[:2],
            approved_namespaces=[],
            current_namespace="releases/current",
            candidates=["releases/shared"],
        )


def test_graph_preserves_exact_approved_release_source_bindings_and_distribution_terms():
    from opengeo_api.publication_graph import release_graph

    args = fixture()
    plan = plan_publication(**args)
    approved = {
        "manifest": {
            "artifacts": [
                {
                    "artifactId": "artifact",
                    "releaseId": "release",
                    "version": 3,
                    "sourceResources": [
                        {"datasetId": "dataset", "datasetVersionId": "edition", "sourceVersion": 2}
                    ],
                    "bucket": "private-source",
                    "objectKey": "private-key",
                }
            ],
            "referenceRights": [
                {
                    "resourceId": "resource",
                    "license": "CC-BY-4.0",
                    "attribution": "Original producer",
                }
            ],
        }
    }
    graph = release_graph(
        {
            **plan,
            "files": [entry for entry in plan["files"] if entry["kind"] != "release-manifest"],
        },
        request={},
        result={},
        revision={},
        approval=approved,
    )
    pin = graph["selections"]["artifacts"][0]
    assert (
        pin["releaseId"] == "release" and pin["sourceResources"][0]["datasetVersionId"] == "edition"
    )
    assert "bucket" not in pin and "objectKey" not in pin
    assert graph["rights"]["referenceRights"][0]["license"] == "CC-BY-4.0"
