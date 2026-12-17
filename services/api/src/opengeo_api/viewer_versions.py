"""Release-bound viewer generators. Historical implementations remain immutable."""

import hashlib
from functools import lru_cache
from pathlib import Path
from typing import Any

from opengeo_api import project_module_v1, project_module_v2
from opengeo_api.rendering import RenderConflict

CURRENT_VIEWER_VERSION = 2


@lru_cache(maxsize=2)
def viewer_version(version: int) -> dict[str, Any]:
    if type(version) is not int or version not in {1, 2}:
        raise RenderConflict("artifact_viewer_version_unavailable")
    module = project_module_v1 if version == 1 else project_module_v2
    filename = module.__file__
    if filename is None:
        raise RenderConflict("artifact_viewer_runtime_unavailable")
    return {"version": version, "sha256": hashlib.sha256(Path(filename).read_bytes()).hexdigest()}


def release_viewer(record: dict[str, Any]) -> Any:
    # Older response adapters carry no pin. They can only select the frozen v1;
    # a missing/unknown pin must never opt an old release into the current code.
    version = record.get("viewer_version", 1)
    pin = viewer_version(version)
    expected = record.get("viewer_runtime_sha256", pin["sha256"] if version == 1 else None)
    if expected != pin["sha256"]:
        raise RenderConflict("artifact_viewer_runtime_mismatch")
    return project_module_v1 if version == 1 else project_module_v2
