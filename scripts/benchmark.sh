#!/bin/sh
set -eu

image=${WDW_BENCH_NAME:-whodidwhat-engine-test}
docker build --target engine-test -t "$image" -f apps/worker/Dockerfile . >&2
exec docker run --rm --name "$image-$$" "$image" node /repo/scripts/benchmark/run.mjs "$@"
