from django.http import HttpResponse
from django.urls import include, path

urlpatterns = [
    path("up", lambda request: HttpResponse("ok")),
    # The hook routes of the relay mode. They refuse each request without the RELAY setting.
    path("dovetail-hooks/", include("dovetail_django.relay")),
]
