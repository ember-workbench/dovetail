"""The notification endpoints. Include them in the URLs of the host:

```python
path("dovetail/", include("dovetail_django.urls")),
```

The inbox of `@dovetail-ts/notifications` asks for `notifications` with no slash. The list also
answers `notifications/`, so `APPEND_SLASH` does not redirect a request.
"""

from __future__ import annotations

from django.urls import path, re_path

from . import views

app_name = "dovetail"

urlpatterns = [
    re_path(r"^notifications/?$", views.notifications, {"path": ""}, name="notifications"),
    path("notifications/read-all", views.notifications, {"path": "/read-all"}, name="read-all"),
]
