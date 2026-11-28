#!/usr/bin/env bash
# Creates the shakedown target: an empty, green Bun/TypeScript repository for the toy goal (intent.md).
# It has dev dependencies on purpose: a fresh task worktree is not usable until the setup gate ran.
# Logic lives in plugins/software-factory/src/cli/commands/shakedown.ts.
# usage: make-repo.sh <dest-dir>
exec bun "$(dirname "$(readlink -f "$0")")/../../plugins/software-factory/scripts/shakedown-make-repo.ts" "$@"
