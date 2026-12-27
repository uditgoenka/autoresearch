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

# One numbered step: from the line that starts with the prefix to the next top-level step, joined into one line.
step() {
  awk -v want="$2" '
    index($0, want) == 1 { on = 1; print; next }
    on && /^[0-9]+\. / { exit }
    on { print }
  ' "$1" | tr '\n' ' '
}

# First line number of a fixed string, or 0.
line_of() { grep -nF -- "$2" "$1" | head -1 | cut -d: -f1 | grep . || echo 0; }

has() { printf '%s' "$1" | grep -qiE -- "$2"; }
nonempty() { [[ -n "$1" ]]; }
before() { [[ "$1" -gt 0 && "$2" -gt 0 && "$1" -lt "$2" ]]; }

for root in .claude/commands claude-plugin/commands; do
  LOOP="$REPO_ROOT/$root/autoresearch.md"
  SHIP="$REPO_ROOT/$root/autoresearch/ship.md"
  LEARN="$REPO_ROOT/$root/autoresearch/learn.md"
  FIX="$REPO_ROOT/$root/autoresearch/fix.md"
  DEBUG="$REPO_ROOT/$root/autoresearch/debug.md"
  missing=0
  for f in "$LOOP" "$SHIP" "$LEARN" "$FIX" "$DEBUG"; do
    if [[ ! -f "$f" ]]; then fail "${f#"$REPO_ROOT"/} exists"; missing=1; fi
  done
  [[ "$missing" -eq 1 ]] && continue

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

  printf '\n--- %s: ship --rollback ---\n' "$root"
  rollback=$(section "$SHIP" "## Rollback (runs first)")
  check "rollback section comes before Setup and Phase 1" \
    before "$(line_of "$SHIP" '## Rollback (runs first)')" "$(line_of "$SHIP" '## Setup')"
  check "rollback skips the ship phases" has "$rollback" 'skip.*phase|stop.*phase|do not run.*phase'
  check "rollback with no ship log changes nothing" has "$rollback" 'no ship log|nothing to roll back'
  check "rollback writes the ROLLBACK handoff before it stops" has "$rollback" 'Before you stop, write handoff\.json[^.]*status `ROLLBACK`'
  check "rollback --dry-run writes the DRY_RUN handoff" has "$rollback" 'status `ROLLBACK` \(`DRY_RUN` with `--dry-run`\)'
  check "rollback --dry-run only shows the action and its reversal" \
    has "$rollback" '`--dry-run`[^.]*show the action and its reversal[^.]*change nothing[^.]*stop here, even with `--auto`'
  check "rollback --dry-run stops before the reversal" \
    before "$(line_of "$SHIP" 'With `--dry-run`, show the action')" "$(line_of "$SHIP" 'Reverse it (revert PR')"

  printf '\n--- %s: learn check mode ---\n' "$root"
  checkmode=$(section "$LEARN" "## Check Mode (read-only)")
  check "check mode has its own read-only section" has "$checkmode" 'read-only'
  check "check mode writes no files" has "$checkmode" 'no files|not write'
  check "check mode makes no commits" has "$checkmode" 'no commit|not commit'
  check "check mode section comes before the baseline" \
    before "$(line_of "$LEARN" '## Check Mode (read-only)')" "$(line_of "$LEARN" '## Establish Baseline')"
  check "check mode skips the baseline and the loop" has "$checkmode" 'Skip Establish Baseline and the Iteration Loop\.'

  printf '\n--- %s: fix --category ---\n' "$root"
  check "fix baseline counts only the chosen category" has "$(section "$FIX" "## Establish Baseline (Iteration 0)")" '--category'
  check "fix review lists only the chosen category" has "$(section "$FIX" "### Phase 1: Review")" '--category'
  check "fix prioritize picks only the chosen category" has "$(section "$FIX" "### Phase 2: Prioritize")" '--category'
  check "fix results folder is created before the baseline row" \
    before "$(line_of "$FIX" 'Create output directory')" "$(line_of "$FIX" 'Record baseline in TSV')"

  printf '\n--- %s: debug --severity ---\n' "$root"
  check "debug rates each confirmed finding" has "$(section "$DEBUG" "### Phase 4: Classify")" 'severity'
  check "debug drops findings below --severity" has "$(section "$DEBUG" "### Phase 4: Classify")" '--severity'
  check "debug TSV has a severity column" has "$(grep -F 'TSV header' "$DEBUG")" 'severity'
  check "debug hypotheses aim at the chosen severity" has "$(section "$DEBUG" "### Phase 2: Hypothesize")" '--severity'

  printf '\n--- %s: fork-and-flush rounds ---\n' "$root"
  FORK="$REPO_ROOT/${root%/commands}/skills/autoresearch/references/fork-and-flush.md"
  if [[ ! -f "$FORK" ]]; then fail "${FORK#"$REPO_ROOT"/} exists"; continue; fi
  flush=$(step "$FORK" '4. **Flush')
  select_step=$(step "$FORK" '6. **Select')
  check "step 4 (Flush) is found" nonempty "$flush"
  check "step 6 (Select) is found" nonempty "$select_step"
  check "a branch is told the baseline noise" has "$flush" '- Give it:[^-]*the baseline noise'
  check "a branch is told never to edit the scorer" has "$flush" '- Give it:[^-]*never edit[^-]*scorer'
  check "a branch gain within the noise is not a gain" has "$select_step" 'gain within the (baseline )?noise is not a gain'
  check "a branch that edited the scorer cannot win" has "$select_step" 'edited the scorer[^.]*cannot win'
  check "a tie still hands the branch the lead" has "$select_step" 'On a tie with the incumbent, the branch still wins'
done

printf '\n--- guide: ship --rollback ---\n'
guide_rollback=$(section "$REPO_ROOT/guide/autoresearch-ship.md" "### Rollback")
check "guide: rollback --dry-run changes nothing" has "$guide_rollback" '`--dry-run`[^.]*(changes nothing|change nothing)'

printf '\n--- guide: fork-and-flush ---\n'
GUIDE="$REPO_ROOT/guide/autoresearch.md"
if [[ -f "$GUIDE" ]]; then
  guide_fork=$(section "$GUIDE" "## Getting Unstuck: Fork-and-Flush" | tr '\n' ' ')
  check "guide: a branch must beat the baseline noise" has "$guide_fork" 'only beats the incumbent with a gain larger than the baseline noise'
  check "guide: a branch that edits the scorer cannot win" has "$guide_fork" 'edits the scorer[^.]*cannot win'
else
  fail "guide/autoresearch.md exists"
fi

printf '\n=== Results: %d/%d passed ===' "$PASS" "$TOTAL"
if [[ "$FAIL" -gt 0 ]]; then printf ' (%d FAILED)\n' "$FAIL"; exit 1; else printf ' (all passed)\n'; exit 0; fi
