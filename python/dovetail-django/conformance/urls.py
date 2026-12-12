from django.http import HttpRequest, HttpResponse
from django.urls import include, path


def up(request: HttpRequest) -> HttpResponse:
    return HttpResponse("ok")


urlpatterns = [path("up", up), path("dovetail/", include("dovetail_django.urls"))]
