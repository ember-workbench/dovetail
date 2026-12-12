from django.urls import include, path

urlpatterns = [path("dovetail/", include("dovetail_django.urls"))]
