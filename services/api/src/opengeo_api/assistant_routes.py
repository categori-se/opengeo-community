"""First-party authenticated API; model tools never configure credentials."""

from collections.abc import Awaitable
from typing import Annotated, Any, cast
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import Field

from opengeo_api.assistant_contracts import AssistanceRequest, ConnectionUpdate, Contract
from opengeo_api.assistant_provider import AssistantError
from opengeo_api.assistant_service import AssistantService
from opengeo_api.auth_models import AuthSession, VerifiedAccessToken
from opengeo_api.auth_routes import current_session, verified_token
from opengeo_api.connections import ConnectionSecretStoreUnavailable
from opengeo_api.tenant_database import TenantDatabaseConflict, TenantDatabaseUnavailable

router = APIRouter(prefix="/assistant", tags=["AI assistance"])


class ApplyRequest(Contract):
    expected_composition_version: int | None = Field(default=None, ge=1, strict=True)


def service(request: Request, response: Response) -> AssistantService:
    response.headers["Cache-Control"] = "no-store"
    return cast(AssistantService, request.app.state.assistant_service)


async def execute[ResultT](operation: Awaitable[ResultT]) -> ResultT:
    try:
        return await operation
    except AssistantError as error:
        raise HTTPException(error.status, detail=error.code) from None
    except ConnectionSecretStoreUnavailable:
        raise HTTPException(503, detail="ai_secret_storage_unavailable") from None
    except TenantDatabaseConflict:
        raise HTTPException(409, detail="ai_request_conflict") from None
    except TenantDatabaseUnavailable:
        raise HTTPException(503, detail="ai_store_unavailable") from None


async def assistant_session(
    request: Request,
    session: Annotated[AuthSession, Depends(current_session)],
    token: Annotated[VerifiedAccessToken, Depends(verified_token)],
) -> AuthSession:
    settings = request.app.state.settings
    first_party = {settings.cognito_client_id, *settings.assistant_first_party_client_ids.split()}
    if token.client_id in first_party:
        return session
    # A resource-bound MCP read token must not gain billing/write authority by
    # using the REST URL instead of /mcp. Provider administration is first-party.
    if not settings.mcp_resource_url or settings.mcp_resource_url not in token.audiences:
        raise HTTPException(403, detail="ai_client_not_authorized")
    if request.url.path.endswith("/connection"):
        raise HTTPException(403, detail="ai_first_party_configuration_required")
    required = set(settings.mcp_required_scopes.split())
    if request.method != "GET":
        if not settings.mcp_assistant_scope:
            raise HTTPException(403, detail="mcp_assistant_scope_required")
        required.add(settings.mcp_assistant_scope)
    if not required.issubset(token.scopes):
        raise HTTPException(403, detail="mcp_assistant_scope_required")
    return session


Session = Annotated[AuthSession, Depends(assistant_session)]
Service = Annotated[AssistantService, Depends(service)]


@router.get("/connection")
async def configuration(session: Session, assistant: Service) -> dict[str, Any]:
    return await execute(assistant.configuration(session))


@router.put("/connection")
async def configure(
    change: ConnectionUpdate, session: Session, assistant: Service
) -> dict[str, Any]:
    return await execute(assistant.configure(session, change))


@router.post("/runs", status_code=202)
async def start(payload: AssistanceRequest, session: Session, assistant: Service) -> dict[str, Any]:
    return await execute(assistant.start(session, payload))


@router.get("/runs/{run_id}")
async def status(run_id: UUID, session: Session, assistant: Service) -> dict[str, Any]:
    return await execute(assistant.status(session, run_id))


@router.post("/runs/{run_id}/cancel")
async def cancel(run_id: UUID, session: Session, assistant: Service) -> dict[str, Any]:
    return await execute(assistant.cancel(session, run_id))


@router.post("/runs/{run_id}/apply")
async def apply(
    run_id: UUID, payload: ApplyRequest, session: Session, assistant: Service
) -> dict[str, Any]:
    return await execute(assistant.apply(session, run_id, payload.expected_composition_version))
