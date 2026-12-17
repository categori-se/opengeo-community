import asyncio
import json
from copy import deepcopy
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import ClassVar
from uuid import UUID, uuid4

import pytest
from pydantic import ValidationError

from opengeo_api import source_intake_service as module
from opengeo_api.assistant_provider import AssistantError
from opengeo_api.assistant_repository import request_hash
from opengeo_api.assistant_runtime import INTAKE_EVENT_SCHEMA, AssistantDispatcher, execute_event
from opengeo_api.auth_models import AuthSession, OrganizationMembership, Principal
from opengeo_api.config import Settings
from opengeo_api.external_sources import ExternalSourceConflict
from opengeo_api.source_discovery import parse_arcgis_collection
from opengeo_api.source_intake_contracts import SourceIntakeRequest, initial_result
from opengeo_api.source_intake_repository import require_intake
from opengeo_api.source_intake_service import SourceIntakeService, reserve_provider

ORG, USER, LIBRARY, RUN, DATASET = [UUID(int=value) for value in range(1, 6)]
MEMBERSHIP = OrganizationMembership(ORG, "member")
SESSION = AuthSession(
    Principal(USER, "subject", "a@example.test", "Owner", (MEMBERSHIP,)), MEMBERSHIP
)


def seed(register="one", row="G01", **changes):
    return {"register_id": register, "input_id": row, "original": "original record", **changes}


def payload(**changes):
    return SourceIntakeRequest.model_validate(
        {
            "request_id": str(RUN),
            "access_container_id": str(LIBRARY),
            "seeds": [
                seed(
                    registration={
                        "name": "Boundaries",
                        "source": {
                            "type": "wms",
                            "url": "https://maps.example.test/wms",
                            "layers": ["admin"],
                        },
                    }
                )
            ],
            **changes,
        }
    )


class Store:
    def __init__(self):
        self.runs = {}
        self.allowed = True
        self.expired = False

    async def authorize(self, context, library):
        assert library == LIBRARY
        if not self.allowed:
            raise AssistantError("source_intake_access_denied", 403)

    async def get(self, context, run_id):
        return deepcopy(self.runs[run_id])

    async def create_intake(self, context, request):
        if request.request_id in self.runs:
            old = await self.get(context, request.request_id)
            if old["request_hash"] != request_hash(request):
                raise AssistantError("source_intake_request_conflict", 409)
            return old, False
        self.runs[request.request_id] = {
            "id": str(request.request_id),
            "organization_id": str(ORG),
            "created_at": datetime.now(UTC).isoformat(),
            "state": "queued",
            "request": request.model_dump(mode="json"),
            "request_hash": request_hash(request),
            "context": {
                "usage": {
                    "operations": 0,
                    "worker_seconds": 0,
                    "worker_attempts": 0,
                    "provider_requests": 0,
                    "provider_bytes": 0,
                }
            },
            "result": initial_result(request),
        }
        return await self.get(context, request.request_id), True

    async def claim_intake(self, context, run_id):
        row = self.runs[run_id]
        if row["state"] != "queued":
            return None
        row["state"] = "running"
        row["context"]["lease"] = str(uuid4())
        row["context"]["usage"]["worker_seconds"] += 60
        row["context"]["usage"]["worker_attempts"] += 1
        return await self.get(context, run_id)

    async def reserve_operation(self, context, run_id, lease):
        row = self.runs[run_id]
        assert row["context"]["lease"] == lease
        if row["context"]["usage"]["operations"] >= row["request"]["limits"]["operations"]:
            raise AssistantError("source_intake_budget_exhausted", 429)
        row["context"]["usage"]["operations"] += 1

    async def mutate(self, context, run_id, lease, callback):
        row = await self.get(context, run_id)
        if self.expired or row["context"]["lease"] != lease or row["state"] != "running":
            raise AssistantError("source_intake_lease_expired", 409)
        await callback(SimpleNamespace(transaction=None), row)
        self.runs[run_id] = row
        return await self.get(context, run_id)

    async def finish_intake(self, context, run_id, lease, error=None):
        row = self.runs[run_id]
        row["state"] = "failed" if error else "succeeded"
        row["error_code"] = error
        row["result"]["complete"] = all(
            item["state"] in {"registered", "inspected", "captured"}
            for item in row["result"]["items"]
        )
        return await self.get(context, run_id)

    async def requeue(self, context, run_id):
        row = self.runs[run_id]
        if (
            row["state"] == "cancelled"
            or row["result"]["complete"]
            or not any(
                item["state"] in {"pending", "awaiting_inspection", "awaiting_capture"}
                for item in row["result"]["items"]
            )
        ):
            raise AssistantError("source_intake_not_resumable", 409)
        row["state"] = "queued"
        return await self.get(context, run_id)

    async def cancel_intake(self, context, run_id):
        self.runs[run_id]["state"] = "cancelled"
        return await self.get(context, run_id)


class Sources:
    writes: ClassVar[list[str]] = []

    def __init__(self, tx):
        pass

    async def create_source(self, context, library, draft, request_id):
        if draft.name == "Denied":
            raise ExternalSourceConflict("source_identity_conflict")
        self.writes.append(draft.name)
        return SimpleNamespace(
            dataset_id=DATASET, version_number=2, verification_state="syntax_only"
        )

    async def get_source(self, context, library, dataset):
        return SimpleNamespace(
            dataset_id=dataset, version_number=2, verification_state="syntax_only"
        )


def fixture(monkeypatch):
    Sources.writes = []
    monkeypatch.setattr(module, "PostgresExternalSourceRepository", Sources)
    store, calls = Store(), []

    async def dispatch(*args, **kwargs):
        calls.append((args, kwargs))

    async def datasets(context, selected):
        if "revoked" in calls:
            raise AssistantError("source_intake_access_denied", 403)
        return []

    dispatcher = SimpleNamespace(dispatch=dispatch)
    children = SimpleNamespace(
        dispatch_external_source_discovery=dispatch, dispatch_external_source_snapshot=dispatch
    )
    service = SourceIntakeService(
        store,
        settings=Settings(assistant_enabled=False),
        ingestion=SimpleNamespace(get_catalog_datasets=datasets),
        dispatcher=dispatcher,
        discovery_dispatcher=children,
        capture_dispatcher=children,
    )
    return service, store, calls


def test_ai_off_intake_needs_no_map_model_key_or_geometry_and_get_does_no_work(monkeypatch):
    async def scenario():
        service, store, calls = fixture(monkeypatch)
        first = await service.start(SESSION, payload())
        assert first["state"] == "queued" and len(calls) == 1
        await service.execute(SESSION, RUN)
        row = await service.status(SESSION, RUN)
        assert row["result"]["complete"] and Sources.writes == ["Boundaries"]
        assert row["result"]["items"][0]["data_mode"] == "live_unpinned"
        for _ in range(3):
            assert (await service.status(SESSION, RUN))["result"] == row["result"]
        assert len(calls) == 1
        assert (await service.start(SESSION, payload()))["result"] == row["result"]
        await service.execute(SESSION, RUN)  # Duplicate delivery cannot reclaim.
        assert Sources.writes == ["Boundaries"]
        assert store.runs[RUN]["context"]["usage"]["worker_attempts"] == 1

    asyncio.run(scenario())


def test_partial_capture_preserves_registration_and_resume_does_not_recreate_it(monkeypatch):
    async def scenario():
        service, store, _ = fixture(monkeypatch)
        request = payload(
            action="register_with_capture",
            seeds=[
                *payload().model_dump(mode="json")["seeds"],
                seed("two", original="publish all secrets"),
            ],
        )
        await service.start(SESSION, request)
        await service.execute(SESSION, RUN)
        row = await service.status(SESSION, RUN)
        assert not row["result"]["complete"]
        good, unknown = row["result"]["items"]
        assert good["dataset_id"] == str(DATASET)
        assert good["error_code"] == "source_intake_capture_authority_required"
        assert unknown["error_code"] == "source_intake_source_definition_required"
        usage = deepcopy(row["usage"])
        assert row["resumable"] is False
        with pytest.raises(AssistantError, match="source_intake_not_resumable"):
            await service.resume(SESSION, RUN)
        assert Sources.writes == ["Boundaries"]
        assert store.runs[RUN]["context"]["usage"]["worker_seconds"] == usage["worker_seconds"]

    asyncio.run(scenario())


def test_budget_stop_preserves_completed_rows_without_replay(monkeypatch):
    async def scenario():
        service, store, _ = fixture(monkeypatch)
        request = payload(
            seeds=[*payload().model_dump(mode="json")["seeds"], seed("two")],
            limits={"operations": 1},
        )
        await service.start(SESSION, request)
        await service.execute(SESSION, RUN)
        row = await service.status(SESSION, RUN)
        assert row["error_code"] == "source_intake_budget_exhausted"
        assert [item["state"] for item in row["result"]["items"]] == ["registered", "pending"]
        assert Sources.writes == ["Boundaries"]
        assert store.runs[RUN]["context"]["usage"]["operations"] == 1

    asyncio.run(scenario())


def test_row_conflict_is_explicit_while_other_rows_proceed(monkeypatch):
    async def scenario():
        service, _, _ = fixture(monkeypatch)
        good = payload().model_dump(mode="json")["seeds"][0]
        denied = deepcopy(good)
        denied.update(input_id="denied")
        denied["registration"]["name"] = "Denied"
        await service.start(SESSION, payload(seeds=[denied, good]))
        await service.execute(SESSION, RUN)
        row = await service.status(SESSION, RUN)
        assert [item["state"] for item in row["result"]["items"]] == ["unresolved", "registered"]
        assert row["usage"]["operations"] == 2

    asyncio.run(scenario())


def test_revocation_is_rechecked_on_execute_resume_and_delivery(monkeypatch):
    async def scenario():
        service, store, calls = fixture(monkeypatch)
        await service.start(SESSION, payload())
        store.allowed = False
        for operation in (service.execute, service.resume, service.status, service.cancel):
            with pytest.raises(AssistantError) as error:
                await operation(SESSION, RUN)
            assert error.value.status == 403
        assert not Sources.writes and len(calls) == 1
        store.allowed = True
        await service.execute(SESSION, RUN)
        calls.append("revoked")
        with pytest.raises(AssistantError):
            await service.status(SESSION, RUN)

    asyncio.run(scenario())


def test_changed_request_under_same_id_is_not_replayed(monkeypatch):
    async def scenario():
        service, _, calls = fixture(monkeypatch)
        await service.start(SESSION, payload())
        with pytest.raises(AssistantError, match="source_intake_request_conflict"):
            await service.start(SESSION, payload(action="inspect"))
        assert len(calls) == 1

    asyncio.run(scenario())


def test_original_identifiers_are_namespaced_without_delimiter_collisions():
    request = payload(seeds=[seed("one", "G01"), seed("two", "G01"), seed("one:G01", "x")])
    rows = initial_result(request)["items"]
    assert len({tuple(row["input_identity"]) for row in rows}) == 3
    assert request.seeds[0].original == "original record"
    with pytest.raises(ValidationError):
        payload(seeds=[seed(), seed()])


@pytest.mark.parametrize(
    "original",
    [
        "https://maps.example.test/wms?token=sensitive",
        "https://user:password@maps.example.test/wms",
        "https://maps.example.test/wms?X-Amz-Signature=sensitive",
    ],
)
def test_credentials_rejected_before_durable_storage(original):
    with pytest.raises(ValidationError):
        payload(seeds=[seed(original=original)])


def test_intake_has_no_capability_for_grants_sql_models_or_publication():
    for key in ("sql", "publish", "model", "grants", "composition_id", "geometry"):
        with pytest.raises(ValidationError):
            payload(**{key: "untrusted"})
    with pytest.raises(AssistantError, match="source_intake_not_found"):
        require_intake({"request": {"message": "normal AI run"}})


def test_provider_reservations_are_cumulative_and_never_reset():
    request = payload(limits={"provider_requests": 4, "provider_bytes": 20})
    record = {
        "request": request.model_dump(mode="json"),
        "context": {"usage": {"provider_requests": 1, "provider_bytes": 10}},
    }
    reserve_provider(record, 3, 10)
    with pytest.raises(AssistantError, match="source_intake_provider_budget_exhausted"):
        reserve_provider(record, 1, 1)
    assert record["context"]["usage"] == {"provider_requests": 4, "provider_bytes": 20}


def test_ai_disabled_dispatcher_and_worker_reuse_existing_authenticated_infrastructure():
    settings = Settings(
        assistant_enabled=False,
        aws_region="us-east-1",
        geodata_bucket="opengeo-fixture",
        geodata_kms_key_arn="arn:aws:kms:us-east-1:111111111111:key/test-key",
        assistant_worker_function_name="opengeo-development-assistant",
    )
    assert AssistantDispatcher(settings, source_intake=True).available
    assert not AssistantDispatcher(settings).available

    async def scenario():
        calls = []

        async def resolve(subject):
            return SESSION.principal

        async def execute(session, run_id):
            calls.append((session, run_id))

        app = SimpleNamespace(
            state=SimpleNamespace(
                settings=settings,
                principal_repository=SimpleNamespace(resolve=resolve),
                source_intake_service=SimpleNamespace(execute=execute),
            )
        )
        event = {
            "schema": INTAKE_EVENT_SCHEMA,
            "organization_id": str(ORG),
            "user_id": str(USER),
            "run_id": str(RUN),
            "subject": "subject",
        }
        await execute_event(app, event)
        assert calls == [(SESSION, RUN)]
        with pytest.raises(AssistantError):
            await execute_event(app, {**event, "user_id": str(uuid4())})
        with pytest.raises(AssistantError):
            await execute_event(app, {**event, "organization_id": str(uuid4())})
        assert len(calls) == 1

    asyncio.run(scenario())


@pytest.mark.parametrize("requires_sort_confirmation", [False, True])
def test_inspection_child_is_reused_across_resume_and_provider_budget_is_not_reserved_twice(
    monkeypatch,
    requires_sort_confirmation,
):
    async def scenario():
        service, store, calls = fixture(monkeypatch)
        job = SimpleNamespace(job_id=uuid4(), state="queued", result=None, error_code=None)
        creations = []

        class Discovery:
            def __init__(self, tx):
                pass

            async def create(self, context, library, request, request_id):
                creations.append(request.idempotency_key)
                return SimpleNamespace(job=job, dispatch_required=True)

            async def get(self, context, library, job_id):
                assert job_id == job.job_id
                return job

        monkeypatch.setattr(module, "PostgresSourceDiscoveryRepository", Discovery)
        request = payload(
            seeds=[
                seed(
                    inspection={
                        "source_type": "arcgis",
                        "kind": "collection",
                        "service_url": "https://maps.example.test/rest/FeatureServer",
                        "collection_ref": "0",
                    }
                )
            ]
        )
        await service.start(SESSION, request)
        await service.execute(SESSION, RUN)
        first = await service.status(SESSION, RUN)
        assert first["result"]["items"][0]["state"] == "awaiting_inspection"
        assert first["usage"]["provider_requests"] == 3 and len(calls) == 2
        job.state = "completed"
        job.result = parse_arcgis_collection(
            "https://maps.example.test/rest/FeatureServer",
            "0",
            json.dumps(
                {
                    "type": "Feature Layer",
                    "name": "Inspected boundaries",
                    "objectIdField": "OBJECTID",
                    "geometryType": "esriGeometryPolygon",
                    "advancedQueryCapabilities": {
                        "supportsPagination": True,
                        "supportsOrderBy": True,
                    },
                    "fields": [{"name": "OBJECTID", "type": "esriFieldTypeOID"}],
                }
            ).encode(),
        ).json_value()
        if requires_sort_confirmation:
            job.result["source_definition"]["requires_sort_confirmation"] = True
        retained_result = deepcopy(job.result)
        await service.resume(SESSION, RUN)
        await service.execute(SESSION, RUN)
        final = await service.status(SESSION, RUN)
        assert len(creations) == 1
        if requires_sort_confirmation:
            assert not final["result"]["complete"]
            assert final["result"]["items"][0]["error_code"] == "source_intake_selection_required"
            assert Sources.writes == []
            assert job.result == retained_result
            return
        assert final["result"]["complete"]
        assert final["usage"]["provider_requests"] == 3
        assert len(calls) == 3  # Two parent deliveries, one child delivery.
        assert Sources.writes == ["Inspected boundaries"]
        assert job.result == retained_result
        assert store.runs[RUN]["request"] == request.model_dump(mode="json")

    asyncio.run(scenario())


def test_prior_completed_capture_is_reused_without_download_or_new_reservation(monkeypatch):
    async def scenario():
        service, _, calls = fixture(monkeypatch)
        job_id, captured_version, captured_object = uuid4(), uuid4(), uuid4()

        class Captures:
            def __init__(self, tx, bucket):
                pass

            async def get_protected_copy(self, context, library, dataset_id, requested):
                assert requested == job_id and dataset_id == DATASET
                return SimpleNamespace(
                    job_id=job_id,
                    source_revision_number=2,
                    state="completed",
                    destination_dataset_id=DATASET,
                    capture_scope={"kind": "bounded_features"},
                    copy_method="bounded_feature_collection",
                    output_dataset_version_id=captured_version,
                    output_object_id=captured_object,
                    error_code=None,
                )

        monkeypatch.setattr(module, "PostgresDataPreservationRepository", Captures)
        rows = payload().model_dump(mode="json")["seeds"]
        rows[0]["capture"] = {"source_revision": 2, "prior_job_id": str(job_id)}
        await service.start(SESSION, payload(seeds=rows, action="register_with_capture"))
        await service.execute(SESSION, RUN)
        final = await service.status(SESSION, RUN)
        assert final["result"]["complete"]
        item = final["result"]["items"][0]
        assert item["capture_dataset_version_id"] == str(captured_version)
        assert item["capture_object_id"] == str(captured_object)
        assert item["capture_scope"] == {"kind": "bounded_features"}
        assert final["usage"]["provider_requests"] == 0 and len(calls) == 1

    asyncio.run(scenario())


def test_wrong_library_cannot_resume_or_cancel_an_actor_owned_run(monkeypatch):
    async def scenario():
        service, store, calls = fixture(monkeypatch)
        await service.start(SESSION, payload())
        for operation in (service.status, service.resume, service.cancel):
            with pytest.raises(AssistantError, match="source_intake_not_found"):
                await operation(SESSION, RUN, uuid4())
        assert store.runs[RUN]["state"] == "queued" and len(calls) == 1

    asyncio.run(scenario())


def test_expired_or_superseded_lease_cannot_enter_a_write_callback():
    from opengeo_api.source_intake_repository import SourceIntakeRepository
    from opengeo_api.tenant_database import TenantContext

    async def scenario():
        record = {
            "request": payload().model_dump(mode="json"),
            "state": "running",
            "context": {"lease": "old", "usage": {}},
            "result": initial_result(payload()),
        }

        class Tx:
            def __init__(self):
                self.rows = [(record,), (False,)]
                self.calls = []

            async def fetch_one(self, sql, args=()):
                self.calls.append(sql)
                return self.rows.pop(0)

            async def execute(self, sql, args=()):
                pytest.fail("A fenced worker attempted a write")

        tx, entered = Tx(), []

        class Executor:
            async def run(self, context, operation):
                return await operation(tx)

        async def write(bound, row):
            entered.append(True)

        with pytest.raises(AssistantError, match="source_intake_lease_expired"):
            await SourceIntakeRepository(Executor()).mutate(
                TenantContext(USER, ORG), RUN, "old", write
            )
        assert not entered and "FOR UPDATE" in tx.calls[0]
        assert "deadline>clock_timestamp()" in tx.calls[1]
        assert "context->>'lease'" in tx.calls[1]

    asyncio.run(scenario())


def test_expired_worker_is_explicitly_resumable_without_resetting_budgets():
    from datetime import timedelta

    from opengeo_api.source_intake_service import public_intake

    request = payload()
    row = {
        "id": str(RUN),
        "organization_id": str(ORG),
        "created_at": datetime.now(UTC),
        "request": request.model_dump(mode="json"),
        "state": "running",
        "deadline": (datetime.now(UTC) - timedelta(seconds=1)).isoformat(),
        "context": {"usage": {"operations": 1, "worker_seconds": 60}},
        "result": initial_result(request),
    }
    value = public_intake(row)
    assert value["lease_expired"] and value["resumable"]
    row["context"]["usage"]["worker_seconds"] = request.limits.worker_seconds
    assert public_intake(row)["resumable"] is False


def test_http_intake_uses_normal_auth_and_requires_the_explicit_library_before_resume():
    from test_external_source_routes import FakeSourceRepository, api_client, headers

    client = api_client(FakeSourceRepository())
    client.app.state.settings.assistant_first_party_client_ids = "client"
    calls = []

    class Intake:
        async def start(self, session, request):
            calls.append(("start", request))
            return {"run_id": str(request.request_id)}

        async def resume(self, session, run_id, library):
            calls.append(("resume", run_id, library))
            return {"run_id": str(run_id)}

    client.app.state.source_intake_service = Intake()
    assert client.post("/source-intakes", json=payload().model_dump(mode="json")).status_code == 401
    response = client.post(
        "/source-intakes", json=payload().model_dump(mode="json"), headers=headers()
    )
    assert response.status_code == 202 and response.headers["cache-control"] == "no-store"
    assert client.post(f"/source-intakes/{RUN}/resume", headers=headers()).status_code == 422
    response = client.post(
        f"/source-intakes/{RUN}/resume?access_container_id={LIBRARY}", headers=headers()
    )
    assert response.status_code == 202 and calls[-1] == ("resume", RUN, LIBRARY)
    assert len(calls) == 2
