"""Archive and remote references preserve exact custody without ticket or object IO."""

import asyncio
from copy import deepcopy
from unittest.mock import AsyncMock
from uuid import UUID

import pytest

from opengeo_api.analysis_evidence import ANALYSIS_EVIDENCE_PROPERTY
from opengeo_api.camera_evidence import CameraEvidenceAccessDenied
from opengeo_api.evidence_knowledge import (
    authorize_knowledge_evidence,
    prepare_knowledge_evidence_edit,
)
from opengeo_api.field_media_evidence import FIELD_MEDIA_EVIDENCE_PROPERTY
from opengeo_api.resource_knowledge import validate_knowledge
from opengeo_api.retained_evidence import RETAINED_EVIDENCE_PROPERTY
from test_analysis_media_evidence import (
    analysis,
    completed_analysis,
    field_media,
    knowledge,
    observation,
)
from test_camera_evidence import MEDIA_DATASET_ID, OTHER_USER_ID, OTHER_VERSION_ID, repository
from test_ingestion import ORG_ID, PROJECT_ID, USER_ID, FakeTransaction, context

SESSION = UUID("60000000-0000-4000-8000-000000000001")
PACKAGE = "70000000-0000-4000-8000-000000000001"


def archive_binding():
    return {
        "kind": "archive",
        "projectId": str(PROJECT_ID),
        "sessionId": str(SESSION),
        "ordinal": 0,
        "versionId": "exact-object-version",
        "sha256": "c" * 64,
        "sizeBytes": 42,
    }


def archive_analysis():
    value = analysis()
    value["runs"][0]["inputPins"][0].update(
        datasetId=None, versionId=None, archiveBinding=archive_binding()
    )
    return value


def archive_field(kind="audio", mime="audio/wav"):
    value = field_media(kind, mime)
    value["items"][0]["pin"].update(
        datasetId=None,
        datasetVersionId=None,
        version="exact-object-version",
        archiveBinding=archive_binding(),
    )
    return value


def archive_rows(**changes):
    receipt = {"key": "owned-prefix/original.wav", "version_id": "exact-object-version", **changes}
    return [(SESSION, 0, "c" * 64, 42, receipt)]


def retained(source_pins=None, summary=None):
    return {
        "schemaVersion": 1,
        "activePackageId": PACKAGE,
        "packages": [
            {
                "id": PACKAGE,
                "binding": archive_binding(),
                "packageSchema": "opengeo-scientific-evidence-package/1",
                "sha256": "c" * 64,
                "batchId": "batch-1",
                "predecessorId": None,
                "sourcePins": source_pins or [],
                "summary": summary or {"description": "Retained large field package"},
            }
        ],
    }


@pytest.mark.parametrize(
    "factory,property_id",
    [
        (archive_analysis, ANALYSIS_EVIDENCE_PROPERTY),
        (archive_field, FIELD_MEDIA_EVIDENCE_PROPERTY),
        (retained, RETAINED_EVIDENCE_PROPERTY),
    ],
)
def test_archive_receipt_authority_is_metadata_only_no_ticket_or_s3(
    factory, property_id, monkeypatch
):
    from opengeo_api.archive_manifest_records import ArchiveManifestRepository

    monkeypatch.setattr(
        ArchiveManifestRepository,
        "restore_ticket",
        AsyncMock(side_effect=AssertionError("must not mint ticket")),
    )
    candidate = knowledge(property_id, factory())
    assert validate_knowledge(candidate) == candidate
    transaction = FakeTransaction(all_rows=[archive_rows()])
    authority = AsyncMock()
    asyncio.run(
        authorize_knowledge_evidence(transaction, context(), candidate, archive_authority=authority)
    )
    authority.assert_awaited_once_with(transaction, context(), PROJECT_ID, SESSION)
    assert len(transaction.calls) == 1
    assert transaction.calls[0][2][1] == ORG_ID
    assert "o.state='complete'" in transaction.calls[0][1]
    assert "d.enabled" in transaction.calls[0][1]


@pytest.mark.parametrize(
    "rows",
    [
        [],
        [
            (
                SESSION,
                0,
                "d" * 64,
                42,
                {"key": "owned-prefix/original.wav", "version_id": "exact-object-version"},
            )
        ],
        [
            (
                SESSION,
                0,
                "c" * 64,
                43,
                {"key": "owned-prefix/original.wav", "version_id": "exact-object-version"},
            )
        ],
        archive_rows(version_id="different-version"),
        archive_rows(key=None),
    ],
)
def test_archive_missing_incomplete_checksum_size_or_object_version_mismatch_denies(rows):
    transaction = FakeTransaction(all_rows=[rows])
    with pytest.raises(CameraEvidenceAccessDenied):
        asyncio.run(
            authorize_knowledge_evidence(
                transaction,
                context(),
                knowledge(FIELD_MEDIA_EVIDENCE_PROPERTY, archive_field()),
                archive_authority=AsyncMock(),
            )
        )


@pytest.mark.parametrize(
    "one",
    [
        [None],
        [("member",), None],
        [("member",), (PROJECT_ID, "viewer")],
        [("member",), (PROJECT_ID, "editor"), None],
        [("member",), (PROJECT_ID, "editor"), ("uploading",)],
    ],
)
def test_existing_archive_creator_project_complete_policy_is_reused_and_denials_stop_before_receipt(
    one,
):
    transaction = FakeTransaction(one=one)
    store = repository(transaction)
    with pytest.raises(CameraEvidenceAccessDenied):
        asyncio.run(
            authorize_knowledge_evidence(
                transaction,
                context(),
                knowledge(FIELD_MEDIA_EVIDENCE_PROPERTY, archive_field()),
                archive_authority=store._authorize_evidence_archive,
            )
        )
    assert not any(call[0] == "all" for call in transaction.calls)


def test_completed_archive_policy_uses_current_actor_and_account_then_exact_receipt():
    transaction = FakeTransaction(
        one=[("member",), (PROJECT_ID, "editor"), ("complete",)], all_rows=[archive_rows()]
    )
    store = repository(transaction)
    asyncio.run(
        authorize_knowledge_evidence(
            transaction,
            context(),
            knowledge(FIELD_MEDIA_EVIDENCE_PROPERTY, archive_field()),
            archive_authority=store._authorize_evidence_archive,
        )
    )
    session_call = transaction.calls[-2]
    assert "created_by=%s" in session_call[1]
    assert session_call[2] == (ORG_ID, PROJECT_ID, SESSION, USER_ID)


def test_remote_revision_allows_explicit_unknown_upstream_checksum_with_independent_read():
    value = analysis()
    value["runs"][0]["inputPins"][0].update(versionId=None, sha256=None, sourceVersion=2)
    candidate = knowledge(ANALYSIS_EVIDENCE_PROPERTY, value)
    assert validate_knowledge(candidate) == candidate
    transaction = FakeTransaction(all_rows=[[(MEDIA_DATASET_ID, 2, "member", False, "view", None)]])
    asyncio.run(authorize_knowledge_evidence(transaction, context(), candidate))
    assert len(transaction.calls) == 1
    assert "app.external_source_revisions" in transaction.calls[0][1]
    assert "dataset_versions" not in transaction.calls[0][1]
    for rows in [
        [],
        [(MEDIA_DATASET_ID, 3, "member", False, "view", None)],
        [(MEDIA_DATASET_ID, 2, "member", False, None, None)],
    ]:
        with pytest.raises(CameraEvidenceAccessDenied):
            asyncio.run(
                authorize_knowledge_evidence(FakeTransaction(all_rows=[rows]), context(), candidate)
            )


def rollover():
    old_value = completed_analysis()
    previous = knowledge(ANALYSIS_EVIDENCE_PROPERTY, old_value)
    new_value = analysis()
    run = new_value["runs"][0]
    run["id"] = "sha256:" + "d" * 64
    new_value["activeRunId"] = run["id"]
    run["tasks"][0]["id"] = "sha256:" + "e" * 64
    run["tasks"][0]["locator"] = {"tile": [1, 0]}
    run["recipe"]["parameters"]["evidenceBatch"] = {
        "id": "batch-2",
        "predecessorPackageId": PACKAGE,
        "predecessorManifestSha256": "e" * 64,
    }
    package = retained(
        deepcopy(old_value["runs"][0]["inputPins"]),
        {
            "sealedRunIds": [old_value["activeRunId"]],
            "manifestSha256": "e" * 64,
            "predecessorKnowledgeVersion": 2,
        },
    )
    candidate = knowledge(ANALYSIS_EVIDENCE_PROPERTY, new_value)
    candidate["metadata"]["normalized"].append(
        knowledge(RETAINED_EVIDENCE_PROPERTY, package)["metadata"]["normalized"][0]
    )
    return previous, candidate


def test_rollover_requires_exact_prior_revision_and_all_source_pins():
    previous, candidate = rollover()
    saved = prepare_knowledge_evidence_edit(candidate, previous, USER_ID, expected_version=2)
    assert saved == candidate
    assert (
        previous["metadata"]["normalized"][0]["value"]["runs"][0]["events"][-1]["state"]
        == "completed"
    )
    for expected in [None, 1, 3]:
        with pytest.raises(ValueError):
            prepare_knowledge_evidence_edit(candidate, previous, USER_ID, expected_version=expected)


def test_rollover_cannot_drop_historical_authority_replay_completed_scope_or_seal_running_work():
    previous, candidate = rollover()
    candidate["metadata"]["normalized"][1]["value"]["packages"][0]["sourcePins"] = []
    with pytest.raises(ValueError, match="every prior input"):
        prepare_knowledge_evidence_edit(candidate, previous, USER_ID, expected_version=2)
    previous, candidate = rollover()
    candidate["metadata"]["normalized"][0]["value"]["runs"][0]["tasks"][0]["locator"] = {
        "tile": [0, 0]
    }
    with pytest.raises(ValueError, match="replay completed"):
        prepare_knowledge_evidence_edit(candidate, previous, USER_ID, expected_version=2)
    previous, candidate = rollover()
    previous["metadata"]["normalized"][0]["value"]["runs"][0]["events"].pop()
    with pytest.raises(ValueError, match="Running tasks"):
        prepare_knowledge_evidence_edit(candidate, previous, USER_ID, expected_version=2)


def test_retained_package_never_drops_original_source_authority_and_its_descriptor_is_immutable():
    _previous, candidate = rollover()
    candidate["metadata"]["normalized"][0]["value"]["runs"][0]["inputPins"][0]["versionId"] = str(
        OTHER_VERSION_ID
    )
    transaction = FakeTransaction(all_rows=[[(OTHER_VERSION_ID, MEDIA_DATASET_ID)], archive_rows()])
    with pytest.raises(CameraEvidenceAccessDenied):
        asyncio.run(
            authorize_knowledge_evidence(
                transaction, context(), candidate, archive_authority=AsyncMock()
            )
        )
    assert len(transaction.calls) == 1
    assert (
        len(transaction.calls[0][2][-1]) == 2
    )  # old private ancestor remains independently required
    changed = deepcopy(candidate)
    changed["metadata"]["normalized"][1]["value"]["packages"][0]["summary"]["description"] = (
        "rewritten"
    )
    with pytest.raises(ValueError, match="append-only"):
        prepare_knowledge_evidence_edit(changed, candidate, USER_ID, expected_version=3)


def test_field_capture_context_actor_and_time_are_server_bound():
    value = field_media()
    value["observations"].append(
        observation(
            layer="raw",
            value={
                "kind": "capture-context",
                "context": value["items"][0]["capture"],
                "priorContextObservationId": None,
                "actorId": str(USER_ID),
            },
        )
    )
    candidate = knowledge(FIELD_MEDIA_EVIDENCE_PROPERTY, value)
    saved = prepare_knowledge_evidence_edit(
        candidate, knowledge(FIELD_MEDIA_EVIDENCE_PROPERTY, field_media()), USER_ID
    )
    assert (
        saved["metadata"]["normalized"][0]["value"]["observations"][0]["createdAt"]
        != value["observations"][0]["createdAt"]
    )
    value["observations"][0]["value"]["actorId"] = str(OTHER_USER_ID)
    with pytest.raises(ValueError, match="authenticated actor"):
        prepare_knowledge_evidence_edit(
            candidate, knowledge(FIELD_MEDIA_EVIDENCE_PROPERTY, field_media()), USER_ID
        )


def test_qualified_scientific_recipe_requires_separate_code_and_model_taxonomy_weight_pins():
    value = analysis()
    value["runs"][0]["recipe"]["qualification"] = {
        "status": "qualified",
        "code": {"id": "code", "version": "1", "sha256": "a" * 64, "license": "Apache-2.0"},
        "components": [
            {
                "role": role,
                "notApplicable": True,
                "reason": "Deterministic operation has no model component",
            }
            for role in ["classifier", "detector", "taxonomy", "weights"]
        ],
    }
    assert validate_knowledge(knowledge(ANALYSIS_EVIDENCE_PROPERTY, value))
    value["runs"][0]["recipe"]["qualification"]["components"].pop()
    with pytest.raises(ValueError):
        validate_knowledge(knowledge(ANALYSIS_EVIDENCE_PROPERTY, value))


def test_large_archive_original_is_a_metadata_reference_without_local_byte_processing():
    value = archive_field()
    value["items"][0]["sizeBytes"] = 1024**3
    value["items"][0]["pin"]["archiveBinding"]["sizeBytes"] = 1024**3
    assert validate_knowledge(knowledge(FIELD_MEDIA_EVIDENCE_PROPERTY, value))
    del value["items"][0]["pin"]["archiveBinding"]
    with pytest.raises(ValueError):
        validate_knowledge(knowledge(FIELD_MEDIA_EVIDENCE_PROPERTY, value))
