from django.urls import include, path

urlpatterns = [path("dovetail-hooks/", include("dovetail_django.relay"))]
