#!/usr/bin/env bash
# Behaviour checks for scripts/scorekeeper.cjs, each in its own throwaway git repo.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
exec node tests/scorekeeper-cases.cjs
