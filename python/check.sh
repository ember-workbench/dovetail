#!/bin/sh
# The checks of the Python packages: the linter, the formatter, the tests, and the conformance
# suite against the Python server, the Django project and the FastAPI app. Run it from the root
# of the repo, with Node 24 and `uv` on the PATH:
#
#   sh python/check.sh
set -eu

# The virtual environments are out of the tree, because Prettier reads each file of the repo.
# packages/conformance/suite/python/server.ts uses the same folders.
cache="$(pwd)/node_modules/.cache/dovetail-python"

for package in dovetail-sync dovetail-django dovetail-fastapi; do
  echo "== python: $package"
  (
    cd "python/$package"
    export UV_PROJECT_ENVIRONMENT="$cache/$package/venv"
    uv run --frozen ruff check .
    uv run --frozen ruff format --check .
    uv run --frozen pytest -q
  )
done

echo "== python: conformance"
pnpm exec vitest run --config packages/conformance/suite/python/vitest.config.ts
