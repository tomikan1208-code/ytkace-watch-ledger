#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/.."
bin="$(mktemp)"
trap 'rm -f "$bin"' EXIT
c++ -std=c++11 -Wall -Wextra -Werror -O2 tests/watch_math.cpp -o "$bin"
"$bin"
c++ -std=c++11 -Wall -Wextra -Werror -O2 tests/retention_policy.cpp -o "$bin"
"$bin"
python3 -m unittest discover -s tests -p 'test_*.py'

node --test tests/timeline.test.mjs tests/app-shell.test.mjs
