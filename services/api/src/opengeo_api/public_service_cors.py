"""Explicit cross-origin reads of independently published spatial services."""

import re

from starlette.middleware.cors import CORSMiddleware
from starlette.types import ASGIApp, Receive, Scope, Send

_PUBLIC_SERVICE_PATH = re.compile(
    r"^/public/organizations/[^/]+/projects/[^/]+/services/[^/]+(?:/|$)"
)


class PublicServiceCorsMiddleware:
    def __init__(self, app: ASGIApp, origins: tuple[str, ...]) -> None:
        self.app = app
        self.public_app = CORSMiddleware(
            app,
            allow_origins=list(origins),
            allow_methods=["GET", "POST"],
            allow_headers=["Content-Type"],
            expose_headers=["X-Request-ID"],
            allow_credentials=False,
            max_age=3600,
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and _PUBLIC_SERVICE_PATH.match(scope.get("path", "")):
            await self.public_app(scope, receive, send)
        else:
            await self.app(scope, receive, send)
