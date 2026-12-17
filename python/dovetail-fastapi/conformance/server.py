"""The server of the conformance suite (packages/conformance/README.md): the fixture server of
``dovetail-sync``, as a middleware of a FastAPI app.

The global setup of the suite starts it::

    uv run python conformance/server.py <port>
"""

import pathlib
import runpy
import sys

import uvicorn
from fastapi import FastAPI

from dovetail_fastapi import DovetailMiddleware

# The same hooks as the Python server, so the two fixtures cannot differ.
fixture = pathlib.Path(__file__).resolve().parents[2] / "dovetail-sync/conformance/server.py"

app = FastAPI()
app.add_middleware(DovetailMiddleware, server=runpy.run_path(str(fixture))["server"])

if __name__ == "__main__":
    print(f"dovetail conformance server (FastAPI) on {sys.argv[1]}", file=sys.stderr)
    uvicorn.run(app, host="127.0.0.1", port=int(sys.argv[1]), log_level="warning")
