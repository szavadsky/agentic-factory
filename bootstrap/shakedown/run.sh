#!/usr/bin/env bash
# Shakedown launch (README phase C): the toy goal on a fresh repository using self.yaml
# (RUN_CONFIG overrides), executed from the pinned build — never from a working tree.
# Logic lives in plugins/software-factory/src/cli/commands/shakedown.ts.
# usage: run.sh [target-dir]      config: self.yaml (default), overridden by RUN_CONFIG; env: ITERATIONS (default 1), FACTORY_PIN_ROOT
exec bun "$(dirname "$(readlink -f "$0")")/../../plugins/software-factory/scripts/shakedown-run.ts" "$@"
