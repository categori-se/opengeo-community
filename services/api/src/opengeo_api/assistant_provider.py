"""Small server-only OpenAI Responses transport;no implicit retries or fallback."""

import asyncio
import json
from dataclasses import dataclass
from typing import Any, Protocol, cast

import httpx2

from opengeo_api.assistant_contracts import MAX_INPUT_BYTES, MAX_PROVIDER_BYTES, ConnectionSettings

OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses"


class AssistantError(RuntimeError):
    def __init__(self, code: str, status: int = 502, usage: dict[str, int] | None = None) -> None:
        self.code, self.status, self.usage = code, status, usage
        super().__init__(code)


@dataclass(frozen=True)
class ProviderReply:
    output: list[dict[str, Any]]
    model: str
    response_id: str
    input_tokens: int
    output_tokens: int


class ProviderTransport(Protocol):
    async def __call__(
        self, key: str, payload: dict[str, Any], deadline_seconds: float
    ) -> dict[str, Any]: ...


async def openai_request(
    key: str, payload: dict[str, Any], deadline_seconds: float
) -> dict[str, Any]:
    async with (
        httpx2.AsyncClient(
            timeout=deadline_seconds, follow_redirects=False, trust_env=False
        ) as client,
        client.stream(
            "POST",
            OPENAI_RESPONSES_URL,
            headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
            json=payload,
        ) as response,
    ):
        if response.status_code == 429:
            raise AssistantError("ai_provider_quota_or_rate_limit", 429)
        if response.status_code in (401, 403):
            raise AssistantError("ai_provider_credentials_rejected", 503)
        if response.status_code != 200:
            raise AssistantError("ai_provider_request_rejected")
        if (
            response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
            != "application/json"
        ):
            raise AssistantError("ai_provider_response_invalid")
        body = bytearray()
        async for chunk in response.aiter_bytes():
            body.extend(chunk)
            if len(body) > MAX_PROVIDER_BYTES:
                raise AssistantError("ai_provider_response_too_large")
        try:
            value = json.loads(body)
        except (ValueError, UnicodeError):
            raise AssistantError("ai_provider_response_invalid") from None
        if not isinstance(value, dict):
            raise AssistantError("ai_provider_response_invalid")
        return value


class OpenAIProvider:
    def __init__(self, transport: ProviderTransport = openai_request) -> None:
        self.transport = transport

    async def respond(
        self,
        settings: ConnectionSettings,
        key: str,
        *,
        instructions: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        deadline_seconds: float,
    ) -> ProviderReply:
        if not settings.enabled:
            raise AssistantError("ai_connection_disabled", 409)
        payload: dict[str, Any] = {
            "model": settings.model,
            "instructions": instructions,
            "input": messages,
            "tools": tools,
            "tool_choice": "required",
            "parallel_tool_calls": False,
            "store": False,
            "include": ["reasoning.encrypted_content"],
            "max_output_tokens": settings.limits.max_output_tokens,
        }
        if settings.reasoning_effort is not None:
            payload["reasoning"] = {"effort": settings.reasoning_effort}
        if len(json.dumps(payload, ensure_ascii=False).encode()) > MAX_INPUT_BYTES:
            raise AssistantError("ai_context_too_large", 413)
        try:
            async with asyncio.timeout(deadline_seconds):
                value = await self.transport(key, payload, deadline_seconds)
        except (TimeoutError, httpx2.TimeoutException):
            # A timeout can still be billed. The durable run must not auto-retry.
            raise AssistantError("ai_provider_outcome_uncertain", 504) from None
        except AssistantError:
            raise
        except Exception:
            # Provider/transport exception text can contain headers or prompt text.
            raise AssistantError("ai_provider_transport_unavailable", 503) from None
        output, usage = value.get("output"), value.get("usage")
        counts = (
            [usage.get("input_tokens"), usage.get("output_tokens")]
            if isinstance(usage, dict)
            else []
        )
        checked_usage: dict[str, int] | None = (
            {"input_tokens": cast(int, counts[0]), "output_tokens": cast(int, counts[1])}
            if len(counts) == 2 and all(type(n) is int and n >= 0 for n in counts)
            else None
        )
        if value.get("status") != "completed":
            raise AssistantError("ai_provider_refused_or_incomplete", usage=checked_usage)
        if (
            not isinstance(output, list)
            or not output
            or len(output) > 16
            or not isinstance(usage, dict)
        ):
            raise AssistantError("ai_provider_response_invalid", usage=checked_usage)
        if any(not isinstance(item, dict) for item in output):
            raise AssistantError("ai_provider_response_invalid", usage=checked_usage)
        if any(item.get("type") not in ("reasoning", "function_call") for item in output):
            raise AssistantError("ai_provider_response_invalid", usage=checked_usage)
        if not any(item.get("type") == "function_call" for item in output):
            raise AssistantError("ai_provider_response_invalid", usage=checked_usage)
        if checked_usage is None:
            raise AssistantError("ai_provider_usage_invalid")
        model, response_id = value.get("model"), value.get("id")
        if (
            not isinstance(model, str)
            or len(model) > 200
            or not isinstance(response_id, str)
            or len(response_id) > 200
        ):
            raise AssistantError("ai_provider_response_invalid", usage=checked_usage)
        return ProviderReply(
            output,
            model,
            response_id,
            checked_usage["input_tokens"],
            checked_usage["output_tokens"],
        )
