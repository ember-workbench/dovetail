from django.core.asgi import get_asgi_application

from dovetail_django.asgi import application as dovetail

application = dovetail(get_asgi_application())
