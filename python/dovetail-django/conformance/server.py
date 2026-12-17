"""Starts the Django project of the conformance suite::

uv run python conformance/server.py <port>
"""

import os
import pathlib
import sys


def main(port: int) -> None:
    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "conformance.settings")

    import django
    import uvicorn
    from django.core.management import call_command

    django.setup()
    call_command("migrate", verbosity=0)
    print(f"dovetail conformance server (Django) on {port}", file=sys.stderr)
    uvicorn.run("conformance.asgi:application", host="127.0.0.1", port=port, log_level="warning")


if __name__ == "__main__":
    main(int(sys.argv[1]))
