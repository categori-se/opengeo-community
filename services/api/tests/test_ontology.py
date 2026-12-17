from copy import deepcopy

import pytest

from opengeo_api.canonical_resources import projection_document
from opengeo_api.ontology import (
    ATTRIBUTES,
    REVIEW,
    THEME,
    USE,
    claim_fingerprint,
    prepare_reviews,
    registry,
    suggestion_reviews,
)
from opengeo_api.resource_knowledge import empty_knowledge, validate_knowledge


def suggestion():
    return {
        "subject": "resource",
        "property": THEME,
        "value": {"conceptId": "biodiversity.habitats", "vocabularyVersion": "draft-2026-12-14"},
        "provenance": "machine_inferred",
        "evidence": ["urn:evidence:1"],
    }


def test_registry_keeps_general_entities_and_all_supplied_concept_ids():
    r = registry()
    assert len([c for c in r["concepts"] if c["kind"] == "theme"]) == 58
    assert len([c for c in r["concepts"] if c["kind"] == "potential_use"]) == 9
    assert len({c["uri"] for c in r["concepts"]}) == 67
    assert all(c["definition"] and c["scopeNote"] and c["labels"]["en"] for c in r["concepts"])
    for prop in r["properties"]:
        reference = prop["valueSchema"].get("$ref")
        if reference:
            assert reference.split("/")[-1] in r["$defs"]
        assert "provenanceConstraints" in prop


def test_narrow_topic_search_includes_its_broader_labels_without_asserting_another_topic():
    document = empty_knowledge()
    item = {**suggestion(), "provenance": "curator_asserted"}
    document["metadata"]["curated"].append(item)
    projected, words = projection_document(document)
    assert "Biodiversity and habitats" in words
    assert "Biodiversity and habitats" in projected["reviewedText"]
    assert len(projected["claims"]) == 1
    assert projected["claims"][0]["conceptUri"] == "urn:opengeo:es-theme:biodiversity.habitats"


def test_rejection_survives_model_run_changes_without_erasing_evidence():
    document = empty_knowledge()
    original = suggestion()
    document["metadata"]["inferred"].append(original)
    fingerprint = claim_fingerprint(original)
    document["metadata"]["curated"].append(
        {
            "subject": "resource",
            "property": REVIEW,
            "value": {
                "decision": "rejected",
                "claimFingerprint": fingerprint,
                "evidenceRevision": "1",
            },
            "provenance": "curator_asserted",
        }
    )
    document = validate_knowledge(document)
    document["metadata"]["inferred"][0].update(agent="new-run", timestamp="2026-12-15T12:00:00Z")
    assert projection_document(document)[0]["claims"] == []
    assert document["metadata"]["inferred"][0]["evidence"] == ["urn:evidence:1"]
    document["metadata"]["inferred"][0]["evidence"] = ["urn:evidence:2"]
    assert len(projection_document(document)[0]["claims"]) == 1


def test_acceptance_stamps_actual_curator_and_does_not_promote_model_confidence():
    previous = empty_knowledge()
    previous["metadata"]["inferred"].append({**suggestion(), "confidence": 0.8})
    candidate = deepcopy(previous)
    candidate["metadata"]["curated"].append(
        {
            "subject": "resource",
            "property": REVIEW,
            "provenance": "curator_asserted",
            "agent": "forged-actor",
            "value": {
                "decision": "accepted",
                "claimFingerprint": claim_fingerprint(suggestion()),
                "evidenceRevision": "1",
            },
        }
    )
    result = validate_knowledge(prepare_reviews(candidate, previous, "authenticated-curator"))
    assert len(result["metadata"]["inferred"]) == 1
    assert result["metadata"]["inferred"][0]["confidence"] == 0.8
    assert result["metadata"]["curated"][0]["agent"] == "authenticated-curator"
    assert result["metadata"]["curated"][1]["method"] == "curator_review"
    assert "confidence" not in result["metadata"]["curated"][1]
    assert suggestion_reviews(result) == [{"index": 0, "decision": "accepted"}]


@pytest.mark.parametrize(
    "change",
    [
        lambda a: a["value"].update(conceptId="invented"),
        lambda a: a["value"].update(vocabularyVersion="unknown"),
        lambda a: a["value"].update(reviewStatus="verified"),
        lambda a: a.update(property=USE),
    ],
)
def test_typed_topics_reject_unknown_or_wrong_kind_values(change):
    document = empty_knowledge()
    item = suggestion()
    change(item)
    document["metadata"]["inferred"].append(item)
    with pytest.raises(ValueError):
        validate_knowledge(document)


def test_attribute_profile_preserves_identifiers_unknowns_and_separate_authority():
    document = empty_knowledge()
    profile = {
        "profileVersion": "1.0.0",
        "sourceSchemaIdentity": "urn:schema:census:2020",
        "fields": [
            {
                "fieldId": "urn:field:census:code",
                "sourceName": "WARD_CODE",
                "nativeType": "text",
                "logicalType": "string",
                "definitionStatus": "source_defined",
                "roles": ["identifier", "join_key"],
                "definition": None,
                "nullSentinelDefinitions": [{"sourceValue": "000", "meaning": "not reported"}],
            }
        ],
    }
    item = {
        "subject": "resource",
        "property": ATTRIBUTES,
        "value": profile,
        "provenance": "extracted_from_documentation",
    }
    document["metadata"]["normalized"].append(item)
    assert validate_knowledge(document) == document
    invalid = deepcopy(document)
    invalid["metadata"]["normalized"][0]["value"]["fields"][0]["definitionStatus"] = "inferred"
    with pytest.raises(ValueError):
        validate_knowledge(invalid)


def test_rejection_survives_a_new_discovery_uuid_with_identical_retained_bytes():
    from hashlib import sha256

    body = '{"field":"unchanged"}'
    digest = sha256(body.encode()).hexdigest()
    old = f"urn:opengeo:discovery:10000000-0000-4000-8000-000000000001:sha256:{digest}"
    new = f"urn:opengeo:discovery:10000000-0000-4000-8000-000000000002:sha256:{digest}"
    original = {**suggestion(), "evidence": [old]}
    decision = {
        "subject": "resource",
        "property": REVIEW,
        "provenance": "curator_asserted",
        "value": {
            "decision": "rejected",
            "claimFingerprint": claim_fingerprint(original),
            "evidenceRevision": "1",
        },
        "evidence": [old],
    }
    document = empty_knowledge()
    document["metadata"]["source"] = [
        {
            "id": identifier,
            "content": body,
            "sourceUrl": "https://example.test/metadata",
            "mediaType": "application/json",
            "retrievedAt": "2026-12-15T12:00:00Z",
        }
        for identifier in (old, new)
    ]
    document["metadata"]["curated"].append(deepcopy(decision))
    document["metadata"]["inferred"].append({**original, "evidence": [new]})
    assert projection_document(document)[0]["claims"] == []
    assert suggestion_reviews(document) == [{"index": 0, "decision": "rejected"}]
    assert document["metadata"]["curated"][0] == decision
    assert document["metadata"]["inferred"][0]["evidence"] == [new]
    document["metadata"]["inferred"][0]["evidence"] = [new.replace(digest, "b" * 64)]
    assert len(projection_document(document)[0]["claims"]) == 1
    assert suggestion_reviews(document) == []


def test_new_reviews_record_the_actual_target_evidence_without_trusting_supplied_basis():
    previous = empty_knowledge()
    previous["metadata"]["inferred"] = [suggestion()]
    candidate = deepcopy(previous)
    candidate["metadata"]["curated"].append(
        {
            "subject": "resource",
            "property": REVIEW,
            "provenance": "curator_asserted",
            "evidence": ["urn:forged:evidence"],
            "value": {
                "decision": "rejected",
                "claimFingerprint": claim_fingerprint(suggestion()),
                "evidenceRevision": "1",
            },
        }
    )
    prepared = prepare_reviews(candidate, previous, "actual-actor")
    assert prepared["metadata"]["curated"][0]["evidence"] == ["urn:evidence:1"]


def test_typed_qualified_identity_preserves_edition_scope_and_does_not_claim_byte_pinning():
    from opengeo_api.identity_contracts import SourceIdentityValue
    from opengeo_api.ontology import SOURCE_IDENTITY

    value = {
        "profileVersion": "1.0.0",
        "relation": "edition_reference",
        "selector": {
            "kind": "stac_asset",
            "catalog": "https://catalog.example.test/root.json",
            "collection": "collection-001",
            "item": "tile-001",
            "asset": "visual",
            "edition": {"scheme": "urn:publisher:edition", "identifier": "001"},
        },
    }
    profile = SourceIdentityValue.model_validate(value)
    assert profile.selector.spec()[2]["edition"]["identifier"] == "001"
    assert profile.datasetVersionId is None
    candidate = empty_knowledge()
    candidate["metadata"]["curated"].append(
        {
            "subject": "resource",
            "property": SOURCE_IDENTITY,
            "provenance": "curator_asserted",
            "agent": "forged",
            "value": value,
        }
    )
    prepared = validate_knowledge(prepare_reviews(candidate, empty_knowledge(), "real-curator"))
    assert prepared["metadata"]["curated"][0]["agent"] == "real-curator"
    assert prepared["metadata"]["curated"][0]["value"]["relation"] == "edition_reference"


def test_qualified_identity_rejects_hidden_selector_credentials():
    from opengeo_api.identity_contracts import SourceIdentityValue

    with pytest.raises(ValueError, match="credential"):
        SourceIdentityValue.model_validate(
            {
                "profileVersion": "1.0.0",
                "relation": "mirror",
                "selector": {
                    "kind": "endpoint",
                    "protocol": "xyz",
                    "url": "https://tiles.example.test/{z}/{x}/{y}.png",
                    "configuration": {"headers": {"Authorization": "synthetic"}},
                },
            }
        )


def test_unknown_topics_remain_unknown_in_projection_instead_of_raising():
    document = empty_knowledge()
    document["metadata"]["normalized"].append(
        {"subject": "resource", "property": THEME, "value": None, "provenance": "unknown"}
    )
    projected, _ = projection_document(validate_knowledge(document))
    assert projected["claims"] == []
    assert document["metadata"]["normalized"][0]["value"] is None


def test_new_review_basis_detects_changed_inline_evidence_under_the_same_plain_identifier():
    previous = empty_knowledge()
    previous["metadata"]["source"] = [
        {
            "id": "urn:evidence:1",
            "content": "original bytes",
            "sourceUrl": "https://example.test/metadata",
            "mediaType": "text/plain",
            "retrievedAt": "2026-12-15T12:00:00Z",
        }
    ]
    previous["metadata"]["inferred"] = [suggestion()]
    candidate = deepcopy(previous)
    candidate["metadata"]["curated"].append(
        {
            "subject": "resource",
            "property": REVIEW,
            "provenance": "curator_asserted",
            "value": {
                "decision": "rejected",
                "claimFingerprint": claim_fingerprint(suggestion()),
                "evidenceRevision": "1",
            },
        }
    )
    saved = prepare_reviews(candidate, previous, "curator")
    assert suggestion_reviews(saved) == [{"index": 0, "decision": "rejected"}]
    saved["metadata"]["source"][0]["content"] = "changed bytes"
    assert suggestion_reviews(saved) == []
    assert len(projection_document(saved)[0]["claims"]) == 1


def test_a_declared_discovery_digest_cannot_substitute_for_actual_inline_content():
    document = empty_knowledge()
    document["metadata"]["source"] = [
        {
            "id": "urn:opengeo:discovery:10000000-0000-4000-8000-000000000001:sha256:" + "a" * 64,
            "content": "different bytes",
            "sourceUrl": "https://example.test/metadata",
            "mediaType": "text/plain",
            "retrievedAt": "2026-12-15T12:00:00Z",
        }
    ]
    with pytest.raises(ValueError, match="checksum"):
        validate_knowledge(document)
