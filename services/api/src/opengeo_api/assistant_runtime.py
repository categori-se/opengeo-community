"""Bounded worker delivery. Duplicate events cannot reclaim a started run."""

import asyncio
import json
import re
from datetime import UTC, datetime
from typing import Any
from urllib.parse import quote
from uuid import UUID

from opengeo_api.assistant_provider import AssistantError
from opengeo_api.auth_models import AuthSession
from opengeo_api.cognito_provisioning import AwsCredentialProvider
from opengeo_api.config import Settings
from opengeo_api.tenant_database import TenantContext
from opengeo_api.user_dataset_verification_runtime import UrlAwsTransport, _signed_headers

EVENT_SCHEMA = "opengeo.assistant.run.1"
INTAKE_EVENT_SCHEMA = "opengeo.source-intake.run.1"


class AssistantDispatcher:
    def __init__(self, settings: Settings, *, source_intake: bool = False) -> None:
        self.settings = settings
        self.event_schema = INTAKE_EVENT_SCHEMA if source_intake else EVENT_SCHEMA
        self.function = settings.assistant_worker_function_name or ""
        self.available = bool(
            (source_intake or settings.assistant_enabled)
            and settings.aws_region
            and re.fullmatch(r"opengeo-[a-z0-9-]+-assistant", self.function)
        )

    async def dispatch(self, context: TenantContext, run_id: UUID, *, subject: str) -> None:
        if not self.available:
            raise AssistantError("ai_worker_not_configured", 503)
        event = {
            "schema": self.event_schema,
            "organization_id": str(context.organization_id),
            "user_id": str(context.user_id),
            "run_id": str(run_id),
            "subject": subject,
        }
        await asyncio.to_thread(self._send, event)

    def _send(self, event: dict[str, Any]) -> None:
        body = json.dumps(event, separators=(",", ":")).encode()
        if len(body) > 2048:
            raise AssistantError("ai_dispatch_invalid", 503)
        region = self.settings.aws_region
        assert region is not None
        host = f"lambda.{region}.amazonaws.com"
        path = f"/2015-03-31/functions/{quote(self.function, safe='-_.~')}/invocations"
        credentials = AwsCredentialProvider(timeout_seconds=5).load()
        headers = _signed_headers(
            method="POST",
            canonical_uri=path,
            canonical_query="",
            host=host,
            region=region,
            service="lambda",
            credentials=credentials,
            body=body,
            now=datetime.now(UTC),
            extra_headers={"content-type": "application/json", "x-amz-invocation-type": "Event"},
        )
        status, _, _ = UrlAwsTransport().call(
            "POST", f"https://{host}{path}", headers, body, 5, 4096
        )
        if status != 202:
            raise AssistantError("ai_dispatch_uncertain", 503)


async def execute_event(app: Any, event: dict[str, Any]) -> None:
    # This entry point is not an HTTP route. Only the exact API Lambda IAM role
    # may invoke it. Resolve the original subject through normal account auth;
    # queued IDs never manufacture a principal or survive revoked membership.
    if set(event) != {"schema", "organization_id", "user_id", "run_id", "subject"}:
        raise AssistantError("ai_dispatch_invalid", 422)
    if event["schema"] not in {EVENT_SCHEMA, INTAKE_EVENT_SCHEMA} or (
        event["schema"] == EVENT_SCHEMA and not app.state.settings.assistant_enabled
    ):
        raise AssistantError("ai_worker_not_configured", 503)
    organization_id, user_id, run_id = (
        UUID(event[field]) for field in ("organization_id", "user_id", "run_id")
    )
    subject = event["subject"]
    if not isinstance(subject, str) or not 1 <= len(subject) <= 200:
        raise AssistantError("ai_dispatch_invalid", 422)
    principal = await app.state.principal_repository.resolve(subject)
    if principal is None or principal.user_id != user_id:
        raise AssistantError("ai_account_access_denied", 403)
    membership = next(
        (item for item in principal.memberships if item.organization_id == organization_id), None
    )
    if membership is None:
        raise AssistantError("ai_account_access_denied", 403)
    service = (
        app.state.source_intake_service
        if event["schema"] == INTAKE_EVENT_SCHEMA
        else app.state.assistant_service
    )
    await service.execute(AuthSession(principal, membership), run_id)
