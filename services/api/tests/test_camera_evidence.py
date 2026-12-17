"""Camera knowledge uses ordinary revisions and independent exact-version access."""

import asyncio
import json
from copy import deepcopy
from datetime import UTC, datetime
from uuid import UUID

import pytest

from opengeo_api.camera_evidence import (
    CAMERA_EVIDENCE_PROPERTY,
    CameraEvidenceAccessDenied,
    authorize_camera_evidence,
    camera_evidence_from_document,
    prepare_camera_evidence_edit,
    validate_camera_evidence,
)
from opengeo_api.ingestion import (
    IngestionAccessDenied,
    IngestionConflict,
    PostgresIngestionRepository,
)
from opengeo_api.resource_knowledge import empty_knowledge, validate_knowledge
from test_ingestion import (
    DATASET_ID,
    NOW,
    ORG_ID,
    USER_ID,
    VERSION_ID,
    FakeExecutor,
    FakeStorage,
    FakeTransaction,
    context,
    dataset_row,
)

MEDIA_DATASET_ID = UUID("90000000-0000-4000-8000-000000000001")
OTHER_USER_ID = UUID("20000000-0000-4000-8000-000000000002")
OTHER_VERSION_ID = UUID("83000000-0000-4000-8000-000000000002")
RUN_ID = "sha256:" + "b" * 64


def evidence():
    inventory = {
        "inventoryVersion": "1",
        "mediaDatasetId": str(MEDIA_DATASET_ID),
        "mediaVersionId": str(VERSION_ID),
        "images": [
            {
                "id": "image-1",
                "path": "camera-a/image-1.jpg",
                "sha256": "a" * 64,
                "sizeBytes": 42,
                "mimeType": "image/jpeg",
                "sourceSequenceId": "sequence-1",
                "sourceLabels": ["deer"],
                "location": None,
                "effort": None,
            }
        ],
        "sourceProvenance": {"provider": "retained archive; attribution unverified"},
    }
    return {
        "schemaVersion": 1,
        "input": inventory,
        "inputStates": [],
        "runs": [
            {
                "id": RUN_ID,
                "inputPin": {**deepcopy(inventory), "inventorySha256": "c" * 64},
                "recipe": {
                    "name": "SpeciesNet import",
                    "version": "1",
                    "model": "SpeciesNet",
                    "modelVersion": "retained-version",
                    "parameters": {"threshold": 0.5},
                },
                "predictions": [
                    {
                        "imageId": "image-1",
                        "raw": {
                            "filepath": "camera-a/image-1.jpg",
                            "prediction": "deer",
                            "confidence": 0.7,
                        },
                        "components": {"classifierVersion": "retained-version"},
                        "importedAt": "2026-11-29T10:00:00Z",
                    }
                ],
                "completedImageIds": ["image-1"],
                "failures": [],
                "createdAt": "2026-11-29T09:00:00Z",
            }
        ],
        "reviews": [],
        "activeRunId": RUN_ID,
    }


def document(value=None):
    result = empty_knowledge()
    result["metadata"]["normalized"].append(
        {
            "subject": "resource",
            "property": CAMERA_EVIDENCE_PROPERTY,
            "value": evidence() if value is None else value,
            "provenance": "derived",
        }
    )
    return result


def review(*, actor=USER_ID):
    return {
        "id": "review-1",
        "runId": RUN_ID,
        "imageId": "image-1",
        "decision": "correct",
        "labels": ["elk"],
        "reason": "Antler shape reviewed",
        "reviewerId": str(actor),
        "createdAt": "2000-01-01T00:00:00Z",
    }


def media_rows(*, owner=False, permission="view", project_role=None):
    return [(VERSION_ID, "member", owner, permission, project_role)]


def save_transaction(previous=None, *, role="editor", rows=None, expected=0):
    return FakeTransaction(
        one=[
            (DATASET_ID,),
            ("member",),
            dataset_row(owner=False, project_role=role),
            (expected, json.dumps(previous)) if previous is not None else None,
        ],
        all_rows=rows if rows is not None else [[(VERSION_ID, MEDIA_DATASET_ID)], media_rows()],
    )


def repository(transaction):
    return PostgresIngestionRepository(FakeExecutor([transaction]), FakeStorage())


def inserted_document(transaction):
    inserts = [call for call in transaction.calls if "INSERT INTO app.dataset_knowledge" in call[1]]
    assert len(inserts) == 1
    return inserts[0][2][3].obj


def test_camera_inventory_retains_source_raw_and_review_as_distinct_records():
    value = evidence()
    value["reviews"].append(review())
    assert validate_knowledge(document(value)) == document(value)
    assert value["input"]["images"][0]["sourceLabels"] == ["deer"]
    assert value["runs"][0]["predictions"][0]["raw"]["prediction"] == "deer"
    assert value["reviews"][0]["labels"] == ["elk"]


@pytest.mark.parametrize(
    "change",
    [
        lambda value: value.update(schemaVersion=True),
        lambda value: value["input"].update(inventoryVersion=1),
        lambda value: value["input"].update(mediaVersionId="not-a-version"),
        lambda value: value["input"]["images"][0].update(path="../private.jpg"),
        lambda value: value["input"]["images"][0].update(path="https://example.org/image.jpg"),
        lambda value: value["input"]["images"][0].update(path="image%2fprivate.jpg"),
        lambda value: value["input"]["images"][0].update(sha256="unverified"),
        lambda value: value["input"]["images"][0].update(sizeBytes=True),
        lambda value: value["input"]["images"].append(deepcopy(value["input"]["images"][0])),
        lambda value: value["runs"][0]["predictions"][0]["raw"].update(filepath="different.jpg"),
        lambda value: value["runs"][0]["predictions"][0]["raw"].update(sha256="d" * 64),
        lambda value: value["runs"][0].update(completedImageIds=[]),
        lambda value: value["runs"][0]["recipe"]["parameters"].update(threshold=float("nan")),
        lambda value: value["input"].update(notice="x" * 32768),
        lambda value: value.update(activeRunId="unknown"),
        lambda value: value.update(
            inputStates=[{"imageId": "other", "state": "available", "reason": "Read"}]
        ),
    ],
)
def test_camera_schema_rejects_invalid_pins_prediction_mapping_and_oversize(change):
    value = evidence()
    change(value)
    with pytest.raises(ValueError):
        validate_camera_evidence(value)


@pytest.mark.parametrize("level", ["curated", "inferred"])
def test_camera_assertion_cannot_bypass_guard_through_another_metadata_level(level):
    candidate = document()
    assertion = candidate["metadata"]["normalized"].pop()
    candidate["metadata"][level].append(assertion)
    with pytest.raises(ValueError, match="one normalized resource assertion"):
        validate_knowledge(candidate)


def test_duplicate_or_noncanonical_camera_assertion_is_rejected():
    candidate = document()
    candidate["metadata"]["normalized"].append(deepcopy(candidate["metadata"]["normalized"][0]))
    with pytest.raises(ValueError):
        validate_knowledge(candidate)
    candidate = document()
    candidate["metadata"]["normalized"][0]["agent"] = "trusted system"
    with pytest.raises(ValueError):
        validate_knowledge(candidate)


@pytest.mark.parametrize(
    "change",
    [
        lambda value: value["runs"][0]["inputPin"]["images"][0].update(sourceLabels=["elk"]),
        lambda value: value["runs"][0]["inputPin"].update(inventorySha256="f" * 64),
        lambda value: value["runs"][0]["recipe"].update(modelVersion="another-model"),
        lambda value: value["runs"][0]["predictions"][0]["raw"].update(prediction="elk"),
        lambda value: value["runs"][0]["predictions"][0]["components"].update(
            classifierVersion="other"
        ),
        lambda value: value["runs"][0].update(predictions=[], completedImageIds=[]),
        lambda value: value.update(runs=[], activeRunId=None),
    ],
)
def test_committed_sources_recipes_and_completed_results_are_append_only(change):
    previous = document()
    candidate = deepcopy(previous)
    value = camera_evidence_from_document(candidate)
    change(value)
    value["activeRunId"] = None
    with pytest.raises(ValueError):
        prepare_camera_evidence_edit(candidate, previous, USER_ID)


def test_immutable_raw_json_does_not_alias_python_boolean_and_number():
    previous = document()
    camera_evidence_from_document(previous)["runs"][0]["predictions"][0]["raw"]["count"] = 1
    candidate = deepcopy(previous)
    camera_evidence_from_document(candidate)["runs"][0]["predictions"][0]["raw"]["count"] = True
    with pytest.raises(ValueError, match="cannot be rewritten"):
        prepare_camera_evidence_edit(candidate, previous, USER_ID)


def test_inventory_changes_create_an_independent_run_and_preserve_prior_evidence():
    previous = document()
    candidate = deepcopy(previous)
    value = camera_evidence_from_document(candidate)
    value["input"]["inventoryVersion"] = "2"
    value["input"]["images"][0]["sourceLabels"] = ["elk"]
    value["activeRunId"] = None
    assert prepare_camera_evidence_edit(candidate, previous, USER_ID) == candidate
    new_run = deepcopy(value["runs"][0])
    new_run.update(
        id="sha256:" + "f" * 64,
        inputPin={**deepcopy(value["input"]), "inventorySha256": "d" * 64},
        predictions=[],
        completedImageIds=[],
    )
    value["runs"].append(new_run)
    value["activeRunId"] = new_run["id"]
    saved = prepare_camera_evidence_edit(candidate, previous, USER_ID)
    assert camera_evidence_from_document(saved)["runs"][0] == evidence()["runs"][0]


def test_new_run_cannot_inject_a_foreign_historical_inventory():
    candidate = document()
    value = camera_evidence_from_document(candidate)
    value["activeRunId"] = None
    value["runs"][0]["inputPin"]["inventoryVersion"] = "foreign"
    with pytest.raises(ValueError, match="current inventory"):
        prepare_camera_evidence_edit(candidate, empty_knowledge(), USER_ID)


def test_new_review_actor_is_authenticated_and_time_is_server_owned():
    previous = document()
    candidate = deepcopy(previous)
    camera_evidence_from_document(candidate)["reviews"].append(review())
    saved = prepare_camera_evidence_edit(candidate, previous, USER_ID, now=NOW)
    event = camera_evidence_from_document(saved)["reviews"][0]
    assert event["reviewerId"] == str(USER_ID)
    assert event["createdAt"] == NOW.isoformat().replace("+00:00", "Z")
    assert camera_evidence_from_document(candidate)["reviews"][0]["createdAt"].startswith("2000")


def test_forged_review_is_rejected_and_exact_other_actor_history_can_be_retained():
    previous = document()
    candidate = deepcopy(previous)
    camera_evidence_from_document(candidate)["reviews"].append(review(actor=OTHER_USER_ID))
    with pytest.raises(ValueError, match="authenticated reviewer"):
        prepare_camera_evidence_edit(candidate, previous, USER_ID)
    # A later editor may retain an event committed by a different authenticated actor.
    assert prepare_camera_evidence_edit(candidate, candidate, USER_ID) == candidate
    changed = deepcopy(candidate)
    camera_evidence_from_document(changed)["reviews"][0]["reason"] = "forged revision"
    with pytest.raises(ValueError, match="review history"):
        prepare_camera_evidence_edit(changed, candidate, USER_ID)
    with pytest.raises(ValueError, match="history cannot be removed"):
        prepare_camera_evidence_edit(empty_knowledge(), candidate, USER_ID)


def test_existing_run_resumes_by_appending_results_without_replaying_completed_images():
    previous = document()
    prior = camera_evidence_from_document(previous)
    prior["runs"][0].update(predictions=[], completedImageIds=[])
    candidate = document()
    assert prepare_camera_evidence_edit(candidate, previous, USER_ID) == candidate


@pytest.mark.parametrize(
    "rows",
    [
        [],
        [(VERSION_ID, DATASET_ID)],  # parent dataset grant cannot impersonate media ownership
        [(OTHER_VERSION_ID, MEDIA_DATASET_ID)],
    ],
)
def test_exact_media_dataset_version_ownership_is_required(rows):
    transaction = FakeTransaction(all_rows=[rows])
    with pytest.raises(CameraEvidenceAccessDenied):
        asyncio.run(authorize_camera_evidence(transaction, context(), document()))
    assert len(transaction.calls) == 1
    assert transaction.calls[0][2] == (ORG_ID, [VERSION_ID])


@pytest.mark.parametrize("media_permission", [[], media_rows(permission=None)])
def test_parent_edit_grant_does_not_grant_media_and_revoked_version_is_unavailable(
    media_permission,
):
    transaction = save_transaction(rows=[[(VERSION_ID, MEDIA_DATASET_ID)], media_permission])
    with pytest.raises(IngestionAccessDenied):
        asyncio.run(
            repository(transaction).save_dataset_knowledge(context(), DATASET_ID, document(), 0)
        )
    assert all("INSERT" not in call[1] for call in transaction.calls)


def test_viewer_cannot_write_evidence_even_when_media_would_be_readable():
    transaction = save_transaction(role="viewer")
    with pytest.raises(IngestionAccessDenied):
        asyncio.run(
            repository(transaction).save_dataset_knowledge(context(), DATASET_ID, document(), 0)
        )
    assert not any(call[0] == "all" for call in transaction.calls)


def test_stale_metadata_revision_stops_before_any_media_queries_or_writes():
    transaction = save_transaction(previous=document(), expected=2)
    with pytest.raises(IngestionConflict, match="metadata_version_conflict"):
        asyncio.run(
            repository(transaction).save_dataset_knowledge(context(), DATASET_ID, document(), 1)
        )
    assert not any(call[0] == "all" or "INSERT" in call[1] for call in transaction.calls)


def test_save_uses_same_transaction_for_lock_independent_media_access_and_revision_insert():
    candidate = document()
    camera_evidence_from_document(candidate)["reviews"].append(review())
    transaction = save_transaction()

    # Emulate INSERT RETURNING with the document actually submitted by the repository.
    original_fetch = transaction.fetch_one

    async def fetch(statement, parameters=()):
        if "INSERT INTO app.dataset_knowledge_revisions" in statement:
            transaction.calls.append(("one", statement, tuple(parameters)))
            return (1, json.dumps(parameters[3].obj), USER_ID, NOW)
        return await original_fetch(statement, parameters)

    transaction.fetch_one = fetch
    result = asyncio.run(
        repository(transaction).save_dataset_knowledge(context(), DATASET_ID, candidate, 0)
    )
    stored = inserted_document(transaction)
    assert result["document"] == stored
    assert result["version"] == 1
    timestamp = camera_evidence_from_document(stored)["reviews"][0]["createdAt"]
    assert datetime.fromisoformat(timestamp.replace("Z", "+00:00")).tzinfo == UTC
    assert not timestamp.startswith("2000")
    assert "FOR UPDATE" in transaction.calls[0][1]
    assert "FROM app.dataset_versions" in transaction.calls[-3][1]
    assert "JOIN app.datasets" in transaction.calls[-2][1]
    assert "FOR SHARE OF dataset" in transaction.calls[-2][1]
    assert all("analysis_jobs" not in call[1] for call in transaction.calls)


@pytest.mark.parametrize("version", [None, 1])
@pytest.mark.parametrize("permission", [[], media_rows(permission=None)])
def test_current_and_historical_reads_fail_closed_after_media_access_revocation(
    version, permission
):
    transaction = FakeTransaction(
        one=[("member",), dataset_row(), (1, json.dumps(document()), USER_ID, NOW)],
        all_rows=[[(VERSION_ID, MEDIA_DATASET_ID)], permission],
    )
    with pytest.raises(IngestionAccessDenied):
        asyncio.run(repository(transaction).get_dataset_knowledge(context(), DATASET_ID, version))
    assert all("INSERT" not in call[1] for call in transaction.calls)


def test_read_authorizes_current_inventory_and_every_historical_run_media_version_together():
    candidate = document()
    value = camera_evidence_from_document(candidate)
    value["input"]["mediaVersionId"] = str(OTHER_VERSION_ID)
    value["activeRunId"] = None
    transaction = FakeTransaction(
        one=[("member",), dataset_row(), (2, json.dumps(candidate), USER_ID, NOW)],
        all_rows=[
            [(VERSION_ID, MEDIA_DATASET_ID), (OTHER_VERSION_ID, MEDIA_DATASET_ID)],
            [*media_rows(), (OTHER_VERSION_ID, "member", False, "view", None)],
        ],
    )
    result = asyncio.run(repository(transaction).get_dataset_knowledge(context(), DATASET_ID))
    assert result["document"] == candidate
    assert transaction.calls[-2][2] == (ORG_ID, sorted([VERSION_ID, OTHER_VERSION_ID], key=str))
    assert transaction.calls[-1][2][-1] == sorted([VERSION_ID, OTHER_VERSION_ID], key=str)


@pytest.mark.parametrize("change_hash", [False, True])
def test_new_run_id_cannot_relabel_same_sources_and_recipe_to_rewrite_predictions(change_hash):
    candidate = document()
    value = camera_evidence_from_document(candidate)
    duplicate = deepcopy(value["runs"][0])
    duplicate["id"] = "sha256:" + "d" * 64
    duplicate["predictions"][0]["raw"]["prediction"] = "elk"
    if change_hash:
        duplicate["inputPin"]["inventorySha256"] = "e" * 64
    value["runs"].append(duplicate)
    with pytest.raises(ValueError):
        validate_camera_evidence(value)


def test_successful_raw_result_preserves_empty_failure_fields():
    candidate = document()
    raw = camera_evidence_from_document(candidate)["runs"][0]["predictions"][0]["raw"]
    raw.update(failures=[], error=None)
    assert validate_knowledge(candidate) == candidate


@pytest.mark.parametrize("subject", ["resource", "urn:distribution:archive"])
def test_duplicate_camera_property_and_distribution_subject_cannot_bypass_guard(subject):
    candidate = document()
    candidate["distributions"].append({"id": "urn:distribution:archive", "custody": "hosted"})
    assertion = deepcopy(candidate["metadata"]["normalized"][0])
    assertion["subject"] = subject
    candidate["metadata"]["normalized"].append(assertion)
    with pytest.raises(ValueError):
        validate_knowledge(candidate)


def test_image_media_reference_requires_both_exact_dataset_and_version_ids():
    candidate = document()
    value = camera_evidence_from_document(candidate)
    value["input"]["images"][0]["mediaDatasetId"] = str(MEDIA_DATASET_ID)
    with pytest.raises(ValueError, match="supplied together"):
        validate_knowledge(candidate)


def test_one_unreadable_photo_among_24_denies_the_whole_evidence_record():
    value = evidence()
    value.update(runs=[], activeRunId=None)
    value["input"]["images"] = []
    versions = [(VERSION_ID, MEDIA_DATASET_ID)]
    permissions = media_rows()
    for index in range(24):
        dataset_id = UUID(f"90000000-0000-4000-8000-{index + 10:012d}")
        version_id = UUID(f"83000000-0000-4000-8000-{index + 10:012d}")
        value["input"]["images"].append(
            {
                "id": f"image-{index}",
                "path": f"image-{index}.jpg",
                "sha256": "a" * 64,
                "mimeType": "image/jpeg",
                "sizeBytes": 42,
                "mediaDatasetId": str(dataset_id),
                "mediaVersionId": str(version_id),
            }
        )
        versions.append((version_id, dataset_id))
        if index != 23:
            permissions.append((version_id, "member", False, "view", None))
    candidate = document(value)
    transaction = FakeTransaction(all_rows=[versions, permissions])
    with pytest.raises(CameraEvidenceAccessDenied):
        asyncio.run(authorize_camera_evidence(transaction, context(), candidate))
    assert len(transaction.calls[0][2][-1]) == 25
    assert len(transaction.calls[1][2][-1]) == 25


def test_metadata_without_camera_evidence_adds_no_media_queries():
    transaction = FakeTransaction()
    asyncio.run(authorize_camera_evidence(transaction, context(), empty_knowledge()))
    assert transaction.calls == []


@pytest.mark.parametrize("kind", ["project", "publication", "collection"])
def test_authored_knowledge_cannot_store_camera_evidence_outside_guarded_dataset_path(kind):
    from opengeo_api.authored_knowledge import PostgresAuthoredKnowledgeRepository
    from opengeo_api.workspace_collections import CollectionAccessDenied

    transaction = FakeTransaction()
    executor = FakeExecutor([transaction])
    store = PostgresAuthoredKnowledgeRepository(executor, None)
    with pytest.raises(CollectionAccessDenied):
        asyncio.run(store.save(context(), kind, DATASET_ID, document(), 0))
    assert transaction.calls == []


@pytest.mark.parametrize("kind", ["project", "publication", "collection"])
def test_authored_knowledge_reads_fail_closed_for_reserved_camera_property(kind):
    from opengeo_api.authored_knowledge import PostgresAuthoredKnowledgeRepository
    from opengeo_api.workspace_collections import CollectionAccessDenied

    with pytest.raises(CollectionAccessDenied):
        PostgresAuthoredKnowledgeRepository._record(
            kind, DATASET_ID, (1, json.dumps(document()), USER_ID, NOW), True
        )


def test_location_knowledge_cannot_store_or_return_reserved_camera_property():
    from opengeo_api.workspace_locations import (
        LocationAccessDenied,
        PostgresLocationRepository,
    )

    location = {
        "title": "Camera area",
        "canonical_uri": None,
        "aliases": [],
        "identifiers": [],
        "geometry": None,
        "knowledge": document(),
    }
    transaction = FakeTransaction()
    store = PostgresLocationRepository(FakeExecutor([transaction]))
    with pytest.raises(ValueError, match="only supported in dataset knowledge"):
        asyncio.run(store.save(context(), location))
    assert transaction.calls == []
    read = FakeTransaction(one=[(1, USER_ID, USER_ID, 0, "owner"), (json.dumps(location),)])
    with pytest.raises(LocationAccessDenied):
        asyncio.run(PostgresLocationRepository(FakeExecutor([read])).read(context(), DATASET_ID))
    assert len(read.calls) == 2
