"""Actor/library leases and atomic intake receipts over the existing run store."""

from collections.abc import Awaitable, Callable
from typing import Any
from uuid import UUID, uuid4

from psycopg.types.json import Jsonb

from opengeo_api.assistant_provider import AssistantError
from opengeo_api.assistant_repository import AssistantRepository, RunTransaction, request_hash
from opengeo_api.authorization import Action
from opengeo_api.external_sources import PostgresExternalSourceRepository
from opengeo_api.source_intake_contracts import SourceIntakeRequest, initial_result
from opengeo_api.tenant_database import TenantContext, TenantTransaction

WINDOW_SECONDS = 60
Step = Callable[[RunTransaction, dict[str, Any]], Awaitable[None]]


def require_intake(record: dict[str, Any]) -> SourceIntakeRequest:
    if record["request"].get("workflow_kind") != "source_intake":
        raise AssistantError("source_intake_not_found", 404)
    return SourceIntakeRequest.model_validate(record["request"])


class SourceIntakeRepository(AssistantRepository):
    async def authorize(self, context: TenantContext, library: UUID) -> None:
        async def operation(tx: TenantTransaction) -> None:
            await self._authorize(tx, context, library)

        await self.executor.run(context, operation)

    @staticmethod
    async def _authorize(tx: TenantTransaction, context: TenantContext, library: UUID) -> None:
        sources = PostgresExternalSourceRepository(RunTransaction(context, tx))
        roles = await sources._project_roles(tx, context, library)
        sources._require(Action.PROJECT_DATASETS_MANAGE, roles)
        if roles.organization not in {"admin", "member"}:
            raise AssistantError("source_intake_access_denied", 403)

    async def create_intake(
        self, context: TenantContext, request: SourceIntakeRequest
    ) -> tuple[dict[str, Any], bool]:
        async def operation(tx: TenantTransaction) -> tuple[dict[str, Any], bool]:
            await self._authorize(tx, context, request.access_container_id)
            await tx.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended(%s,0))",
                (f"source-intake-budget:{context.organization_id}",),
            )
            old = await tx.fetch_one(
                "SELECT to_jsonb(r) FROM app.ai_runs r WHERE id=%s", (request.request_id,)
            )
            if old:
                record = self._record(old)
                stored_request = require_intake(record)
                if request_hash(stored_request) != request_hash(request):
                    raise AssistantError("source_intake_request_conflict", 409)
                return record, False
            budget = await tx.fetch_one(
                "SELECT app.reserve_source_intake_run(%s,%s)",
                (context.organization_id, request.access_container_id),
            )
            if not budget or not budget[0]:
                raise AssistantError("source_intake_daily_limit", 429)
            row = await tx.fetch_one(
                """INSERT INTO app.ai_runs
                   (id,organization_id,user_id,project_id,request_hash,request,context,evidence,
                    connection_revision,result)
                   VALUES (%s,%s,%s,%s,%s,%s,%s,'{}'::jsonb,0,%s) RETURNING to_jsonb(ai_runs)""",
                (
                    request.request_id,
                    context.organization_id,
                    context.user_id,
                    request.access_container_id,
                    request_hash(request),
                    Jsonb(request.model_dump(mode="json")),
                    Jsonb(
                        {
                            "usage": {
                                "operations": 0,
                                "worker_seconds": 0,
                                "provider_requests": 0,
                                "provider_bytes": 0,
                                "worker_attempts": 0,
                            }
                        }
                    ),
                    Jsonb(initial_result(request)),
                ),
            )
            return self._record(row), True

        return await self.executor.run(context, operation)

    async def claim_intake(self, context: TenantContext, run_id: UUID) -> dict[str, Any] | None:
        async def operation(tx: TenantTransaction) -> dict[str, Any] | None:
            record = await self._locked(tx, run_id)
            request = require_intake(record)
            await self._authorize(tx, context, request.access_container_id)
            if record["state"] != "queued":
                return None
            usage = record["context"]["usage"]
            if usage["worker_seconds"] + WINDOW_SECONDS > request.limits.worker_seconds:
                raise AssistantError("source_intake_budget_exhausted", 429)
            usage["worker_seconds"] += WINDOW_SECONDS
            usage["worker_attempts"] += 1
            record["context"]["lease"] = str(uuid4())
            row = await tx.fetch_one(
                """UPDATE app.ai_runs SET state='running',started_at=clock_timestamp(),
                   deadline=clock_timestamp()+interval '60 seconds',context=%s,
                   finished_at=NULL,error_code=NULL WHERE id=%s RETURNING to_jsonb(ai_runs)""",
                (Jsonb(record["context"]), run_id),
            )
            return self._record(row)

        return await self.executor.run(context, operation)

    async def reserve_operation(self, context: TenantContext, run_id: UUID, lease: str) -> None:
        async def operation(tx: TenantTransaction) -> None:
            record = await self._locked(tx, run_id, lease)
            request = require_intake(record)
            await self._authorize(tx, context, request.access_container_id)
            usage = record["context"]["usage"]
            if usage["operations"] >= request.limits.operations:
                raise AssistantError("source_intake_budget_exhausted", 429)
            usage["operations"] += 1  # Reserved before attempts, including failed attempts.
            await tx.execute(
                "UPDATE app.ai_runs SET context=%s WHERE id=%s", (Jsonb(record["context"]), run_id)
            )

        await self.executor.run(context, operation)

    async def mutate(
        self, context: TenantContext, run_id: UUID, lease: str, callback: Step
    ) -> dict[str, Any]:
        async def operation(tx: TenantTransaction) -> dict[str, Any]:
            record = await self._locked(tx, run_id, lease)
            request = require_intake(record)
            await self._authorize(tx, context, request.access_container_id)
            await callback(RunTransaction(context, tx), record)
            record["result"]["complete"] = all(
                item["state"] in {"registered", "inspected", "captured"}
                for item in record["result"]["items"]
            )
            # Source registrations/child jobs and their ledger outcomes commit together.
            row = await tx.fetch_one(
                """UPDATE app.ai_runs SET context=%s,result=%s WHERE id=%s
                   AND deadline>clock_timestamp() RETURNING to_jsonb(ai_runs)""",
                (Jsonb(record["context"]), Jsonb(record["result"]), run_id),
            )
            if not row:
                raise AssistantError("source_intake_lease_expired", 409)
            return self._record(row)

        return await self.executor.run(context, operation)

    async def finish_intake(
        self, context: TenantContext, run_id: UUID, lease: str, error: str | None = None
    ) -> dict[str, Any]:
        async def operation(tx: TenantTransaction) -> dict[str, Any]:
            record = await self._locked(tx, run_id, lease)
            record["result"]["complete"] = all(
                item["state"] in {"registered", "inspected", "captured"}
                for item in record["result"]["items"]
            )
            row = await tx.fetch_one(
                """UPDATE app.ai_runs SET state=%s,error_code=%s,result=%s,
                   finished_at=clock_timestamp() WHERE id=%s RETURNING to_jsonb(ai_runs)""",
                ("failed" if error else "succeeded", error, Jsonb(record["result"]), run_id),
            )
            return self._record(row)

        return await self.executor.run(context, operation)

    async def requeue(self, context: TenantContext, run_id: UUID) -> dict[str, Any]:
        async def operation(tx: TenantTransaction) -> dict[str, Any]:
            record = await self._locked(tx, run_id)
            request = require_intake(record)
            await self._authorize(tx, context, request.access_container_id)
            if (
                record["state"] == "cancelled"
                or record["result"]["complete"]
                or not any(
                    item["state"] in {"pending", "awaiting_inspection", "awaiting_capture"}
                    for item in record["result"]["items"]
                )
            ):
                raise AssistantError("source_intake_not_resumable", 409)
            active = await tx.fetch_one(
                """SELECT state='running' AND deadline>clock_timestamp()
                   FROM app.ai_runs WHERE id=%s""",
                (run_id,),
            )
            if active and active[0]:
                raise AssistantError("source_intake_already_running", 409)
            usage = record["context"]["usage"]
            if (
                usage["worker_seconds"] + WINDOW_SECONDS > request.limits.worker_seconds
                or usage["operations"] >= request.limits.operations
            ):
                raise AssistantError("source_intake_budget_exhausted", 429)
            row = await tx.fetch_one(
                """UPDATE app.ai_runs SET state='queued',deadline=NULL,error_code=NULL,
                   finished_at=NULL WHERE id=%s RETURNING to_jsonb(ai_runs)""",
                (run_id,),
            )
            return self._record(row)

        return await self.executor.run(context, operation)

    async def cancel_intake(self, context: TenantContext, run_id: UUID) -> dict[str, Any]:
        async def operation(tx: TenantTransaction) -> dict[str, Any]:
            record = await self._locked(tx, run_id)
            request = require_intake(record)
            await self._authorize(tx, context, request.access_container_id)
            if record["result"]["complete"]:
                return record
            row = await tx.fetch_one(
                """UPDATE app.ai_runs SET state='cancelled',finished_at=clock_timestamp()
                   WHERE id=%s RETURNING to_jsonb(ai_runs)""",
                (run_id,),
            )
            return self._record(row)

        return await self.executor.run(context, operation)

    async def _locked(
        self, tx: TenantTransaction, run_id: UUID, lease: str | None = None
    ) -> dict[str, Any]:
        row = await tx.fetch_one(
            "SELECT to_jsonb(r) FROM app.ai_runs r WHERE id=%s FOR UPDATE", (run_id,)
        )
        record = self._record(row)
        require_intake(record)
        if lease is not None:
            valid = await tx.fetch_one(
                """SELECT state='running' AND deadline>clock_timestamp() AND context->>'lease'=%s
                   FROM app.ai_runs WHERE id=%s""",
                (lease, run_id),
            )
            if not valid or not valid[0]:
                raise AssistantError("source_intake_lease_expired", 409)
        return record

    async def recent(self, context: TenantContext, library: UUID) -> list[dict[str, Any]]:
        async def operation(tx: TenantTransaction) -> list[dict[str, Any]]:
            await self._authorize(tx, context, library)
            rows = await tx.fetch_all(
                """SELECT id::text,state,created_at,COALESCE((result->>'complete')::boolean,false),
                   jsonb_array_length(request->'seeds') FROM app.ai_runs
                   WHERE organization_id=%s AND user_id=%s AND project_id=%s
                     AND request->>'workflow_kind'='source_intake'
                   ORDER BY created_at DESC,id LIMIT 20""",
                (context.organization_id, context.user_id, library),
            )
            return [
                {
                    "run_id": row[0],
                    "state": row[1],
                    "created_at": row[2],
                    "complete": row[3],
                    "item_count": row[4],
                    "access_container_id": str(library),
                }
                for row in rows
            ]

        return await self.executor.run(context, operation)
