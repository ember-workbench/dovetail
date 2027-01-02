#!/bin/sh
set -eu

cd "$(dirname "$0")"

lint_version=2.4.0
if ! command -v golangci-lint >/dev/null 2>&1; then
  printf 'Install golangci-lint v%s. See go/README.md.\n' "$lint_version" >&2
  exit 1
fi

installed_version=$(golangci-lint version --short)
if [ "$installed_version" != "$lint_version" ]; then
  printf 'golangci-lint v%s is required. Found %s.\n' "$lint_version" "$installed_version" >&2
  exit 1
fi

go test ./...
go vet ./...
golangci-lint run
