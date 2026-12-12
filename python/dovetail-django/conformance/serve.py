"""Starts the conformance app with Daphne: `uv run --frozen python -m conformance.serve <port>`.

The global setup of the suite (packages/conformance/suite/django-server.ts) runs it.
"""

import os
import sys
import tempfile
from pathlib import Path

import django
from daphne.cli import CommandLineInterface
from django.core.management import call_command


def main(port: str) -> None:
    database = Path(tempfile.gettempdir()) / f"dovetail-django-conformance-{port}.sqlite3"
    database.unlink(missing_ok=True)
    os.environ["DOVETAIL_CONFORMANCE_DB"] = str(database)
    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "conformance.settings")
    django.setup()
    call_command("migrate", verbosity=0)
    print(f"dovetail conformance server on {port}", file=sys.stderr)
    CommandLineInterface().run(["-b", "127.0.0.1", "-p", port, "-v", "0", "conformance.asgi:application"])


if __name__ == "__main__":
    main(sys.argv[1])
