"""Starts the Django project of the conformance suite on a WSGI server, with a relay in front::

    uv run python conformance/relay_server.py <port>

The WSGI server runs in a thread of this process, on its own port. The relay of
``dovetail-fastapi`` listens on ``<port>`` and sends each decision to the project.
"""

import os
import pathlib
import socketserver
import sys
import threading
import wsgiref.simple_server


class Quiet(wsgiref.simple_server.WSGIRequestHandler):
    def log_message(self, *args):
        pass


class Threads(socketserver.ThreadingMixIn, wsgiref.simple_server.WSGIServer):
    daemon_threads = True


def main(port: int) -> None:
    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
    os.environ["DOVETAIL_RELAY_URL"] = f"http://127.0.0.1:{port}"
    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "conformance.relay_settings")

    import django
    import uvicorn
    from django.core.management import call_command
    from django.core.wsgi import get_wsgi_application
    from dovetail_fastapi.relay import create_relay

    django.setup()
    call_command("migrate", verbosity=0)
    project = wsgiref.simple_server.make_server("127.0.0.1", 0, get_wsgi_application(), Threads, Quiet)
    threading.Thread(target=project.serve_forever, daemon=True).start()
    relay = create_relay(
        upstream=f"http://127.0.0.1:{project.server_port}/dovetail-hooks",
        secret="conformance",
        authenticate="upstream",
    )
    print(f"dovetail conformance relay (Django on WSGI) on {port}", file=sys.stderr)
    uvicorn.run(relay, host="127.0.0.1", port=port, log_level="warning")


if __name__ == "__main__":
    main(int(sys.argv[1]))
