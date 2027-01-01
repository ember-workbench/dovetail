#!/bin/sh
# The Ruby gate: RuboCop and the specs of each gem. `pnpm test:ruby` and `pnpm gate` run this
# file. It needs `bundle install` in each gem directory first.
set -eu
root="$(cd "$(dirname "$0")/.." && pwd)"
# RuboCop first, for the two gems, so one run shows each offence.
offences=0
for gem in dovetail dovetail-rails; do
  echo "== ruby/$gem: rubocop"
  (cd "$root/ruby/$gem" && bundle exec rubocop) || offences=1
done
test "$offences" = 0
for gem in dovetail dovetail-rails; do
  echo "== ruby/$gem"
  (cd "$root/ruby/$gem" && bundle exec rspec)
done
