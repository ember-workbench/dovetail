"""The notification endpoints of ADR 0012, as Django views."""

from __future__ import annotations

from django.http import HttpRequest, HttpResponse
from dovetail_sync import protocol
from dovetail_sync.server import handle_notifications

import dovetail_django

__all__ = ["notifications"]


async def notifications(request: HttpRequest, path: str = "") -> HttpResponse:
    """`GET notifications/` (a page) and `POST notifications/read-all`.

    The user comes from the header `Authorization: Bearer <token>` and the hook AUTHENTICATE.
    """
    status, body = await handle_notifications(
        dovetail_django.server(),
        request.method or "GET",
        path,
        request.GET.dict(),
        request.headers.get("Authorization"),
    )
    return HttpResponse(protocol.encode(body), status=status, content_type="application/vnd.api+json")


# The token comes in a header, not in a cookie, so a page of another site cannot send it. The
# attribute works for an async view on each Django version (`csrf_exempt` does from 5.0).
setattr(notifications, "csrf_exempt", True)
