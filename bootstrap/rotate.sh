#!/usr/bin/env bash
# Rotate dogfeeding config through the pinned factory build (bootstrap/promote.sh).
# usage: rotate.sh <rotate args...>   e.g. rotate.sh render --policy P --run-config R --journal LOG.md --out out.yaml --probe
exec bun "${FACTORY_PIN_ROOT:-$HOME/.local/share/factory/pins}/current/bin/factory.ts" rotate "$@"
