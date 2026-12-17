"""A bounded coordinator; all acquisition remains in existing child workers."""

import asyncio
import json
from datetime import UTC, datetime
from typing import Any
from uuid import UUID, uuid5

from pydantic import ValidationError

from opengeo_api.assistant_provider import AssistantError
from opengeo_api.assistant_repository import RunTransaction
from opengeo_api.assistant_runtime import AssistantDispatcher
from opengeo_api.auth_models import AuthSession
from opengeo_api.auth_routes import require_organization
from opengeo_api.config import Settings
from opengeo_api.data_preservation import (
    DataPreservationAccessDenied,
    DataPreservationConflict,
    DataPreservationNotFound,
    DataPreservationStoreUnavailable,
    PostgresDataPreservationRepository,
    ProtectedCopyRequest,
)
from opengeo_api.external_source_routes import CreateExternalSourceRequest
from opengeo_api.external_sources import (
    ExternalSourceAccessDenied,
    ExternalSourceConflict,
    ExternalSourceDraft,
    ExternalSourceNotFound,
    ExternalSourceStoreUnavailable,
    PostgresExternalSourceRepository,
)
from opengeo_api.ingestion import IngestionRepository
from opengeo_api.ingestion_routes import execute_ingestion
from opengeo_api.processing_dispatch import (
    ExternalSourceDiscoveryDispatcher,
    ExternalSourceSnapshotDispatcher,
    ProcessingDispatchUnavailable,
)
from opengeo_api.source_discoveries import (
    PostgresSourceDiscoveryRepository,
    SourceDiscoveryAccessDenied,
    SourceDiscoveryConflict,
    SourceDiscoveryNotFound,
    SourceDiscoveryRequest,
    SourceDiscoveryStoreUnavailable,
)
from opengeo_api.source_intake_contracts import IntakeSeed, SourceIntakeRequest
from opengeo_api.source_intake_repository import SourceIntakeRepository, require_intake
from opengeo_api.tenant_database import TenantContext

TERMINAL = {"registered", "inspected", "captured", "unresolved"}
DOMAIN_FAILURES = (
    ExternalSourceConflict,
    ExternalSourceAccessDenied,
    ExternalSourceNotFound,
    ExternalSourceStoreUnavailable,
    SourceDiscoveryAccessDenied,
    SourceDiscoveryConflict,
    SourceDiscoveryNotFound,
    SourceDiscoveryStoreUnavailable,
    DataPreservationAccessDenied,
    DataPreservationConflict,
    DataPreservationNotFound,
    DataPreservationStoreUnavailable,
)


def tenant(session: AuthSession) -> TenantContext:
    return TenantContext(session.principal.user_id, require_organization(session).organization_id)


def public_intake(record: dict[str, Any]) -> dict[str, Any]:
    request = require_intake(record)
    deadline = record.get("deadline")
    if isinstance(deadline, str):
        deadline = datetime.fromisoformat(deadline)
    expired = bool(record["state"] == "running" and deadline and deadline <= datetime.now(UTC))
    usage = record["context"]["usage"]
    resumable = bool(
        (record["state"] in {"queued", "succeeded", "failed"} or expired)
        and not record["result"]["complete"]
        and any(
            item["state"] in {"pending", "awaiting_inspection", "awaiting_capture"}
            for item in record["result"]["items"]
        )
        and usage["worker_seconds"] + 60 <= request.limits.worker_seconds
        and usage["operations"] < request.limits.operations
    )
    return {
        "lease_expired": expired,
        "resumable": resumable,
        "schema_version": "opengeo.source-intake-run.1",
        "run_id": str(record["id"]),
        "organization_id": str(record["organization_id"]),
        "access_container_id": str(request.access_container_id),
        "state": record["state"],
        "action": request.action,
        "created_at": record["created_at"],
        "finished_at": record.get("finished_at"),
        "error_code": record.get("error_code"),
        "limits": request.limits.model_dump(),
        "usage": record["context"]["usage"],
        "result": record["result"],
        "limitations": [
            "Worker time and child request/byte envelopes are reserved conservatively; "
            "actual costs are unknown.",
            "GET reads retained progress. Resume advances unfinished work within the same limits.",
            "Cancelling stops new work; child jobs keep their own cancellation controls.",
            "Source revisions do not pin bytes; captures have separate retained identities.",
        ],
    }


def reserve_provider(record: dict[str, Any], requests: int, size: int) -> None:
    request = require_intake(record)
    usage = record["context"]["usage"]
    if (
        usage["provider_requests"] + requests > request.limits.provider_requests
        or usage["provider_bytes"] + size > request.limits.provider_bytes
    ):
        raise AssistantError("source_intake_provider_budget_exhausted", 429)
    usage["provider_requests"] += requests
    usage["provider_bytes"] += size


class SourceIntakeService:
    def __init__(
        self,
        repository: SourceIntakeRepository,
        *,
        settings: Settings,
        ingestion: IngestionRepository,
        dispatcher: AssistantDispatcher,
        discovery_dispatcher: ExternalSourceDiscoveryDispatcher,
        capture_dispatcher: ExternalSourceSnapshotDispatcher,
    ) -> None:
        self.repository, self.settings, self.ingestion = repository, settings, ingestion
        self.dispatcher = dispatcher
        self.discovery_dispatcher, self.capture_dispatcher = (
            discovery_dispatcher,
            capture_dispatcher,
        )

    async def _authorized(self, session: AuthSession, run_id: UUID) -> dict[str, Any]:
        context = tenant(session)
        record = await self.repository.get(context, run_id)
        request = require_intake(record)
        await self.repository.authorize(context, request.access_container_id)
        ids = {str(seed.dataset_id) for seed in request.seeds if seed.dataset_id}
        for item in record["result"]["items"]:
            ids.update(item[key] for key in ("dataset_id", "capture_dataset_id") if item.get(key))
        # Batched current data authority, in addition to actor-owned run RLS.
        if ids:
            await execute_ingestion(
                self.ingestion.get_catalog_datasets(context, [UUID(value) for value in sorted(ids)])
            )
        return record

    async def start(self, session: AuthSession, request: SourceIntakeRequest) -> dict[str, Any]:
        context = tenant(session)
        await self.repository.authorize(context, request.access_container_id)
        selected = [seed.dataset_id for seed in request.seeds if seed.dataset_id]
        if selected:
            await execute_ingestion(self.ingestion.get_catalog_datasets(context, selected))
        # Idempotent readback works even if worker delivery is currently unavailable.
        record, created = await self.repository.create_intake(context, request)
        if created:
            return await self._dispatch(session, record)
        return public_intake(await self._authorized(session, request.request_id))

    async def _dispatch(self, session: AuthSession, record: dict[str, Any]) -> dict[str, Any]:
        try:
            await self.dispatcher.dispatch(
                tenant(session), UUID(str(record["id"])), subject=session.principal.subject
            )
        except Exception:
            # Event may have been accepted. Keep the durable request and require explicit
            # resume; never replay registration/capture after an uncertain HTTP response.
            value = public_intake(await self._authorized(session, UUID(str(record["id"]))))
            return {**value, "dispatch_uncertain": True}
        return public_intake(record)

    async def status(
        self, session: AuthSession, run_id: UUID, library: UUID | None = None
    ) -> dict[str, Any]:
        record = await self._authorized(session, run_id)
        if library is not None and require_intake(record).access_container_id != library:
            raise AssistantError("source_intake_not_found", 404)
        return public_intake(record)

    async def resume(
        self, session: AuthSession, run_id: UUID, library: UUID | None = None
    ) -> dict[str, Any]:
        await self.status(session, run_id, library)
        record = await self.repository.requeue(tenant(session), run_id)
        return await self._dispatch(session, record)

    async def cancel(
        self, session: AuthSession, run_id: UUID, library: UUID | None = None
    ) -> dict[str, Any]:
        await self.status(session, run_id, library)
        return public_intake(await self.repository.cancel_intake(tenant(session), run_id))

    async def execute(self, session: AuthSession, run_id: UUID) -> None:
        context = tenant(session)
        await self._authorized(session, run_id)
        record = await self.repository.claim_intake(context, run_id)
        if record is None:
            return
        lease = record["context"]["lease"]
        request = require_intake(record)
        error: str | None = None
        try:
            async with asyncio.timeout(50):
                for index, seed in enumerate(request.seeds):
                    for phase in ("reference", "capture"):
                        current = (await self._authorized(session, run_id))["result"]["items"][
                            index
                        ]
                        if current["state"] in TERMINAL:
                            break
                        if phase == "capture" and not current.get("dataset_id"):
                            continue
                        await self.repository.reserve_operation(context, run_id, lease)

                        async def step(
                            tx: RunTransaction,
                            row: dict[str, Any],
                            *,
                            index: int = index,
                            phase: str = phase,
                            seed: IntakeSeed = seed,
                        ) -> None:
                            item = row["result"]["items"][index]
                            if phase == "reference":
                                await self._reference(tx, context, request, seed, item, row)
                            elif request.action == "register_with_capture":
                                await self._capture(tx, context, request, seed, item, row)

                        try:
                            record = await self.repository.mutate(context, run_id, lease, step)
                        except AssistantError as failure:
                            if failure.code != "source_intake_provider_budget_exhausted":
                                raise

                            async def provider_limited(
                                tx: RunTransaction,
                                row: dict[str, Any],
                                *,
                                index: int = index,
                            ) -> None:
                                del tx
                                row["result"]["items"][index].update(
                                    state="unresolved",
                                    error_code="source_intake_provider_budget_exhausted",
                                )

                            record = await self.repository.mutate(
                                context, run_id, lease, provider_limited
                            )
                        except (*DOMAIN_FAILURES, ValidationError) as failure:
                            # Fixed codes only. Provider text and hidden duplicate identities
                            # cannot leak through errors. Earlier committed phases survive.
                            code = failure_code(failure)

                            async def failed(
                                tx: RunTransaction,
                                row: dict[str, Any],
                                *,
                                index: int = index,
                                code: str = code,
                            ) -> None:
                                del tx
                                item = row["result"]["items"][index]
                                item.update(state="unresolved", error_code=code)

                            record = await self.repository.mutate(context, run_id, lease, failed)
                        await self._deliver_children(context, run_id, lease, index, record)
        except TimeoutError:
            error = "source_intake_worker_window_ended"
        except AssistantError as failure:
            if failure.code == "source_intake_lease_expired":
                return  # Cancelled or superseded workers cannot overwrite new receipts.
            error = failure.code
        await self.repository.finish_intake(context, run_id, lease, error)

    async def _reference(
        self,
        tx: RunTransaction,
        context: TenantContext,
        request: SourceIntakeRequest,
        seed: IntakeSeed,
        item: dict[str, Any],
        record: dict[str, Any],
    ) -> None:
        sources = PostgresExternalSourceRepository(tx)
        draft = seed.registration
        if item.get("dataset_id"):
            return
        if seed.dataset_id:
            source = await sources.get_source(context, request.access_container_id, seed.dataset_id)
        else:
            discovery_id = None
            if seed.inspection:
                discovery = PostgresSourceDiscoveryRepository(tx)
                if not item.get("inspection_job_id"):
                    # Both workers are limited to three attempts, one <=2MiB document
                    # per attempt. Reserve that full provider envelope once per child.
                    reserve_provider(record, 3, 3 * 2097152)
                    spec = seed.inspection
                    submission = await discovery.create(
                        context,
                        request.access_container_id,
                        SourceDiscoveryRequest(
                            spec.source_type,
                            spec.kind,
                            spec.service_url,
                            spec.collection_ref,
                            uuid5(
                                request.request_id,
                                json.dumps(["inspect", seed.register_id, seed.input_id]),
                            ),
                        ),
                        str(request.request_id),
                    )
                    item.update(
                        inspection_job_id=str(submission.job.job_id),
                        inspection_dispatch="pending",
                        inspection_dispatch_attempts=0,
                    )
                    job = submission.job
                else:
                    job = await discovery.get(
                        context, request.access_container_id, UUID(item["inspection_job_id"])
                    )
                item["inspection_state"] = job.state
                if job.state != "completed":
                    item["state"] = (
                        "awaiting_inspection"
                        if job.state in {"queued", "running"}
                        else "unresolved"
                    )
                    item["error_code"] = job.error_code
                    return
                result = job.result or {}
                item["inspection_limitations"] = result.get("limitations", [])
                if request.action == "inspect":
                    item.update(
                        state="inspected", source_definition=result.get("source_definition")
                    )
                    return
                if seed.inspection.kind != "collection" or not result.get("source_definition"):
                    item.update(state="unresolved", error_code="source_intake_selection_required")
                    return
                collection = (result.get("collections") or [{}])[0]
                selected_definition = dict(result["source_definition"])
                if selected_definition.get("requires_field_selection") or selected_definition.get(
                    "requires_sort_confirmation"
                ):
                    item.update(state="unresolved", error_code="source_intake_selection_required")
                    return
                # Discovery retains descriptive schema evidence; registration accepts
                # only the selected wire configuration. Never mutate the child result.
                for descriptive_key in (
                    "available_fields",
                    "requires_field_selection",
                    "requires_sort_confirmation",
                    "excluded_field_count",
                ):
                    selected_definition.pop(descriptive_key, None)
                draft = CreateExternalSourceRequest.model_validate(
                    {
                        "name": collection.get("title") or collection.get("name") or seed.input_id,
                        "source": selected_definition,
                        "discovery_job_id": str(job.job_id),
                    }
                )
                discovery_id = job.job_id
            if draft is None:
                item.update(
                    state="unresolved", error_code="source_intake_source_definition_required"
                )
                return
            if request.action == "inspect":
                item.update(
                    state="inspected",
                    verification_state="syntax_only",
                    source_definition=draft.source.model_dump(mode="json"),
                )
                return
            definition = draft.source
            source = await sources.create_source(
                context,
                request.access_container_id,
                ExternalSourceDraft(
                    draft.name,
                    draft.description,
                    draft.classification,
                    definition.type,
                    definition.url,
                    definition.configuration(),
                    tuple(draft.tags),
                    discovery_id or draft.discovery_job_id,
                    draft.identity.spec() if draft.identity else None,
                ),
                str(request.request_id),
            )
        item.update(
            dataset_id=str(source.dataset_id),
            source_revision=source.version_number,
            data_mode="live_unpinned",
            verification_state=source.verification_state,
            state="inspected"
            if request.action == "inspect"
            else "awaiting_capture"
            if request.action == "register_with_capture"
            else "registered",
        )

    async def _capture(
        self,
        tx: RunTransaction,
        context: TenantContext,
        request: SourceIntakeRequest,
        seed: IntakeSeed,
        item: dict[str, Any],
        record: dict[str, Any],
    ) -> None:
        capture = seed.capture
        if not capture:
            item.update(state="unresolved", error_code="source_intake_capture_authority_required")
            return
        repository = PostgresDataPreservationRepository(tx, self.settings.geodata_bucket)
        dataset_id = UUID(item["dataset_id"])
        job_id = item.get("capture_job_id") or capture.prior_job_id
        if job_id:
            job = await repository.get_protected_copy(
                context, request.access_container_id, dataset_id, UUID(str(job_id))
            )
            if job.source_revision_number != capture.source_revision:
                raise DataPreservationConflict("source_intake_capture_revision_mismatch")
        else:
            accepted = capture.request
            assert accepted is not None
            # Read the server's exact authorized estimate; client-supplied byte counts
            # never determine admission. Existing repository checks actor/hash/expiry.
            estimate = await repository._load_estimate(
                tx.transaction,
                context,
                request.access_container_id,
                dataset_id,
                capture.source_revision,
                accepted.estimate.estimate_id,
            )
            reserve_provider(
                record, 3 * estimate.maximum_requests, 3 * estimate.maximum_output_bytes
            )
            target = accepted.refresh_target
            submission = await repository.request_protected_copy(
                context,
                request.access_container_id,
                dataset_id,
                capture.source_revision,
                ProtectedCopyRequest(
                    accepted.estimate.estimate_id,
                    accepted.estimate.estimate_checksum_sha256,
                    accepted.idempotency_key,
                    accepted.destination.name,
                    accepted.destination.description,
                    accepted.destination.classification,
                    accepted.rights.basis,
                    accepted.rights.attribution,
                    target.dataset_id if target else None,
                    target.expected_base_version_id if target else None,
                ),
                str(request.request_id),
            )
            job = submission.job
            item.update(
                capture_dispatch="pending" if submission.dispatch_required else "sent",
                capture_dispatch_attempts=0,
            )
        item.update(
            capture_job_id=str(job.job_id),
            capture_state=job.state,
            capture_dataset_id=str(job.destination_dataset_id),
            capture_scope=job.capture_scope,
            capture_method=job.copy_method,
            capture_dataset_version_id=str(job.output_dataset_version_id)
            if job.output_dataset_version_id
            else None,
            capture_object_id=str(job.output_object_id) if job.output_object_id else None,
            state="captured"
            if job.state == "completed"
            else "awaiting_capture"
            if job.state in {"queued", "running"}
            else "unresolved",
            error_code=job.error_code,
        )

    async def _deliver_children(
        self, context: TenantContext, run_id: UUID, lease: str, index: int, record: dict[str, Any]
    ) -> None:
        for kind, dispatcher in (
            ("inspection", self.discovery_dispatcher.dispatch_external_source_discovery),
            ("capture", self.capture_dispatcher.dispatch_external_source_snapshot),
        ):
            item = record["result"]["items"][index]
            if item.get(f"{kind}_state") != "queued":
                continue
            if item.get(f"{kind}_dispatch") not in {"pending", "uncertain"}:
                continue
            if item.get(f"{kind}_dispatch_attempts", 0) >= 2:
                continue

            async def reserve(tx: RunTransaction, row: dict[str, Any], *, kind: str = kind) -> None:
                del tx
                saved = row["result"]["items"][index]
                saved[f"{kind}_dispatch_attempts"] += 1
                saved[f"{kind}_dispatch"] = "uncertain"

            ids = [UUID(item[key]) for key in ("dataset_id", "capture_dataset_id") if item.get(key)]
            if ids:
                await execute_ingestion(self.ingestion.get_catalog_datasets(context, ids))
            record = await self.repository.mutate(context, run_id, lease, reserve)
            try:
                await dispatcher(UUID(item[f"{kind}_job_id"]))
            except ProcessingDispatchUnavailable:
                continue

            async def sent(tx: RunTransaction, row: dict[str, Any], *, kind: str = kind) -> None:
                del tx
                row["result"]["items"][index][f"{kind}_dispatch"] = "sent"

            record = await self.repository.mutate(context, run_id, lease, sent)


def failure_code(failure: Exception) -> str:
    if isinstance(
        failure, (ExternalSourceConflict, SourceDiscoveryConflict, DataPreservationConflict)
    ):
        return failure.code
    if isinstance(failure, ValidationError):
        return "source_intake_invalid_source_definition"
    if isinstance(
        failure,
        (ExternalSourceAccessDenied, SourceDiscoveryAccessDenied, DataPreservationAccessDenied),
    ):
        return "source_intake_access_denied"
    if isinstance(
        failure, (ExternalSourceNotFound, SourceDiscoveryNotFound, DataPreservationNotFound)
    ):
        return "source_intake_resource_unavailable"
    return "source_intake_storage_unavailable"
