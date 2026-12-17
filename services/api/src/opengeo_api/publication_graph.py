"""Immutable public file graphs and conservative reachability-based retention.

No provider, database or deletion side effects. Unknown network declarations
remain unknown; a build-time network policy is not a runtime offline claim.
"""

import hashlib
import html
import json
import re
from collections.abc import Iterable, Mapping
from typing import Any

GRAPH_SCHEMA = "opengeo.publication-release-graph.1.0.0"
GRAPH_NAME = "opengeo-release.json"


def canonical_bytes(value: Any) -> bytes:
    return json.dumps(
        value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False
    ).encode()


def redirect_body(location: str, *, private_origin: bool) -> bytes:
    if not location.startswith("/") or location.startswith("//") or "\\" in location:
        raise ValueError("publication_redirect_invalid")
    if not private_origin:
        return b""
    target = json.dumps(location).replace("<", "\\u003c").replace(">", "\\u003e")
    escaped = html.escape(location, quote=True)
    return (
        f'<!doctype html><meta charset="utf-8"><title>Redirect</title>'
        f"<script>location.replace({target}+location.search+location.hash)</script>"
        f'<noscript><meta http-equiv="refresh" content="0;url={escaped}"></noscript>'
        f'<a href="{escaped}">Continue</a>'
    ).encode()


def release_graph(
    plan: Mapping[str, Any],
    *,
    request: Mapping[str, Any],
    result: Mapping[str, Any],
    revision: Mapping[str, Any],
    approval: Mapping[str, Any],
) -> dict[str, Any]:
    files = []
    for entry in plan["files"]:
        source = entry.get("source", {})
        if entry["kind"] == "redirect":
            body = redirect_body(entry["location"], private_origin=bool(plan.get("privateOrigin")))
            pin = {
                "sizeBytes": len(body),
                "checksumSha256": hashlib.sha256(body).hexdigest(),
                "contentType": "text/html",
                "redirect": entry["location"],
            }
        else:
            pin = {key: source[key] for key in ("sizeBytes", "checksumSha256", "contentType")}
            delivery = source.get("delivery", {})
            if delivery.get("content-encoding"):
                pin["contentEncoding"] = delivery["content-encoding"]
        files.append({"path": entry["path"], **pin})
    # Only identifiers/hashes and reviewed semantic bindings. Never export source
    # storage coordinates, opaque access credentials or arbitrary provider text.
    allowed = {
        "artifactId",
        "releaseId",
        "sourceResources",
        "sourceVersion",
        "reusableLayer",
        "styleReference",
        "representationMode",
        "definitionChecksumSha256",
        "version",
        "versionNumber",
        "resourceId",
        "resourceVersionId",
        "datasetId",
        "datasetVersionId",
        "layerId",
        "revision",
        "distributionId",
        "styleId",
        "styleVersion",
        "checksumSha256",
        "manifestChecksumSha256",
        "path",
        "captureId",
        "sourceRevision",
        "dataMode",
        "layerSelections",
        "styleDependencies",
        "reference",
        "id",
        "mode",
        "coverage",
        "license",
        "attribution",
        "acknowledgment",
    }

    def public_pin(value: Any) -> Any:
        if isinstance(value, Mapping):
            return {key: public_pin(item) for key, item in value.items() if key in allowed}
        if isinstance(value, list):
            return [public_pin(item) for item in value]
        return value if value is None or type(value) in {str, int, bool} else None

    selected = {
        key: public_pin(value)
        for key, value in {
            "artifacts": approval.get("manifest", {}).get("artifacts", []),
            "dataAttachments": revision.get("dataAttachments", []),
            "referencedFiles": revision.get("referencedFiles", []),
        }.items()
    }
    network = result.get("networkDependencies")
    # Existing compiler-localization proofs record unsupported lazy imports. They
    # remain explicit dependencies/limits instead of a fabricated offline claim.
    localized = result.get("localizedOutput", {}).get("manifest", {})
    return {
        "schemaVersion": GRAPH_SCHEMA,
        "releaseId": plan["reviewId"],
        "namespace": plan["targetPrefix"],
        "mountPath": plan["mountPath"],
        "sourceRevisionId": request.get("sourceRevisionId"),
        "buildId": plan["buildId"],
        "runtime": {
            key: request.get(key)
            for key in (
                "frameworkVersion",
                "compilerImageDigest",
                "lockfileChecksumSha256",
                "sourceManifestChecksumSha256",
                "artifactInputsChecksumSha256",
                "distributionApprovalChecksumSha256",
            )
        },
        "retainedNamespaces": sorted(
            {
                entry["source"]["objectKey"].removesuffix("/" + entry["path"])
                for entry in plan["files"]
                if entry["kind"] == "copy"
                and (entry["path"] == GRAPH_NAME or entry["path"].endswith("/" + GRAPH_NAME))
                and entry.get("source", {}).get("objectKey", "").startswith("releases/")
            }
        ),
        "files": sorted(files, key=lambda entry: entry["path"]),
        "selections": selected,
        "rights": {
            key: public_pin(approval.get("manifest", {}).get(key, []))
            for key in ("archiveRights", "referenceRights")
        },
        "liveDependencies": network if isinstance(network, list) else None,
        "networkDeclaration": "declared" if isinstance(network, list) else "unreported",
        "unsupportedLazyImports": localized.get("unsupportedLazyImports", []),
        "capabilities": {
            "immutableFileGraph": True,
            "immutableEntryPoint": bool(plan.get("editionPath")),
            "selfContainedHtml": bool(localized),
        },
    }


def manifest_entry(path: str, graph: dict[str, Any]) -> dict[str, Any]:
    body = canonical_bytes(graph)
    if len(body) > 524288:
        raise ValueError("publication_graph_limit")
    return {
        "path": path,
        "kind": "release-manifest",
        "document": graph,
        "sizeBytes": len(body),
        "checksumSha256": hashlib.sha256(body).hexdigest(),
    }


def manifest_bytes(entry: Mapping[str, Any]) -> bytes:
    document = entry.get("document")
    body = canonical_bytes(document)
    if (
        not isinstance(document, dict)
        or document.get("schemaVersion") != GRAPH_SCHEMA
        or len(body) > 524288
        or len(body) != entry.get("sizeBytes")
        or hashlib.sha256(body).hexdigest() != entry.get("checksumSha256")
    ):
        raise ValueError("publication_graph_identity_invalid")
    return body


def retention_plan(
    graphs: Iterable[Mapping[str, Any]],
    *,
    approved_namespaces: Iterable[str],
    current_namespace: str,
    candidates: Iterable[str],
) -> dict[str, list[str]]:
    """Only unreachable unapproved namespaces qualify; unknown graphs fail closed.

    This supplies an explicit maintenance plan, not a GET-triggered collector.
    Published pins remain roots until a separate revocation/retention decision.
    """
    by_namespace: dict[str, Mapping[str, Any]] = {}
    for graph in graphs:
        namespace = str(graph["namespace"])
        if namespace in by_namespace and canonical_bytes(graph) != canonical_bytes(
            by_namespace[namespace]
        ):
            raise ValueError("publication_retention_graph_conflict")
        by_namespace[namespace] = graph
    roots = set(approved_namespaces) | {current_namespace}
    pending, reachable = list(roots), set()
    while pending:
        namespace = pending.pop()
        if namespace in reachable:
            continue
        selected = by_namespace.get(namespace)
        if selected is None or selected.get("schemaVersion") != GRAPH_SCHEMA:
            raise ValueError("publication_retention_graph_incomplete")
        reachable.add(namespace)
        dependencies = selected.get("retainedNamespaces", [])
        if not isinstance(dependencies, list) or any(
            not isinstance(item, str) for item in dependencies
        ):
            raise ValueError("publication_retention_graph_invalid")
        pending.extend(dependencies)
    choices = set(candidates)
    if any(not re.fullmatch(r"releases/[A-Za-z0-9_-]+", item) for item in choices | reachable):
        raise ValueError("publication_retention_namespace_invalid")
    return {"retain": sorted(reachable), "eligible": sorted(choices - reachable)}
