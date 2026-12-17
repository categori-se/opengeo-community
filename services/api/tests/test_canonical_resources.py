import asyncio
from uuid import UUID

import pytest

from opengeo_api.canonical_resources import CanonicalResourceRepository
from opengeo_api.ingestion import (
    IngestionAccessDenied,
    IngestionConflict,
    IngestionNotFound,
    PostgresIngestionRepository,
)
from test_ingestion import (
    DATASET_ID,
    FakeExecutor,
    FakeStorage,
    FakeTransaction,
    context,
    dataset_row,
)

LAYER_ID = UUID("40000000-0000-5000-a000-000000000001")
DEFINITION = {
    "schemaVersion": "opengeo.layer.1.0.0",
    "title": "Road presentation",
    "dataMode": "live_unpinned",
    "presentation": {},
}


def repository(transaction):
    executor = FakeExecutor([transaction])
    return CanonicalResourceRepository(
        executor, PostgresIngestionRepository(executor, FakeStorage())
    )


def test_layer_revision_is_independent_of_dataset_content_and_serializes_writers():
    tx = FakeTransaction(one=[(DATASET_ID,), ("member",), dataset_row(), (DATASET_ID, 2)])
    result = asyncio.run(repository(tx).save_layer(context(), DATASET_ID, DEFINITION, 2, LAYER_ID))
    assert result["layerId"] == str(LAYER_ID) and result["revision"] == 3
    assert "FOR UPDATE" in tx.calls[0][1]
    assert any("INSERT INTO app.dataset_layer_revisions" in call[1] for call in tx.calls)
    assert not any(
        "UPDATE app.datasets" in call[1] or "processing_jobs" in call[1]
        for call in tx.calls
        if call[0] == "execute"
    )


@pytest.mark.parametrize(
    "current,expected,error",
    [
        ((DATASET_ID, 3), 2, IngestionConflict),
        ((UUID(int=42), 2), 2, IngestionNotFound),
        (None, 2, IngestionNotFound),
    ],
)
def test_stale_or_rebound_layer_cannot_be_overwritten(current, expected, error):
    tx = FakeTransaction(one=[(DATASET_ID,), ("member",), dataset_row(), current])
    with pytest.raises(error):
        asyncio.run(
            repository(tx).save_layer(context(), DATASET_ID, DEFINITION, expected, LAYER_ID)
        )
    assert not any("INSERT" in call[1] for call in tx.calls)


def test_dataset_reader_cannot_create_a_layer_or_rebuild_search():
    for action in ("save", "rebuild"):
        tx = FakeTransaction(
            one=[
                (DATASET_ID,),
                ("member",),
                dataset_row(permission="view", owner=False, project_role=None),
            ]
        )
        repo = repository(tx)
        with pytest.raises(IngestionAccessDenied):
            asyncio.run(
                repo.save_layer(context(), DATASET_ID, DEFINITION, 0)
                if action == "save"
                else repo.rebuild(context(), DATASET_ID)
            )
        assert not any("INSERT" in call[1] for call in tx.calls)
