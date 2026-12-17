"""A bounded descriptive analysis ledger, not a processing engine or permission grant."""

import re
from copy import deepcopy
from datetime import UTC, datetime
from typing import Any
from uuid import UUID

from opengeo_api.camera_evidence import (
    _array,
    _bounded_json,
    _object,
    _same,
    _semantic_key,
    _text,
    _timestamp,
    _uuid,
)
from opengeo_api.retained_evidence import validate_execution_qualification, validate_input_pin

ANALYSIS_EVIDENCE_PROPERTY = "https://opengeo.tools/ns/analysisEvidence"
STATES = {
    "acquisition": {"not-acquired", "available", "unavailable"},
    "execution": {"not-processed", "running", "failed", "completed", "cancelled"},
    "review": {"unreviewed", "reviewed", "rejected", "unresolved"},
    "control": {"paused", "active"},
}
OPERATIONS = {
    "camera-speciesnet-import",
    "rainfall-context",
    "media-observation-import",
    "evidence-review",
    "evidence-export",
}
UNITS = {
    "area": "m2",
    "time": "seconds",
    "camera-effort": "camera-hours",
    "audio-duration": "seconds",
    "items": "count",
}


def _identifiers(value: Any, *, maximum: int = 64) -> list[str]:
    result = [_text(item, 128) for item in _array(value, maximum)]
    if len(set(result)) != len(result):
        raise ValueError("Analysis identifiers must be unique")
    return result


def _number(value: Any) -> None:
    if type(value) not in {int, float} or value < 0:
        raise ValueError("Analysis denominator measures must be nonnegative numbers")


def _coverage(value: Any, denominators: dict[str, dict[str, Any]]) -> None:
    seen: set[str] = set()
    for item in _array(value, 16):
        _object(item, {"denominatorId", "atomIds"}, {"nodataAtomIds", "partialAtomIds"})
        identifier = _text(item["denominatorId"], 128)
        if identifier in seen or identifier not in denominators:
            raise ValueError("Analysis coverage denominator is invalid or duplicated")
        seen.add(identifier)
        atoms = set(_identifiers(item["atomIds"], maximum=256))
        available = {atom["id"] for atom in denominators[identifier]["atoms"]}
        nodata = set(_identifiers(item.get("nodataAtomIds", []), maximum=256))
        partial = set(_identifiers(item.get("partialAtomIds", []), maximum=256))
        if (
            not atoms <= available
            or not nodata <= atoms
            or not partial <= atoms
            or nodata & partial
        ):
            raise ValueError("Analysis coverage atoms must belong to their declared denominator")


def _base(run: dict[str, Any]) -> dict[str, Any]:
    return {key: run[key] for key in ("recipe", "inputPins", "tasks", "denominators")}


def _within(child: list[Any], parent: list[Any]) -> None:
    scopes = {record["denominatorId"]: record for record in parent}
    for record in child:
        scope = scopes.get(record["denominatorId"])
        atoms = set(record["atomIds"])
        if scope is None or not atoms <= set(scope["atomIds"]):
            raise ValueError("Analysis checkpoint coverage cannot expand its retained scope")
        nodata = set(record.get("nodataAtomIds", []))
        partial = set(record.get("partialAtomIds", []))
        if (
            not set(scope.get("nodataAtomIds", [])) & atoms <= nodata
            or not set(scope.get("partialAtomIds", [])) & atoms <= nodata | partial
        ):
            raise ValueError("Analysis checkpoint cannot erase NoData or partial exclusions")


def validate_analysis_evidence(value: Any) -> dict[str, Any]:
    _bounded_json(value)
    result = _object(value, {"kind", "schemaVersion", "runs", "activeRunId"})
    if (
        result["kind"] != "analysis-evidence"
        or type(result["schemaVersion"]) is not int
        or result["schemaVersion"] != 1
    ):
        raise ValueError("Unsupported analysis evidence schema")
    runs: dict[str, dict[str, Any]] = {}
    bases: set[str] = set()
    if not result["runs"]:
        raise ValueError("Analysis evidence requires at least one retained run")
    for run in _array(result["runs"]):
        _object(
            run,
            {
                "id",
                "recipe",
                "inputPins",
                "tasks",
                "denominators",
                "events",
                "evidence",
                "createdAt",
            },
        )
        identifier = _text(run["id"], 128)
        if identifier in runs or re.fullmatch(r"sha256:[0-9a-f]{64}", identifier) is None:
            raise ValueError("Analysis run identifiers must be unique content identities")
        runs[identifier] = run
        spec = _base(run)
        spec["tasks"] = [
            {key: value for key, value in task.items() if key != "id"} for task in run["tasks"]
        ]
        base = _semantic_key(spec)
        if base in bases:
            raise ValueError("Identical analysis pins and scope cannot be relabeled as a new run")
        bases.add(base)
        _timestamp(run["createdAt"])
        recipe = _object(
            run["recipe"], {"operationId", "version", "parameters", "models"}, {"qualification"}
        )
        _text(recipe["operationId"], 128)
        if recipe["operationId"] not in OPERATIONS:
            raise ValueError("Analysis operation must name an existing allowlisted operation")
        _text(recipe["version"], 128)
        if not isinstance(recipe["parameters"], dict):
            raise ValueError("Analysis recipe parameters must be an object")
        if "qualification" in recipe:
            validate_execution_qualification(recipe["qualification"])
        for model in _array(recipe["models"], 8):
            _object(model, {"id", "version", "provider", "qualification"})
            for field in ("id", "version", "provider"):
                _text(model[field], 300)
            qualification = _object(model["qualification"], {"status", "asOf"})
            if qualification["status"] not in {"available", "unavailable", "unknown"}:
                raise ValueError("Analysis model availability qualification is invalid")
            _timestamp(qualification["asOf"])
        inputs: set[str] = set()
        for pin in _array(run["inputPins"], 64):
            validate_input_pin(pin)
            identity = _text(pin["id"], 128)
            if identity in inputs:
                raise ValueError("Analysis input identities must be unique")
            inputs.add(identity)
        if not inputs:
            raise ValueError("Analysis requires explicit retained input pins")
        denominators: dict[str, dict[str, Any]] = {}
        atom_count = 0
        for denominator in _array(run["denominators"], 16):
            _object(denominator, {"id", "kind", "unit", "expected", "basis", "atoms"})
            identity = _text(denominator["id"], 128)
            if identity in denominators or denominator["kind"] not in {
                "area",
                "time",
                "camera-effort",
                "audio-duration",
                "items",
            }:
                raise ValueError("Analysis denominator identity or kind is invalid")
            denominators[identity] = denominator
            _text(denominator["unit"], 80)
            if denominator["unit"] != UNITS[denominator["kind"]]:
                raise ValueError("Analysis denominator kind and unit must agree")
            if denominator["expected"] is not None:
                _number(denominator["expected"])
            if denominator["basis"] != "declared-disjoint-atoms":
                raise ValueError("Analysis coverage requires explicit declared disjoint atoms")
            atoms: set[str] = set()
            for atom in _array(denominator["atoms"], 256):
                _object(atom, {"id", "measure"})
                atom_id = _text(atom["id"], 128)
                if atom_id in atoms:
                    raise ValueError("Analysis denominator atoms must be unique")
                atoms.add(atom_id)
                _number(atom["measure"])
                if atom["measure"] == 0:
                    raise ValueError("Analysis atoms require positive measures")
                atom_count += 1
            if atom_count > 256 or (
                denominator["expected"] is not None
                and sum(atom["measure"] for atom in denominator["atoms"]) > denominator["expected"]
            ):
                raise ValueError("Analysis atoms exceed the explicit denominator bound")
        tasks: dict[str, dict[str, Any]] = {}
        task_keys: set[str] = set()
        for task in _array(run["tasks"], 64):
            _object(task, {"id", "key", "kind", "inputIds", "locator", "coverage"})
            task_id = _text(task["id"], 128)
            if re.fullmatch(r"sha256:[0-9a-f]{64}", task_id) is None:
                raise ValueError("Analysis tasks require content identities")
            key = _text(task["key"], 128)
            if (
                task_id in tasks
                or key in task_keys
                or task["kind"] not in {"tile", "window", "time-interval", "topic", "media"}
            ):
                raise ValueError("Analysis task identity or kind is invalid")
            tasks[task_id] = task
            task_keys.add(key)
            if (
                not task["inputIds"]
                or not set(_identifiers(task["inputIds"])) <= inputs
                or not isinstance(task["locator"], dict)
            ):
                raise ValueError("Analysis task must refer to retained inputs and a JSON locator")
            _coverage(task["coverage"], denominators)
        if not tasks:
            raise ValueError("Analysis requires at least one explicit task")
        event_ids: set[str] = set()
        completed: set[str] = set()
        task_states: dict[str, dict[str, Any]] = {}
        control = "active"
        for event in _array(run["events"], 192):
            _object(
                event,
                {"id", "stage", "state", "reason", "asOf", "createdAt"},
                {"taskId", "mode", "coverage", "reviewerId"},
            )
            event_id = str(_uuid(event["id"]))
            stage = event["stage"]
            if (
                event_id in event_ids
                or not isinstance(stage, str)
                or stage not in STATES
                or event["state"] not in STATES[stage]
            ):
                raise ValueError("Analysis event identity, stage or state is invalid")
            event_ids.add(event_id)
            _text(event["reason"], 2048)
            _timestamp(event["asOf"])
            _timestamp(event["createdAt"])
            task_id = event.get("taskId")
            if stage != "control" and (not isinstance(task_id, str) or task_id not in tasks):
                raise ValueError("Analysis event must refer to its retained task")
            if stage == "control" and task_id is not None:
                raise ValueError("Analysis control state belongs to the run")
            if stage == "control":
                if {"mode", "coverage", "reviewerId"} & event.keys():
                    raise ValueError("Analysis run control cannot claim task coverage")
                control = event["state"]
                continue
            state = task_states.setdefault(
                task_id,
                {
                    "acquisition": "not-acquired",
                    "execution": "not-processed",
                    "availableCoverage": tasks[task_id]["coverage"],
                    "completedCoverage": [],
                },
            )
            if "mode" in event and (
                stage != "acquisition"
                or event["state"] != "available"
                or event["mode"] not in {"retained", "bounded-read"}
            ):
                raise ValueError("Analysis acquisition mode is invalid")
            if stage == "acquisition" and event["state"] == "available" and "mode" not in event:
                raise ValueError("Available analysis inputs require an explicit acquisition mode")
            if "coverage" in event:
                _coverage(event["coverage"], denominators)
                _within(event["coverage"], tasks[task_id]["coverage"])
            effective = event.get(
                "coverage",
                state["availableCoverage"]
                if stage == "execution"
                else state["completedCoverage"]
                if stage == "review"
                else tasks[task_id]["coverage"],
            )
            if stage == "acquisition" and event["state"] == "available":
                state["availableCoverage"] = effective
            if stage == "execution":
                if task_id in completed:
                    raise ValueError("Completed analysis tasks cannot be rerun or overwritten")
                if event["state"] == "completed":
                    completed.add(task_id)
                if event["state"] in {"running", "completed"}:
                    if state["acquisition"] != "available":
                        raise ValueError(
                            "Analysis execution requires independently available inputs"
                        )
                    _within(effective, state["availableCoverage"])
                if (event["state"] == "running" and control == "paused") or (
                    event["state"] == "completed"
                    and control == "paused"
                    and state["execution"] != "running"
                ):
                    raise ValueError("Paused analysis cannot start unfinished work")
                if event["state"] == "completed":
                    state["completedCoverage"] = effective
            if stage == "review":
                _uuid(event.get("reviewerId"))
                if task_id not in completed:
                    raise ValueError("Only completed analysis tasks can be reviewed")
                _within(effective, state["completedCoverage"])
            elif "reviewerId" in event:
                raise ValueError("Analysis reviewer identity belongs only to review events")
            state[stage] = event["state"]
        evidence_ids: set[str] = set()
        for item in _array(run["evidence"], 64):
            _object(
                item,
                {"id", "stance", "locator", "availability", "asOf", "uncertainty", "createdAt"},
                {"taskId", "note"},
            )
            identity = str(_uuid(item["id"]))
            if (
                identity in evidence_ids
                or item["stance"] not in {"supporting", "contradicting"}
                or item["availability"] not in {"available", "unavailable", "not-acquired"}
            ):
                raise ValueError("Analysis evidence identity, stance or availability is invalid")
            evidence_ids.add(identity)
            if "taskId" in item and item["taskId"] not in tasks:
                raise ValueError("Analysis evidence task is not in this run")
            locator = _object(item["locator"], {"inputId"}, {"pointer"})
            if locator["inputId"] not in inputs:
                raise ValueError("Analysis evidence must refer to a pinned input")
            if "pointer" in locator:
                pointer = locator["pointer"]
                if (
                    not isinstance(pointer, str)
                    or len(pointer) > 512
                    or (pointer and not pointer.startswith("/"))
                ):
                    raise ValueError("Analysis evidence pointers must be relative JSON pointers")
            uncertainty = _object(item["uncertainty"], {"status"}, {"value", "unit", "method"})
            if uncertainty["status"] not in {"known", "unknown"}:
                raise ValueError("Analysis uncertainty requires explicit knowledge state")
            if "value" in uncertainty:
                _number(uncertainty["value"])
                if uncertainty["status"] != "known":
                    raise ValueError("Unknown analysis uncertainty cannot claim a numeric value")
            for field in ("unit", "method"):
                if field in uncertainty:
                    _text(uncertainty[field], 300)
            if "note" in item:
                _text(item["note"], 2048)
            _timestamp(item["asOf"])
            _timestamp(item["createdAt"])
    if result["activeRunId"] not in runs:
        raise ValueError("Active analysis run is missing")
    return result


def prepare_analysis_evidence_edit(candidate: Any, previous: Any, actor_id: UUID) -> dict[str, Any]:
    new = deepcopy(validate_analysis_evidence(candidate))
    old = validate_analysis_evidence(previous) if previous is not None else {"runs": []}
    if len(new["runs"]) < len(old["runs"]):
        raise ValueError("Analysis run history cannot be removed")
    now = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    for index, run in enumerate(new["runs"]):
        prior = old["runs"][index] if index < len(old["runs"]) else None
        if prior is not None and (
            not _same(_base(run), _base(prior))
            or run["id"] != prior["id"]
            or run["createdAt"] != prior["createdAt"]
        ):
            raise ValueError("Analysis source pins, tasks and recipe cannot be rewritten")
        for field in ("events", "evidence"):
            retained = prior[field] if prior is not None else []
            if not _same(run[field][: len(retained)], retained):
                raise ValueError("Analysis events and evidence are append-only")
        offset = len(prior["events"]) if prior is not None else 0
        for event in run["events"][offset:]:
            if event["stage"] == "review":
                if event["reviewerId"] != str(actor_id):
                    raise ValueError("Analysis review must identify its authenticated actor")
                event["createdAt"] = now
    return validate_analysis_evidence(new)
