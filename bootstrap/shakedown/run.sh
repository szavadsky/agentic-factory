#!/usr/bin/env bash
# Shakedown launch (README phase C): the toy goal on a fresh repository, every role on free models,
# executed from the pinned build — never from a working tree.
# Logic lives in plugins/software-factory/src/cli/commands/shakedown.ts.
# usage: run.sh [target-dir]      env: ITERATIONS (default 1), FACTORY_PIN_ROOT, RUN_CONFIG
exec bun "$(dirname "$(readlink -f "$0")")/../../plugins/software-factory/scripts/shakedown-run.ts" "$@"
