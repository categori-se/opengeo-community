"""Exact existing Archive receipts and retained package descriptors; no object IO."""

import re
from collections.abc import Awaitable, Callable
from copy import deepcopy
from typing import Any
from uuid import UUID

from psycopg.types.json import Jsonb

from opengeo_api.authorization import (
    Action,
    AuthorizationDenied,
    Roles,
    authorize,
)
from opengeo_api.camera_evidence import (
    CameraEvidenceAccessDenied,
    _array,
    _bounded_json,
    _object,
    _same,
    _text,
    _uuid,
)
from opengeo_api.tenant_database import TenantContext, TenantTransaction

RETAINED_EVIDENCE_PROPERTY = "https://opengeo.tools/ns/retainedEvidencePackage"
ArchiveAuthority = Callable[[TenantTransaction, TenantContext, UUID, UUID], Awaitable[None]]


def checksum(value: Any, *, unknown: bool = False) -> None:
    if value is None and unknown:
        return
    if not isinstance(value, str) or re.fullmatch(r"[0-9a-f]{64}", value) is None:
        raise ValueError("Evidence requires an exact SHA256 or an explicit permitted unknown")


def validate_archive_binding(value: Any) -> dict[str, Any]:
    binding = _object(
        value, {"kind", "projectId", "sessionId", "ordinal", "versionId", "sha256", "sizeBytes"}
    )
    if binding["kind"] != "archive":
        raise ValueError("Unsupported archive binding kind")
    _uuid(binding["projectId"])
    _uuid(binding["sessionId"])
    if type(binding["ordinal"]) is not int or not 0 <= binding["ordinal"] < 100_000:
        raise ValueError("Archive file ordinal is invalid")
    version = _text(binding["versionId"], 1024)
    if version == "null" or any(ord(char) < 32 or ord(char) == 127 for char in version):
        raise ValueError("Archive evidence requires an exact object version")
    checksum(binding["sha256"])
    if type(binding["sizeBytes"]) is not int or not 1 <= binding["sizeBytes"] <= 5 * 1024**4:
        raise ValueError("Archive evidence byte length is invalid")
    return binding


def validate_input_pin(value: Any) -> dict[str, Any]:
    pin = _object(
        value, {"id", "datasetId", "versionId", "sha256"}, {"archiveBinding", "sourceVersion"}
    )
    _text(pin["id"], 128)
    if "archiveBinding" in pin:
        binding = validate_archive_binding(pin["archiveBinding"])
        if (
            pin["datasetId"] is not None
            or pin["versionId"] is not None
            or "sourceVersion" in pin
            or pin["sha256"] != binding["sha256"]
        ):
            raise ValueError("Archive evidence cannot impersonate a Dataset version")
    elif "sourceVersion" in pin:
        _uuid(pin["datasetId"])
        if (
            pin["versionId"] is not None
            or type(pin["sourceVersion"]) is not int
            or not 1 <= pin["sourceVersion"] <= 2**53 - 1
        ):
            raise ValueError("Referenced evidence requires an exact source revision")
        checksum(pin["sha256"], unknown=True)
    else:
        _uuid(pin["datasetId"])
        _uuid(pin["versionId"])
        checksum(pin["sha256"])
    return pin


def validate_execution_qualification(value: Any) -> None:
    record = _object(value, {"status"}, {"code", "components"})
    if record["status"] not in {"qualified", "unknown", "unqualified"}:
        raise ValueError("Scientific execution qualification is invalid")
    if record["status"] != "qualified":
        return

    def component(pin: Any, *, role: bool = False) -> None:
        _object(pin, {"id", "version", "sha256", "license"}, {"role"} if role else set())
        for field in ("id", "version", "license"):
            _text(pin[field], 512)
        checksum(pin["sha256"])

    component(record.get("code"))
    roles: set[str] = set()
    for pin in _array(record.get("components"), 4):
        role = pin.get("role") if isinstance(pin, dict) else None
        if role not in {"classifier", "detector", "taxonomy", "weights"} or role in roles:
            raise ValueError(
                "Scientific qualification needs four explicit distinct component roles"
            )
        roles.add(role)
        if pin.get("notApplicable") is True:
            _object(pin, {"role", "notApplicable", "reason"})
            _text(pin["reason"], 512)
        else:
            component(pin, role=True)
    if roles != {"classifier", "detector", "taxonomy", "weights"}:
        raise ValueError("Scientific qualification needs every explicit component role")


def validate_retained_packages(value: Any) -> dict[str, Any]:
    _bounded_json(value)
    result = _object(value, {"schemaVersion", "packages", "activePackageId"})
    if type(result["schemaVersion"]) is not int or result["schemaVersion"] != 1:
        raise ValueError("Unsupported retained evidence schema")
    packages: dict[str, dict[str, Any]] = {}
    for package in _array(result["packages"], 24):
        _object(
            package,
            {
                "id",
                "binding",
                "packageSchema",
                "sha256",
                "summary",
                "batchId",
                "predecessorId",
                "sourcePins",
            },
        )
        identity = str(_uuid(package["id"]))
        if identity in packages:
            raise ValueError("Retained evidence package identities must be unique")
        binding = validate_archive_binding(package["binding"])
        if package["sha256"] != binding["sha256"]:
            raise ValueError("Retained package checksum does not match its exact Archive binding")
        _text(package["packageSchema"], 240)
        _text(package["batchId"], 128)
        if not isinstance(package["summary"], dict):
            raise ValueError("Retained package summary must be bounded JSON")
        summary = package["summary"]
        seal_fields = {"sealedRunIds", "manifestSha256", "predecessorKnowledgeVersion"}
        if seal_fields & summary.keys():
            if not seal_fields <= summary.keys():
                raise ValueError("Rollover summary requires its complete predecessor seal")
            runs = _array(summary["sealedRunIds"], 24)
            if any(
                not isinstance(identity, str)
                or re.fullmatch(r"sha256:[0-9a-f]{64}", identity) is None
                for identity in runs
            ) or len(set(runs)) != len(runs):
                raise ValueError("Rollover must name unique retained run identities")
            checksum(summary["manifestSha256"])
            if (
                type(summary["predecessorKnowledgeVersion"]) is not int
                or not 1 <= summary["predecessorKnowledgeVersion"] <= 2**31 - 1
            ):
                raise ValueError("Rollover must name an exact prior immutable knowledge revision")
        if package["predecessorId"] is not None and package["predecessorId"] not in packages:
            raise ValueError("Retained package predecessor must be an earlier retained descriptor")
        for pin in _array(package["sourcePins"], 64):
            validate_input_pin(pin)
        packages[identity] = package
    if result["activePackageId"] not in packages:
        raise ValueError("Active retained evidence package is missing")
    return result


def prepare_retained_packages(candidate: Any, previous: Any) -> dict[str, Any]:
    new = deepcopy(validate_retained_packages(candidate))
    old = validate_retained_packages(previous) if previous is not None else {"packages": []}
    if not _same(new["packages"][: len(old["packages"])], old["packages"]):
        raise ValueError("Retained package bindings and predecessor history are append-only")
    return new


async def authorize_archive_bindings(
    transaction: TenantTransaction,
    context: TenantContext,
    bindings: list[dict[str, Any]],
    authority: ArchiveAuthority | None,
) -> None:
    if not bindings:
        return
    if authority is None:
        raise CameraEvidenceAccessDenied("Archive evidence requires existing Archive authority")
    sessions = {(UUID(binding["projectId"]), UUID(binding["sessionId"])) for binding in bindings}
    for project, session in sorted(sessions, key=str):
        await authority(transaction, context, project, session)
    requested = [
        {"session_id": binding["sessionId"], "ordinal": binding["ordinal"]} for binding in bindings
    ]
    rows = await transaction.fetch_all(
        """SELECT f.session_id,f.ordinal,f.sha256,f.size_bytes,o.receipt
        FROM app.archive_upload_files f
        JOIN jsonb_to_recordset(%s::jsonb) requested(session_id uuid,ordinal integer)
          ON requested.session_id=f.session_id AND requested.ordinal=f.ordinal
        JOIN app.archive_upload_files c ON c.organization_id=f.organization_id
          AND c.session_id=f.session_id AND c.destination_id=f.destination_id
          AND c.size_bytes=f.size_bytes AND c.sha256=f.sha256
        JOIN app.archive_upload_objects o ON o.organization_id=c.organization_id
          AND o.session_id=c.session_id AND o.ordinal=c.ordinal
        JOIN app.archive_upload_destinations d ON d.organization_id=f.organization_id
          AND d.id=f.destination_id
        WHERE f.organization_id=%s AND o.state='complete'
          AND o.receipt IS NOT NULL AND d.enabled""",
        (Jsonb(requested), context.organization_id),
    )
    records = {(str(row[0]), row[1]): row for row in rows}
    for binding in bindings:
        row = records.get((binding["sessionId"], binding["ordinal"]))
        if row is None:
            raise CameraEvidenceAccessDenied("Archive evidence is unavailable")
        receipt = row[4]
        if (
            not isinstance(receipt, dict)
            or row[2] != binding["sha256"]
            or row[3] != binding["sizeBytes"]
            or receipt.get("version_id") != binding["versionId"]
            or not receipt.get("key")
        ):
            raise CameraEvidenceAccessDenied(
                "Archive evidence does not match the completed exact receipt"
            )


async def authorize_remote_sources(
    transaction: TenantTransaction,
    context: TenantContext,
    bindings: set[tuple[UUID, int]],
) -> None:
    if not bindings:
        return
    requested = [
        {"dataset_id": str(dataset), "source_version": version}
        for dataset, version in sorted(bindings, key=str)
    ]
    rows = await transaction.fetch_all(
        """SELECT revision.dataset_id,revision.version_number,membership.role::text,
          dataset.owner_user_id=%s,permission.role::text,
          (SELECT app.effective_project_role(link.project_id)::text
           FROM app.project_datasets link WHERE link.organization_id=dataset.organization_id
             AND link.dataset_id=dataset.id
             AND app.effective_project_role(link.project_id) IS NOT NULL
           ORDER BY CASE app.effective_project_role(link.project_id)
             WHEN 'owner' THEN 1 WHEN 'editor' THEN 2
             WHEN 'reviewer' THEN 3 WHEN 'viewer' THEN 4 END LIMIT 1)
        FROM app.external_source_revisions revision
        JOIN jsonb_to_recordset(%s::jsonb) requested(dataset_id uuid,source_version bigint)
          ON requested.dataset_id=revision.dataset_id
          AND requested.source_version=revision.version_number
        JOIN app.datasets dataset ON dataset.organization_id=revision.organization_id
          AND dataset.id=revision.dataset_id
        JOIN app.organization_memberships membership
          ON membership.organization_id=dataset.organization_id
          AND membership.user_id=%s
        LEFT JOIN app.dataset_permissions permission
          ON permission.organization_id=dataset.organization_id
          AND permission.dataset_id=dataset.id AND permission.user_id=%s
        WHERE revision.organization_id=%s AND dataset.status::text='active'
        FOR SHARE OF dataset""",
        (
            context.user_id,
            Jsonb(requested),
            context.user_id,
            context.user_id,
            context.organization_id,
        ),
    )
    if {(row[0], row[1]) for row in rows} != bindings:
        raise CameraEvidenceAccessDenied("Referenced source revision is unavailable")
    try:
        for row in rows:
            authorize(
                Action.DATASET_READ,
                Roles(organization=row[2], dataset_owner=row[3], dataset=row[4], project=row[5]),
            )
    except AuthorizationDenied as error:
        raise CameraEvidenceAccessDenied("Referenced source revision is unavailable") from error
