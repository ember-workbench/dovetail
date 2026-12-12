#!/bin/sh
# The Python gate: the tests of each package. `pnpm test:python` and `pnpm gate` run this file.
# It needs uv (https://docs.astral.sh/uv/). uv installs the Python of `.python-version`.
# The virtual environment of each package goes in `tmp/python/<package>/`, and pytest writes no
# cache. Prettier does not read `tmp/`, so a gate run leaves no files that `format` checks.
set -eu
root="$(cd "$(dirname "$0")/.." && pwd)"
for pkg in dovetail-sync dovetail-django; do
  echo "== python/$pkg"
  (cd "$root/python/$pkg" &&
    UV_PROJECT_ENVIRONMENT="$root/tmp/python/$pkg/.venv" uv run --frozen pytest -q -p no:cacheprovider)
done
