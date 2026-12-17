"""Explicit anonymous grants over existing immutable spatial-service bindings.

Private membership and WMS image grants do not grant feature access. This grant
is deliberate, one-way revocable and rechecked around each bounded data read.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING
from uuid import UUID

if TYPE_CHECKING:
    from opengeo_api.spatial_services import SpatialServiceCollection


@dataclass(frozen=True, slots=True)
class PublicSpatialPublication:
    publication_id: UUID
    project_id: UUID
    service_id: UUID
    binding_id: UUID
    wms_service_id: UUID
    created_by: UUID
    created_at: datetime
    disabled_by: UUID | None
    disabled_at: datetime | None


@dataclass(frozen=True, slots=True)
class PublicSpatialTarget:
    collection: SpatialServiceCollection
    wms_service_id: UUID
    wms_name: str
