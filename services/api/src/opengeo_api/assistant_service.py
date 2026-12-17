"""Native Studio assistance: scoped reads, durable drafts and deliberate application."""

import json
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID, uuid4, uuid5

from opengeo_api.assistant_agent import AssistantAgent, project_context
from opengeo_api.assistant_contracts import (
    PROMPT_VERSION,
    AssistanceRequest,
    AssistantAnswer,
    ConnectionSettings,
    ConnectionUpdate,
)
from opengeo_api.assistant_provider import AssistantError
from opengeo_api.assistant_repository import AssistantRepository, RunTransaction
from opengeo_api.auth_models import AuthSession
from opengeo_api.auth_routes import require_organization
from opengeo_api.external_sources import ExternalSourceRepository
from opengeo_api.ingestion import Dataset, IngestionRepository, PostgresIngestionRepository
from opengeo_api.ingestion_routes import execute_ingestion
from opengeo_api.map_definitions import external_map_configuration, validate_map_definition
from opengeo_api.mcp_tools import execute_read_tool
from opengeo_api.project_imports import map_source_configuration
from opengeo_api.resource_routes import CreateResourceRequest, _metadata, execute_resource
from opengeo_api.resources import PostgresResourceRepository, ResourceDraft
from opengeo_api.s3_uploads import UnavailableUploadStorage
from opengeo_api.tenant_database import TenantContext
from opengeo_api.workspace_routes import CreateMapRequest, execute_workspace, map_response
from opengeo_api.workspaces import MapDraft, PostgresWorkspaceRepository, WorkspaceRepository


def tenant(session: AuthSession) -> TenantContext:
    membership = require_organization(session)
    return TenantContext(session.principal.user_id, membership.organization_id)


def public_run(record: dict[str, Any]) -> dict[str, Any]:
    # Only actor-scoped routes can read this. Credentials and provider reasoning
    # never enter a record. Keep internal hashes and routing references internal.
    fields = (
        "id",
        "state",
        "request",
        "context",
        "result",
        "error_code",
        "progress",
        "applied",
        "created_at",
        "started_at",
        "deadline",
        "finished_at",
    )
    result = {key: record.get(key) for key in fields}
    if record["state"] in ("queued", "running"):
        deadline = record.get("deadline")
        if deadline and datetime.fromisoformat(str(deadline).replace("Z", "+00:00")) < datetime.now(
            UTC
        ):
            result.update(state="failed", error_code="ai_provider_outcome_uncertain")
        if record["state"] == "queued" and record.get("created_at"):
            created = datetime.fromisoformat(str(record["created_at"]).replace("Z", "+00:00"))
            if datetime.now(UTC) - created > timedelta(minutes=5):
                result.update(state="failed", error_code="ai_dispatch_expired")
    return result


def evidence_text(value: dict[str, Any]) -> str:
    """Bound metadata evidence; exclude credential-like fields and embedded files."""
    denied = {
        "password",
        "secret",
        "api_key",
        "token",
        "authorization",
        "credentials",
        "features",
        "geometry",
        "coordinates",
        "definition",
        "content",
    }

    def clean(item: Any, depth: int = 0) -> Any:
        if depth > 8:
            return "[nested metadata omitted]"
        if isinstance(item, dict):
            return {
                key: clean(child, depth + 1)
                for key, child in list(item.items())[:80]
                if not any(word in key.lower() for word in denied)
            }
        if isinstance(item, list):
            return [clean(child, depth + 1) for child in item[:30]]
        if isinstance(item, str):
            # Query strings can carry signed credentials, even in source metadata.
            return item.split("?", 1)[0][:2000] if item.startswith("https://") else item[:2000]
        return item

    text = json.dumps(clean(value), ensure_ascii=False, sort_keys=True)
    if len(text.encode()) > 8000:
        raise AssistantError("ai_source_metadata_too_large", 413)
    return text


class AssistantService:
    def __init__(
        self,
        repository: AssistantRepository,
        *,
        secrets: Any,
        workspace: WorkspaceRepository,
        ingestion: IngestionRepository,
        external_sources: ExternalSourceRepository,
        dispatcher: Any,
        agent: AssistantAgent | None = None,
    ) -> None:
        self.repository, self.secrets = repository, secrets
        self.workspace, self.ingestion, self.external_sources = (
            workspace,
            ingestion,
            external_sources,
        )
        self.dispatcher, self.agent = dispatcher, agent or AssistantAgent()

    async def configuration(self, session: AuthSession) -> dict[str, Any]:
        context = tenant(session)
        role = await self.repository.role(context)
        connection = await self.repository.connection(context)
        return {
            "revision": connection["revision"] if connection else 0,
            "configured": connection is not None,
            "can_manage": role == "admin",
            "can_run": role in ("admin", "member"),
            "available": self.dispatcher.available,
            "settings": connection["settings"]
            if connection
            else ConnectionSettings().model_dump(mode="json"),
        }

    async def configure(self, session: AuthSession, change: ConnectionUpdate) -> dict[str, Any]:
        context = tenant(session)
        await self.repository.role(context, admin=True)
        old = await self.repository.connection(context)
        if (old["revision"] if old else 0) != change.expected_revision:
            raise AssistantError("ai_connection_revision_conflict", 409)
        if change.api_key:
            version = uuid4()
            reference = await self.secrets.create_ai_key(
                context.organization_id, version, change.api_key.get_secret_value()
            )
        elif old:
            version, reference = UUID(old["secret_version_id"]), old["secret_reference"]
        else:
            raise AssistantError("ai_provider_key_required", 422)
        try:
            result = await self.repository.save_connection(
                context, change.expected_revision, change.settings, reference, version
            )
        except Exception:
            if change.api_key:
                await self.secrets.discard(reference)
            raise
        # Old versions remain scheduled for recovery; no overwrite or key copying.
        if change.api_key and old:
            await self.secrets.discard(old["secret_reference"])
        return result

    async def read(
        self, session: AuthSession, name: str, arguments: dict[str, Any]
    ) -> dict[str, Any]:
        return await execute_read_tool(
            session,
            name,
            arguments,
            ingestion_repository=self.ingestion,
            workspace_repository=self.workspace,
        )

    async def authorize(
        self, session: AuthSession, request: AssistanceRequest
    ) -> dict[UUID, Dataset]:
        context = tenant(session)
        role = await self.repository.role(context)
        if role == "guest":
            raise AssistantError("ai_account_access_denied", 403)
        await execute_workspace(self.workspace.get_project(context, request.access_container_id))
        if request.composition_id:
            current = await execute_workspace(
                self.workspace.get_composition(context, request.composition_id)
            )
            if current.project_id != request.access_container_id:
                raise AssistantError("ai_project_scope_mismatch", 403)
        if request.baseline:
            datasets = await execute_ingestion(
                self.ingestion.get_catalog_datasets(context, request.baseline.dataset_ids)
            )
            return {dataset.dataset_id: dataset for dataset in datasets}
        return {}

    async def start(self, session: AuthSession, request: AssistanceRequest) -> dict[str, Any]:
        context = tenant(session)
        selected_datasets = await self.authorize(session, request)
        # Readback of committed requests never dispatches or contacts the provider.
        try:
            old = await self.repository.get(context, request.request_id)
        except AssistantError as error:
            if error.status != 404:
                raise
        else:
            from opengeo_api.assistant_repository import request_hash

            if old["request_hash"] != request_hash(request):
                raise AssistantError("ai_request_id_conflict", 409)
            await self.authorize_sources(session, old)
            return public_run(old)
        if not self.dispatcher.available:
            raise AssistantError("ai_worker_not_configured", 503)
        connection = await self.repository.connection(context)
        if not connection:
            raise AssistantError("ai_provider_key_required", 409)
        settings = ConnectionSettings.model_validate(connection["settings"])
        if not settings.enabled:
            raise AssistantError("ai_connection_disabled", 409)
        scope: dict[str, Any] = {
            "access_container_id": str(request.access_container_id),
            "dataset_ids": [],
            "layer_ids": [],
        }
        evidence: dict[str, str] = {}
        if request.composition_id:
            project = await self.read(
                session, "get_project", {"composition_id": str(request.composition_id)}
            )
            scope["project"] = project_context(project)
            scope["layer_ids"] = [
                layer["layerId"] for layer in project["definition"].get("layers", [])
            ]
            scope["dataset_ids"] = list(
                {
                    layer["datasetId"]
                    for layer in project["definition"].get("layers", [])
                    if layer.get("datasetId") != "kml-places"
                }
            )
        if request.baseline:
            scope["dataset_ids"] = [str(value) for value in request.baseline.dataset_ids]
            for dataset_id in request.baseline.dataset_ids:
                metadata = await self.read(
                    session, "get_layer_metadata", {"dataset_id": str(dataset_id)}
                )
                # Catalog registration and curated knowledge have separate histories.
                # Keep both: an empty knowledge document does not erase source identity.
                dataset = selected_datasets[dataset_id]
                metadata["catalog_record"] = {
                    "title": dataset.name,
                    "description": dataset.description,
                }
                evidence[str(dataset_id)] = evidence_text(metadata)
        if request.previous_run_id:
            parent = await self.repository.get(context, request.previous_run_id)
            if parent["request"].get("workflow_kind") == "source_intake":
                raise AssistantError("ai_run_not_found", 404)
            previous = AssistanceRequest.model_validate(parent["request"])
            if (
                parent["state"] != "succeeded"
                or request.kind != "map_chat"
                or previous.kind != "map_chat"
                or previous.composition_id != request.composition_id
                or previous.access_container_id != request.access_container_id
            ):
                raise AssistantError("ai_history_scope_mismatch", 409)
            await self.authorize(session, previous)
            await self.authorize_sources(session, parent)
            inherited = set(parent["context"].get("dataset_ids", []))
            inherited.update(
                (parent["result"]["answer"].get("map_proposal") or {}).get("add_dataset_ids", [])
            )
            inherited.update(parent["result"].get("evidence", {}))
            scope["dataset_ids"] = sorted(set(scope["dataset_ids"]) | inherited)
            if len(scope["dataset_ids"]) > 256:
                raise AssistantError("ai_conversation_scope_limit", 409)
        record, created = await self.repository.create(
            context,
            request,
            scope=scope,
            evidence=evidence,
            revision=connection["revision"],
            daily_limit=settings.limits.max_runs_per_day,
        )
        if created:
            try:
                await self.dispatcher.dispatch(
                    context, request.request_id, subject=session.principal.subject
                )
            except Exception:
                # Dispatch may have succeeded. Do not fail or requeue a running run.
                record = await self.repository.get(context, request.request_id)
                return {
                    **await self.status(session, request.request_id),
                    "dispatch_uncertain": True,
                }
        if not created:
            await self.authorize_sources(session, record)
        return public_run(record)

    async def status(self, session: AuthSession, run_id: UUID) -> dict[str, Any]:
        record = await self.repository.get(tenant(session), run_id)
        if record["request"].get("workflow_kind") == "source_intake":
            raise AssistantError("ai_run_not_found", 404)
        await self.authorize(session, AssistanceRequest.model_validate(record["request"]))
        await self.authorize_sources(session, record)
        return public_run(record)

    async def authorize_sources(self, session: AuthSession, record: dict[str, Any]) -> None:
        ids = set(record["context"].get("dataset_ids", []))
        result = record.get("result") or {}
        proposal = (result.get("answer") or {}).get("map_proposal") or {}
        ids.update(proposal.get("add_dataset_ids", []))
        ids.update(result.get("evidence", {}).keys())
        # authorize() already checked the baseline selections. Check other
        # references together instead of repeating transactions on every poll.
        ids.difference_update((record["request"].get("baseline") or {}).get("dataset_ids", []))
        if ids:
            await execute_ingestion(
                self.ingestion.get_catalog_datasets(
                    tenant(session), [UUID(value) for value in sorted(ids)]
                )
            )

    async def cancel(self, session: AuthSession, run_id: UUID) -> dict[str, Any]:
        await self.status(session, run_id)
        return public_run(await self.repository.finish(tenant(session), run_id, cancel=True))

    async def execute(self, session: AuthSession, run_id: UUID) -> None:
        context = tenant(session)
        before = await self.repository.get(context, run_id)
        if before["request"].get("workflow_kind") == "source_intake":
            raise AssistantError("ai_run_not_found", 404)
        request = AssistanceRequest.model_validate(before["request"])
        await self.authorize(session, request)
        connection = await self.repository.connection(context)
        if not connection or connection["revision"] != before["connection_revision"]:
            await self.repository.finish(context, run_id, error="ai_connection_changed")
            return
        settings = ConnectionSettings.model_validate(connection["settings"])
        record = await self.repository.claim(context, run_id, settings.limits.timeout_seconds + 10)
        if record is None:
            return

        async def authorize() -> None:
            await self.authorize(session, request)
            current = await self.repository.get(context, run_id)
            await self.authorize_sources(session, current)
            route = await self.repository.connection(context)
            if (
                public_run(current)["state"] != "running"
                or not route
                or route["revision"] != record["connection_revision"]
            ):
                raise AssistantError("ai_run_no_longer_active", 409)

        async def read(name: str, args: dict[str, Any]) -> dict[str, Any]:
            value = await self.read(session, name, args)
            if name == "get_layer_metadata":
                filtered = json.loads(evidence_text(value))
                if not isinstance(filtered, dict):
                    raise AssistantError("ai_tool_result_invalid")
                return filtered
            if name == "search_catalog_layers":
                fields = ("dataset_id", "name", "description", "format", "source_type", "extent")
                value["layers"] = [
                    {key: row[key] for key in fields if key in row} for row in value["layers"]
                ]
            return value

        async def progress(event: dict[str, Any]) -> None:
            await self.repository.checkpoint(context, run_id, event)

        try:
            await self.repository.checkpoint(
                context,
                run_id,
                {
                    "state": "run_started",
                    "connection_revision": connection["revision"],
                    "credential_version_id": connection["secret_version_id"],
                    "provider_settings": settings.model_dump(mode="json"),
                },
            )
            key = await self.secrets.get_ai_key(
                context.organization_id,
                UUID(connection["secret_version_id"]),
                connection["secret_reference"],
            )
            history: list[dict[str, Any]] = []
            parent_id = request.previous_run_id
            for _ in range(4):
                if parent_id is None:
                    break
                parent = await self.repository.get(context, parent_id)
                if parent["request"].get("workflow_kind") == "source_intake":
                    raise AssistantError("ai_run_not_found", 404)
                parent_request = AssistanceRequest.model_validate(parent["request"])
                if (
                    parent_request.composition_id != request.composition_id
                    or parent_request.access_container_id != request.access_container_id
                    or parent_request.kind != "map_chat"
                    or parent["state"] != "succeeded"
                ):
                    raise AssistantError("ai_history_scope_mismatch", 409)
                await self.authorize(session, parent_request)
                await self.authorize_sources(session, parent)
                history[:0] = [
                    {"role": "user", "content": parent_request.message},
                    {
                        "role": "assistant",
                        "content": json.dumps(
                            {
                                "draft": parent["result"]["answer"],
                                "applied": {
                                    key: value
                                    for key, value in (parent.get("applied") or {}).items()
                                    if key in ("kind", "composition_id", "version")
                                },
                            },
                            ensure_ascii=False,
                        ),
                    },
                ]
                parent_id = parent_request.previous_run_id
            result = await self.agent.run(
                settings,
                key,
                request,
                context=record["context"],
                evidence=record["evidence"],
                history=history,
                read=read,
                authorize=authorize,
                progress=progress,
            )
            await authorize()
            layers = []
            if result.answer.map_proposal:
                for dataset_id in result.answer.map_proposal.add_dataset_ids:
                    layers.append(await self.resolve_layer(context, dataset_id, run_id))
            await self.repository.finish(
                context,
                run_id,
                result={
                    "answer": result.answer.model_dump(mode="json"),
                    "evidence": result.evidence,
                    "model": result.model,
                    "response_ids": result.response_ids,
                    "input_tokens": result.input_tokens,
                    "output_tokens": result.output_tokens,
                    "tool_calls": result.tool_calls,
                    "prompt_version": PROMPT_VERSION,
                    "resolved_layers": layers,
                    "review_state": "unreviewed",
                    "provider_settings": settings.model_dump(mode="json"),
                    "connection_revision": connection["revision"],
                },
            )
        except AssistantError as error:
            await self.repository.finish(context, run_id, error=error.code)
        except Exception:
            # Do not persist exception text, which can include prompts or credentials.
            await self.repository.finish(context, run_id, error="ai_run_failed")

    async def resolve_layer(
        self, context: TenantContext, dataset_id: UUID, run_id: UUID
    ) -> dict[str, Any]:
        dataset = await execute_ingestion(self.ingestion.get_catalog_dataset(context, dataset_id))
        layer: dict[str, Any] = {
            "layerId": str(uuid5(run_id, str(dataset_id))),
            "datasetId": str(dataset_id),
            "title": dataset.name,
            "visible": True,
            "opacity": 0.8,
            "order": 0,
            "style": {},
            "labels": {"enabled": False, "field": None},
        }
        if dataset.geometry_type:
            layer["geometryType"] = dataset.geometry_type
        if dataset.current_version_id and dataset.current_version_state == "active":
            layer.update(
                sourceType="governed-dataset",
                datasetVersionId=str(dataset.current_version_id),
                sourceVersion=dataset.current_version_number,
            )
        else:
            source = await self.external_sources.get_source(context, dataset.project_id, dataset_id)
            kind = source.source_type
            config = (
                external_map_configuration(kind, source.configuration)
                if kind not in ("arcgis", "wfs")
                else map_source_configuration(kind, source.configuration)
            )
            canonical = {
                "geojson": "geojson-archive",
                "arcgis": "external-feature-reference",
                "wfs": "external-feature-reference",
                "cog": "cog-raster",
                "mapserver": "mapserver-raster",
                "imageserver": "imageserver-raster",
                "xyz": "xyz-raster",
                "wms": "wms-raster",
            }
            layer.update(
                sourceType=f"pmtiles-{config['tileType']}"
                if kind == "pmtiles"
                else canonical[kind],
                sourceVersion=source.version_number,
                sourceUrl=source.source_url,
                sourceConfiguration=config,
            )
            if kind in ("arcgis", "wfs"):
                layer["externalSourceType"] = kind
        return layer

    async def apply(
        self, session: AuthSession, run_id: UUID, expected_version: int | None
    ) -> dict[str, Any]:
        context = tenant(session)
        await self.status(session, run_id)

        async def operation(tx: RunTransaction, record: dict[str, Any]) -> dict[str, Any]:
            request = AssistanceRequest.model_validate(record["request"])
            answer = AssistantAnswer.model_validate(record["result"]["answer"])
            if answer.map_proposal:
                workspace = PostgresWorkspaceRepository(tx)
                ingestion = PostgresIngestionRepository(tx, UnavailableUploadStorage())
                current = (
                    (
                        await execute_workspace(
                            workspace.get_map(
                                context, request.access_container_id, request.composition_id
                            )
                        )
                    )
                    if request.composition_id
                    else None
                )
                pinned = record["context"].get("project", {}).get("version")
                if current and (expected_version != current.version or expected_version != pinned):
                    raise AssistantError("ai_project_version_conflict", 409)
                definition = deepcopy(
                    current.definition
                    if current
                    else CreateMapRequest(name=answer.map_proposal.title).definition
                )
                existing = {layer.get("datasetId") for layer in definition["layers"]}
                for layer in record["result"]["resolved_layers"]:
                    if layer["datasetId"] not in existing:
                        await execute_ingestion(
                            ingestion.attach_dataset(
                                context,
                                request.access_container_id,
                                UUID(layer["datasetId"]),
                                str(run_id),
                            )
                        )
                        definition["layers"].append(deepcopy(layer))
                        existing.add(layer["datasetId"])
                for edit in answer.map_proposal.layer_edits:
                    layer = next(
                        (item for item in definition["layers"] if item["layerId"] == edit.layer_id),
                        None,
                    )
                    if layer is None:
                        raise AssistantError("ai_project_version_conflict", 409)
                    for field in ("visible", "opacity"):
                        if getattr(edit, field) is not None:
                            layer[field] = getattr(edit, field)
                    if edit.color:
                        if layer.get("styleReference"):
                            raise AssistantError("ai_saved_style_override_unsupported", 409)
                        if not layer.get("geometryType"):
                            dataset = await execute_ingestion(
                                ingestion.get_catalog_dataset(context, UUID(layer["datasetId"]))
                            )
                            layer["geometryType"] = dataset.geometry_type or layer.get(
                                "sourceConfiguration", {}
                            ).get("geometryType")
                        apply_layer_color(layer, edit.color)
                for order, layer in enumerate(definition["layers"]):
                    layer["order"] = order
                if answer.map_proposal.camera:
                    camera = answer.map_proposal.camera.model_dump(mode="json")
                    if definition["mapViews"]:
                        definition["mapViews"][0].update(camera)
                    else:
                        definition["mapViews"] = [{"id": "main", **camera}]
                validate_map_definition(definition, require_current=True)
                saved = (
                    (
                        await execute_workspace(
                            workspace.update_map(
                                context,
                                request.access_container_id,
                                current.map_id,
                                current.version,
                                {"definition": definition},
                                "Applied reviewed AI proposal",
                                str(run_id),
                            )
                        )
                    )
                    if current
                    else (
                        await execute_workspace(
                            workspace.create_map(
                                context,
                                request.access_container_id,
                                MapDraft(
                                    answer.map_proposal.title, None, definition, creation_key=run_id
                                ),
                                str(run_id),
                            )
                        )
                    )
                )
                return {
                    "kind": "map",
                    "composition_id": str(saved.map_id),
                    "version": saved.version,
                    "project": map_response(saved).model_dump(mode="json"),
                }
            if answer.baseline and request.baseline:
                # Plain text is represented as escaped Markdown, never provider HTML.

                payload = CreateResourceRequest.model_validate(
                    {
                        "kind": "document",
                        "slug": f"esia-baseline-{run_id}",
                        "visibility": "restricted",
                        "metadata": {
                            "title": answer.baseline.title,
                            "abstract": answer.baseline.summary,
                            "spatial_extent": request.baseline.area.bbox,
                            "keywords": ["ESIA", "AI draft", "baseline"],
                        },
                        "content": {
                            "blocks": [
                                {
                                    "id": "baseline",
                                    "type": "markdown",
                                    "markdown": baseline_markdown(record),
                                }
                            ]
                        },
                        "provenance": {
                            "ai_run_id": str(run_id),
                            "prompt_version": PROMPT_VERSION,
                            "model": record["result"]["model"],
                            "review_state": "unreviewed",
                        },
                    }
                )
                resource = await execute_resource(
                    PostgresResourceRepository(tx).create_resource(
                        context,
                        request.access_container_id,
                        ResourceDraft(
                            kind=payload.kind,
                            slug=payload.slug,
                            dataset_id=None,
                            map_id=None,
                            visibility=payload.visibility,
                            state="draft",
                            metadata=_metadata(payload.metadata),
                            content=payload.content.model_dump(mode="json"),
                            provenance=payload.provenance,
                        ),
                        str(run_id),
                    )
                )
                return {
                    "kind": "document",
                    "resource_id": str(resource.summary.resource_id),
                    "version": resource.summary.version_number,
                    "review_state": "unreviewed",
                }
            raise AssistantError("ai_no_applicable_proposal", 409)

        return await self.repository.apply(context, run_id, operation)


def baseline_markdown(record: dict[str, Any]) -> str:
    import re

    def text(value: str) -> str:
        return re.sub(r"([\\`*_{}\[\]()<>#+.!|~-])", r"\\\1", value)

    draft = AssistantAnswer.model_validate(record["result"]["answer"]).baseline
    assert draft is not None
    scope = record["request"]["baseline"]
    parts = [
        f"# {text(draft.title)}",
        "**Unreviewed AI draft — practitioner review required.**",
        text(draft.summary),
        f"Study area: {text(scope['area']['name'])}; WGS84 bounds: {scope['area']['bbox']}",
        f"Period: {scope['period_start']} to {scope['period_end']}. "
        "Metadata evidence does not establish field conditions.",
    ]
    for section in draft.sections:
        parts.extend(
            [
                f"## {text(section.topic.replace('_', ' '))}",
                text(section.status),
                text(section.text),
            ]
        )
        for cite in section.citations:
            parts.append(f"Source {text(cite.source_id)}: {text(cite.quote)}")
        if section.gaps:
            parts.append("Data gaps: " + "; ".join(text(gap) for gap in section.gaps))
    parts.extend(
        [
            "## Capture",
            f"Run: {record['id']}; model: {text(record['result']['model'])}; {PROMPT_VERSION}.",
            "Original scoped evidence and provider usage are retained in the private run record.",
        ]
    )
    return "\n\n".join(parts)


def apply_layer_color(layer: dict[str, Any], color: str) -> None:
    """Use the same native primary-colour fields as the Workbench."""
    geometry = str(layer.get("geometryType") or "").lower()
    if "point" in geometry:
        key = "circleColor"
    elif "polygon" in geometry:
        key = "fill"
    elif "line" in geometry:
        key = "stroke"
    else:
        raise AssistantError("ai_colour_requires_vector_geometry", 409)
    layer["style"] = {**layer.get("style", {}), key: color}
