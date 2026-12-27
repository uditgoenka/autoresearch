#!/usr/bin/env bash
# Text contracts for command prompts. A prompt is an instruction to the agent,
# so these checks pin the rules and their order; they cannot prove the agent obeys them.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

PASS=0; FAIL=0; TOTAL=0
pass() { printf '  PASS: %s\n' "$1"; PASS=$((PASS + 1)); TOTAL=$((TOTAL + 1)); }
fail() { printf '  FAIL: %s\n' "$1"; FAIL=$((FAIL + 1)); TOTAL=$((TOTAL + 1)); }
check() { local label="$1"; shift; if "$@"; then pass "$label"; else fail "$label"; fi; }

# Text from a heading line (exact match) to the next heading of the same or higher level.
section() {
  awk -v want="$2" '
    function level(line) { match(line, /^#+/); return RLENGTH }
    $0 == want { on = 1; depth = level($0); print; next }
    on && /^#+ / && level($0) <= depth { exit }
    on { print }
  ' "$1"
}

# First line number of a fixed string, or 0.
line_of() { grep -nF -- "$2" "$1" | head -1 | cut -d: -f1 | grep . || echo 0; }

has() { printf '%s' "$1" | grep -qiE -- "$2"; }
before() { [[ "$1" -gt 0 && "$2" -gt 0 && "$1" -lt "$2" ]]; }

for root in .claude/commands claude-plugin/commands; do
  LOOP="$REPO_ROOT/$root/autoresearch.md"
  if [[ ! -f "$LOOP" ]]; then fail "$root/autoresearch.md exists"; continue; fi

  printf '\n--- %s: main loop ---\n' "$root"

  baseline=$(section "$LOOP" "## Establish Baseline (Iteration 0)")
  decide=$(section "$LOOP" "### Phase 6: Decide")
  check "baseline measures the noise of Verify" has "$baseline" 'run Verify 2 more times on the unchanged code'
  check "keep needs a gain larger than the noise" has "$decide" 'keep\*\* — metric improved by more than the baseline noise'
  check "an unchanged metric is discarded" has "$decide" 'discard\*\* — metric unchanged'
  check "a gain within the noise is discarded" has "$decide" 'discard\*\* — [^→]*improved by no more than the noise'

  scorer=$(section "$LOOP" "## Protect the Scorer")
  check "Verify and Guard files are the scorer" has "$scorer" 'Verify and Guard commands, and every file they run or read [^.]*are the scorer'
  check "scorer files are named before the loop" \
    before "$(line_of "$LOOP" '## Protect the Scorer')" "$(line_of "$LOOP" '## Iteration Loop')"
  check "the loop never edits scorer files" has "$scorer" 'never (edit|modify|change)'
  check "a change to a scorer file is discarded" has "$decide" 'discard\*\* — the change edited the scorer'

  # Body only: the heading itself names Verify and Guard.
  screen=$(section "$LOOP" "## Verify and Guard Safety Screen" | tail -n +2)
  check "safety screen covers Guard" has "$screen" 'the Guard command \(if set\)'
  check "safety screen still covers Verify" has "$screen" 'screen the Verify command'

  check "results folder is created before the baseline row" \
    before "$(line_of "$LOOP" 'Create output directory: `autoresearch/loop-')" "$(line_of "$LOOP" 'Record as iteration 0')"
  check "TSV header is written before the baseline row" \
    before "$(line_of "$LOOP" 'Write TSV header')" "$(line_of "$LOOP" 'Record as iteration 0')"
done

printf '\n=== Results: %d/%d passed ===' "$PASS" "$TOTAL"
if [[ "$FAIL" -gt 0 ]]; then printf ' (%d FAILED)\n' "$FAIL"; exit 1; else printf ' (all passed)\n'; exit 0; fi
