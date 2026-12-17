"""One metadata boundary for guarded camera, analysis and field-media assertions."""

from copy import deepcopy
from typing import Any
from uuid import UUID

from opengeo_api.analysis_evidence import (
    ANALYSIS_EVIDENCE_PROPERTY,
    prepare_analysis_evidence_edit,
    validate_analysis_evidence,
)
from opengeo_api.camera_evidence import (
    CAMERA_EVIDENCE_PROPERTY,
    CameraEvidenceAccessDenied,
    _semantic_key,
    _uuid,
    authorize_evidence_version_map,
    prepare_camera_evidence_edit,
    validate_camera_evidence,
)
from opengeo_api.field_media_evidence import (
    FIELD_MEDIA_EVIDENCE_PROPERTY,
    prepare_field_media_evidence_edit,
    validate_field_media_evidence,
)
from opengeo_api.retained_evidence import (
    RETAINED_EVIDENCE_PROPERTY,
    ArchiveAuthority,
    authorize_archive_bindings,
    authorize_remote_sources,
    checksum,
    prepare_retained_packages,
    validate_retained_packages,
)
from opengeo_api.tenant_database import TenantContext, TenantTransaction

VALIDATORS = {
    CAMERA_EVIDENCE_PROPERTY: validate_camera_evidence,
    ANALYSIS_EVIDENCE_PROPERTY: validate_analysis_evidence,
    FIELD_MEDIA_EVIDENCE_PROPERTY: validate_field_media_evidence,
    RETAINED_EVIDENCE_PROPERTY: validate_retained_packages,
}


def knowledge_evidence(document: dict[str, Any]) -> dict[str, dict[str, Any]]:
    found: dict[str, dict[str, Any]] = {}
    for level in ("normalized", "curated", "inferred"):
        for assertion in document["metadata"][level]:
            property_id = assertion.get("property")
            if not isinstance(property_id, str):
                raise ValueError("Evidence assertion property must be a vocabulary identifier")
            if property_id not in VALIDATORS:
                continue
            if (
                property_id in found
                or level != "normalized"
                or set(assertion) != {"subject", "property", "value", "provenance"}
                or assertion["subject"] != "resource"
                or assertion["provenance"] != "derived"
            ):
                raise ValueError("Evidence requires one normalized resource assertion per property")
            try:
                found[property_id] = VALIDATORS[property_id](assertion["value"])
            except (TypeError, KeyError, AttributeError, IndexError) as error:
                raise ValueError("Evidence contains invalid field types") from error
    return found


def prepare_knowledge_evidence_edit(
    candidate: dict[str, Any],
    previous: dict[str, Any],
    actor_id: UUID,
    *,
    expected_version: int | None = None,
) -> dict[str, Any]:
    old = knowledge_evidence(previous)
    new = knowledge_evidence(candidate)
    if old.keys() - new.keys():
        raise ValueError("Retained evidence history cannot be removed")
    rollover = False
    if ANALYSIS_EVIDENCE_PROPERTY in old and ANALYSIS_EVIDENCE_PROPERTY in new:
        old_analysis, new_analysis = (
            old[ANALYSIS_EVIDENCE_PROPERTY],
            new[ANALYSIS_EVIDENCE_PROPERTY],
        )
        retained = old.get(RETAINED_EVIDENCE_PROPERTY, {}).get("packages", [])
        for package in new.get(RETAINED_EVIDENCE_PROPERTY, {}).get("packages", [])[len(retained) :]:
            summary = package["summary"]
            if (
                summary.get("predecessorKnowledgeVersion") != expected_version
                or expected_version is None
            ):
                continue
            sealed = summary.get("sealedRunIds")
            if not isinstance(sealed, list) or set(sealed) != {
                run["id"] for run in old_analysis["runs"]
            }:
                continue
            checksum(summary.get("manifestSha256"))
            pinned = {_semantic_key(pin) for pin in package["sourcePins"]}
            if not all(
                _semantic_key(pin) in pinned
                for run in old_analysis["runs"]
                for pin in run["inputPins"]
            ):
                raise ValueError("Rollover must preserve every prior input authority pin")
            if {run["id"] for run in old_analysis["runs"]} & {
                run["id"] for run in new_analysis["runs"]
            }:
                continue
            _verify_rollover_tasks(old_analysis, new_analysis)
            for run in new_analysis["runs"]:
                batch = run["recipe"]["parameters"].get("evidenceBatch")
                if (
                    not isinstance(batch, dict)
                    or batch.get("predecessorPackageId") != package["id"]
                    or batch.get("predecessorManifestSha256") != summary["manifestSha256"]
                ):
                    raise ValueError(
                        "Successor analysis must retain its exact predecessor package link"
                    )
            rollover = True
            break
    result = (
        prepare_camera_evidence_edit(candidate, previous, actor_id)
        if CAMERA_EVIDENCE_PROPERTY in new
        else deepcopy(candidate)
    )
    for assertion in result["metadata"]["normalized"]:
        property_id = assertion["property"]
        if property_id == ANALYSIS_EVIDENCE_PROPERTY:
            assertion["value"] = prepare_analysis_evidence_edit(
                assertion["value"], None if rollover else old.get(property_id), actor_id
            )
        elif property_id == FIELD_MEDIA_EVIDENCE_PROPERTY:
            assertion["value"] = prepare_field_media_evidence_edit(
                assertion["value"], old.get(property_id), actor_id
            )
        elif property_id == RETAINED_EVIDENCE_PROPERTY:
            assertion["value"] = prepare_retained_packages(assertion["value"], old.get(property_id))
    return result


def _task_fingerprint(run: dict[str, Any], task: dict[str, Any]) -> str:
    recipe = deepcopy(run["recipe"])
    recipe["parameters"].pop("evidenceBatch", None)
    pins = {pin["id"]: pin for pin in run["inputPins"]}
    return _semantic_key(
        {
            "recipe": recipe,
            "task": {key: task[key] for key in ("kind", "locator", "coverage")},
            "inputs": [
                {key: value for key, value in pins[identity].items() if key != "id"}
                for identity in task["inputIds"]
            ],
        }
    )


def _verify_rollover_tasks(old: dict[str, Any], new: dict[str, Any]) -> None:
    completed: set[str] = set()
    for run in old["runs"]:
        states: dict[str, str] = {}
        for event in run["events"]:
            if event["stage"] == "execution":
                states[event["taskId"]] = event["state"]
        if "running" in states.values():
            raise ValueError("Running tasks must finish or cancel before sealing an analysis batch")
        completed.update(
            _task_fingerprint(run, task)
            for task in run["tasks"]
            if states.get(task["id"]) == "completed"
        )
    if any(
        _task_fingerprint(run, task) in completed for run in new["runs"] for task in run["tasks"]
    ):
        raise ValueError(
            "Rollover cannot replay completed work under unchanged source pins and recipe"
        )


async def authorize_knowledge_evidence(
    transaction: TenantTransaction,
    context: TenantContext,
    document: dict[str, Any],
    *,
    archive_authority: ArchiveAuthority | None = None,
) -> None:
    evidence = knowledge_evidence(document)
    expected: dict[UUID, UUID] = {}
    archives: dict[str, dict[str, Any]] = {}
    sources: set[tuple[UUID, int]] = set()

    def pin_reference(pin: dict[str, Any]) -> None:
        if "archiveBinding" in pin:
            binding = pin["archiveBinding"]
            archives[_semantic_key(binding)] = binding
        elif "sourceVersion" in pin:
            sources.add((_uuid(pin["datasetId"]), pin["sourceVersion"]))
        else:
            reference(pin["datasetId"], pin["versionId"])

    def reference(dataset_id: Any, version_id: Any) -> None:
        try:
            dataset, version = _uuid(dataset_id), _uuid(version_id)
        except ValueError as error:
            raise CameraEvidenceAccessDenied(
                "Evidence requires registered exact source versions"
            ) from error
        if version in expected and expected[version] != dataset:
            raise CameraEvidenceAccessDenied("Evidence source version is unavailable")
        expected[version] = dataset

    for property_id, value in evidence.items():
        if property_id == CAMERA_EVIDENCE_PROPERTY:
            for inventory in [value["input"], *(run["inputPin"] for run in value["runs"])]:
                if "archiveBinding" in inventory:
                    archives[_semantic_key(inventory["archiveBinding"])] = inventory[
                        "archiveBinding"
                    ]
                else:
                    reference(inventory["mediaDatasetId"], inventory["mediaVersionId"])
                for image in inventory["images"]:
                    if "archiveBinding" in image:
                        archives[_semantic_key(image["archiveBinding"])] = image["archiveBinding"]
                    elif "mediaVersionId" in image:
                        reference(image["mediaDatasetId"], image["mediaVersionId"])
        elif property_id == ANALYSIS_EVIDENCE_PROPERTY:
            for run in value["runs"]:
                for pin in run["inputPins"]:
                    pin_reference(pin)
        elif property_id == FIELD_MEDIA_EVIDENCE_PROPERTY:
            for item in value["items"]:
                pin = item["pin"]
                if "archiveBinding" in pin:
                    archives[_semantic_key(pin["archiveBinding"])] = pin["archiveBinding"]
                else:
                    reference(pin["datasetId"], pin["datasetVersionId"])
        elif property_id == RETAINED_EVIDENCE_PROPERTY:
            for package in value["packages"]:
                archives[_semantic_key(package["binding"])] = package["binding"]
                for pin in package["sourcePins"]:
                    pin_reference(pin)
    if len(expected) + len(archives) + len(sources) > 64:
        raise CameraEvidenceAccessDenied("Evidence source references exceed their bound")
    await authorize_evidence_version_map(transaction, context, expected)
    await authorize_remote_sources(transaction, context, sources)
    await authorize_archive_bindings(
        transaction, context, list(archives.values()), archive_authority
    )
