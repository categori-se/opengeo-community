"""Independent, authenticated source intake; reads never advance a workflow."""

from typing import Annotated, Any, cast
from uuid import UUID

from fastapi import APIRouter, Depends, Request, Response

from opengeo_api.assistant_routes import Session, execute
from opengeo_api.external_source_routes import execute_source
from opengeo_api.source_intake_contracts import SourceIntakeRequest
from opengeo_api.source_intake_service import SourceIntakeService, tenant

router = APIRouter(prefix="/source-intakes", tags=["source intake"])


def service(request: Request, response: Response) -> SourceIntakeService:
    response.headers["Cache-Control"] = "no-store"
    return cast(SourceIntakeService, request.app.state.source_intake_service)


Service = Annotated[SourceIntakeService, Depends(service)]


@router.post("", status_code=202)
async def start(payload: SourceIntakeRequest, session: Session, intake: Service) -> dict[str, Any]:
    return await execute_source(execute(intake.start(session, payload)))


@router.get("")
async def recent(
    access_container_id: UUID, session: Session, intake: Service
) -> list[dict[str, Any]]:

    return await execute_source(
        execute(intake.repository.recent(tenant(session), access_container_id))
    )


@router.get("/{run_id}")
async def status(
    run_id: UUID, access_container_id: UUID, session: Session, intake: Service
) -> dict[str, Any]:
    return await execute_source(execute(intake.status(session, run_id, access_container_id)))


@router.post("/{run_id}/resume", status_code=202)
async def resume(
    run_id: UUID, access_container_id: UUID, session: Session, intake: Service
) -> dict[str, Any]:
    return await execute_source(execute(intake.resume(session, run_id, access_container_id)))


@router.post("/{run_id}/cancel")
async def cancel(
    run_id: UUID, access_container_id: UUID, session: Session, intake: Service
) -> dict[str, Any]:
    return await execute_source(execute(intake.cancel(session, run_id, access_container_id)))
