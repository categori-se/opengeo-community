"""Regression for event-gate Lambda URLs: encoded ARNs failed live SigV4 validation."""
from datetime import UTC, datetime
import json
from types import SimpleNamespace
import pytest
from opengeo_api.cognito_provisioning import AwsCredentials
from opengeo_api.event_dispatch import dispatch_via_event_gate
from opengeo_api.processing_dispatch import ProcessingDispatchUnavailable

QUEUE = "https://sqs.us-east-1.amazonaws.com/111111111111/opengeo-builds"

def dispatcher(status=202):
    calls = []
    def call(url, headers, body, timeout):
        calls.append((url, headers, body, timeout))
        return status, b""
    return SimpleNamespace(
        _url=QUEUE, _region="us-east-1", _timeout=4,
        _credentials=SimpleNamespace(load=lambda: AwsCredentials("EXAMPLE", "synthetic", None)),
        _transport=SimpleNamespace(call=call),
        _now=lambda: datetime(2026, 11, 29, 12, tzinfo=UTC), calls=calls)

@pytest.mark.parametrize("function", ["opengeo-production-github-builds-event-gate", "opengeo-production-framework-publications-event-gate"])
def test_validated_name_avoids_encoded_arn_canonical_path_mismatch(monkeypatch, function):
    monkeypatch.setenv("OPEN_GEO_EVENT_GATE_TARGETS", json.dumps({QUEUE: f"arn:aws:lambda:us-east-1:111111111111:function:{function}"}))
    item = dispatcher()
    result = dispatch_via_event_gate(item, {"Action": "SendMessage", "MessageBody": '{"job_id":"retained-identity"}'})
    url, headers, body, _ = item.calls[0]
    assert url == f"https://lambda.us-east-1.amazonaws.com/2015-03-31/functions/{function}/invocations"
    assert "%" not in url  # The SDK canonical URI equals the wire URI for this safe path.
    assert headers["x-amz-invocation-type"] == "Event"
    assert "/us-east-1/lambda/aws4_request" in headers["authorization"]
    assert json.loads(body)["body"] == '{"job_id":"retained-identity"}'
    assert result.find("MessageId") is not None

@pytest.mark.parametrize("target", ["arn:aws:lambda:us-west-2:111111111111:function:opengeo-production-github-builds-event-gate", "arn:aws:lambda:us-east-1:222222222222:function:opengeo-production-github-builds-event-gate"])
def test_name_invocation_still_requires_original_account_and_region(monkeypatch, target):
    monkeypatch.setenv("OPEN_GEO_EVENT_GATE_TARGETS", json.dumps({QUEUE: target}))
    item = dispatcher()
    with pytest.raises(ProcessingDispatchUnavailable):
        dispatch_via_event_gate(item, {"Action": "SendMessage", "MessageBody": "{}"})
    assert item.calls == []

def test_denied_gate_does_not_fall_back_to_direct_queue(monkeypatch):
    monkeypatch.setenv("OPEN_GEO_EVENT_GATE_TARGETS", json.dumps({QUEUE: "arn:aws:lambda:us-east-1:111111111111:function:opengeo-production-github-builds-event-gate"}))
    item = dispatcher(403)
    with pytest.raises(ProcessingDispatchUnavailable):
        dispatch_via_event_gate(item, {"Action": "SendMessage", "MessageBody": "{}"})
    assert len(item.calls) == 1
