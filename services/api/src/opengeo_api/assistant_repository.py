"""Actor-owned durable runs and account configuration, under normal tenant RLS."""

import hashlib
import json
from collections.abc import Awaitable, Callable, Sequence
from typing import Any
from uuid import UUID

from psycopg.types.json import Jsonb
from pydantic import BaseModel

from opengeo_api.assistant_contracts import AssistanceRequest, ConnectionSettings
from opengeo_api.assistant_provider import AssistantError
from opengeo_api.tenant_database import TenantContext, TenantTransaction, TenantTransactionExecutor


class RunTransaction:
    """Let canonical repositories share the run's apply transaction and identity."""

    def __init__(self, context: TenantContext, transaction: TenantTransaction) -> None:
        self.context, self.transaction = context, transaction

    async def run(
        self, context: TenantContext, operation: Callable[[TenantTransaction], Awaitable[Any]]
    ) -> Any:
        if context != self.context:
            raise AssistantError("ai_transaction_scope_invalid", 403)
        return await operation(self.transaction)

    async def fetch_one(
        self, context: TenantContext, statement: str, parameters: Sequence[Any] = ()
    ) -> tuple[Any, ...] | None:
        if context != self.context:
            raise AssistantError("ai_transaction_scope_invalid", 403)
        return await self.transaction.fetch_one(statement, parameters)


def request_hash(request: BaseModel) -> str:
    return hashlib.sha256(request.model_dump_json().encode()).hexdigest()


class AssistantRepository:
    def __init__(self, executor: TenantTransactionExecutor) -> None:
        self.executor = executor

    async def role(self, context: TenantContext, *, admin: bool = False) -> str:
        row = await self.executor.fetch_one(
            context,
            """
            SELECT role::text FROM app.organization_memberships
            WHERE organization_id=%s AND user_id=%s
        """,
            (context.organization_id, context.user_id),
        )
        if row is None or (admin and row[0] != "admin"):
            raise AssistantError("ai_account_access_denied", 403)
        return str(row[0])

    async def connection(self, context: TenantContext) -> dict[str, Any] | None:
        await self.role(context)
        row = await self.executor.fetch_one(
            context,
            """
            SELECT revision,settings,secret_reference,secret_version_id::text
            FROM app.ai_connections WHERE organization_id=%s
        """,
            (context.organization_id,),
        )
        return (
            dict(
                zip(
                    ("revision", "settings", "secret_reference", "secret_version_id"),
                    row,
                    strict=True,
                )
            )
            if row
            else None
        )

    async def save_connection(
        self,
        context: TenantContext,
        expected: int,
        settings: ConnectionSettings,
        reference: str,
        secret_version: UUID,
    ) -> dict[str, Any]:
        await self.role(context, admin=True)

        async def operation(tx: TenantTransaction) -> dict[str, Any]:
            await tx.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended(%s,0))",
                (f"ai-connection:{context.organization_id}",),
            )
            row = await tx.fetch_one(
                """
                SELECT revision FROM app.ai_connections WHERE organization_id=%s FOR UPDATE
            """,
                (context.organization_id,),
            )
            if (row[0] if row else 0) != expected:
                raise AssistantError("ai_connection_revision_conflict", 409)
            await tx.execute(
                """
                INSERT INTO app.ai_connections
                  (organization_id,revision,settings,secret_reference,secret_version_id,updated_by)
                VALUES (%s,%s,%s,%s,%s,%s)
                ON CONFLICT (organization_id) DO UPDATE SET revision=EXCLUDED.revision,
                  settings=EXCLUDED.settings,secret_reference=EXCLUDED.secret_reference,
                  secret_version_id=EXCLUDED.secret_version_id,updated_by=EXCLUDED.updated_by,
                  updated_at=clock_timestamp()
            """,
                (
                    context.organization_id,
                    expected + 1,
                    Jsonb(settings.model_dump(mode="json")),
                    reference,
                    secret_version,
                    context.user_id,
                ),
            )
            return {
                "revision": expected + 1,
                "configured": True,
                "settings": settings.model_dump(mode="json"),
            }

        return await self.executor.run(context, operation)

    async def create(
        self,
        context: TenantContext,
        request: AssistanceRequest,
        *,
        scope: dict[str, Any],
        evidence: dict[str, str],
        revision: int,
        daily_limit: int,
    ) -> tuple[dict[str, Any], bool]:
        async def operation(tx: TenantTransaction) -> tuple[dict[str, Any], bool]:
            # Account-wide lock makes both idempotency and the daily budget atomic.
            await tx.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended(%s,0))",
                (f"ai-budget:{context.organization_id}",),
            )
            old = await tx.fetch_one(
                """
                SELECT to_jsonb(r) FROM app.ai_runs r WHERE id=%s
            """,
                (request.request_id,),
            )
            if old:
                value = self._record(old)
                if value["request_hash"] != request_hash(request):
                    raise AssistantError("ai_request_id_conflict", 409)
                return value, False
            # RLS intentionally hides other actors' records. Count reservations via
            # the account connection's lock and a separate governed budget counter.
            budget = await tx.fetch_one(
                "SELECT app.reserve_ai_run(%s,%s::integer)", (context.organization_id, daily_limit)
            )
            if budget is None or not budget[0]:
                raise AssistantError("ai_daily_run_limit", 429)
            row = await tx.fetch_one(
                """
                INSERT INTO app.ai_runs
                  (id,organization_id,user_id,project_id,request_hash,request,context,evidence,
                   connection_revision)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING to_jsonb(ai_runs)
            """,
                (
                    request.request_id,
                    context.organization_id,
                    context.user_id,
                    request.access_container_id,
                    request_hash(request),
                    Jsonb(request.model_dump(mode="json")),
                    Jsonb(scope),
                    Jsonb(evidence),
                    revision,
                ),
            )
            return self._record(row), True

        return await self.executor.run(context, operation)

    async def get(self, context: TenantContext, run_id: UUID) -> dict[str, Any]:
        row = await self.executor.fetch_one(
            context,
            """
            SELECT to_jsonb(r) FROM app.ai_runs r WHERE id=%s
        """,
            (run_id,),
        )
        return self._record(row)

    async def claim(
        self, context: TenantContext, run_id: UUID, seconds: int
    ) -> dict[str, Any] | None:
        row = await self.executor.fetch_one(
            context,
            """
            UPDATE app.ai_runs SET state='running',started_at=clock_timestamp(),
              deadline=clock_timestamp()+(%s * interval '1 second')
            WHERE id=%s AND state='queued'
              AND created_at>clock_timestamp()-interval '5 minutes'
              RETURNING to_jsonb(ai_runs)
        """,
            (seconds, run_id),
        )
        return self._record(row) if row else None

    async def checkpoint(self, context: TenantContext, run_id: UUID, event: dict[str, Any]) -> None:
        row = await self.executor.fetch_one(
            context,
            """
            UPDATE app.ai_runs SET progress=progress || %s::jsonb
            WHERE id=%s AND (state='running' AND deadline>clock_timestamp()
              OR (%s AND started_at IS NOT NULL))
              AND jsonb_array_length(progress)<12 RETURNING id
        """,
            (
                Jsonb([event]),
                run_id,
                event.get("state") in ("provider_completed", "provider_failed"),
            ),
        )
        if not row:
            raise AssistantError("ai_run_no_longer_active", 409)

    async def finish(
        self,
        context: TenantContext,
        run_id: UUID,
        *,
        result: dict[str, Any] | None = None,
        error: str | None = None,
        cancel: bool = False,
    ) -> dict[str, Any]:
        state = "cancelled" if cancel else "failed" if error else "succeeded"
        row = await self.executor.fetch_one(
            context,
            """
            UPDATE app.ai_runs SET state=%s,result=%s,error_code=%s,finished_at=clock_timestamp()
            WHERE id=%s AND state IN ('queued','running') RETURNING to_jsonb(ai_runs)
        """,
            (state, Jsonb(result) if result is not None else None, error, run_id),
        )
        return self._record(row) if row else await self.get(context, run_id)

    async def apply(
        self,
        context: TenantContext,
        run_id: UUID,
        operation: Callable[[RunTransaction, dict[str, Any]], Awaitable[dict[str, Any]]],
    ) -> dict[str, Any]:
        async def locked(tx: TenantTransaction) -> dict[str, Any]:
            row = await tx.fetch_one(
                "SELECT to_jsonb(r) FROM app.ai_runs r WHERE id=%s FOR UPDATE", (run_id,)
            )
            record = self._record(row)
            if record["applied"] is not None:
                receipt = record["applied"]
                if not isinstance(receipt, dict):
                    raise AssistantError("ai_record_invalid", 503)
                return receipt
            if record["state"] != "succeeded":
                raise AssistantError("ai_draft_not_ready", 409)
            receipt = await operation(RunTransaction(context, tx), record)
            await tx.execute(
                "UPDATE app.ai_runs SET applied=%s WHERE id=%s", (Jsonb(receipt), run_id)
            )
            return receipt

        return await self.executor.run(context, locked)

    @staticmethod
    def _record(row: tuple[Any, ...] | None) -> dict[str, Any]:
        if row is None:
            raise AssistantError("ai_run_not_found", 404)
        value = json.loads(row[0]) if isinstance(row[0], str) else row[0]
        if not isinstance(value, dict):
            raise AssistantError("ai_record_invalid", 503)
        return value
