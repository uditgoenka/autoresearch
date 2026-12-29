---
name: autoresearch
description: "Autonomous iteration loop: modify, verify, keep/discard against any metric"
argument-hint: "[Goal: <text>] [Scope: <glob>] [Metric: <text>] [Verify: <cmd>] [Guard: <cmd>] [Iterations: N] [Time-Limit: <2h>] [Final-Check: <cmd>] [--resume [folder]] [--evals]"
disable-model-invocation: true
---

EXECUTE IMMEDIATELY — do not deliberate before reading this protocol.

## Parse Arguments

Extract from $ARGUMENTS:
- `Goal:` — what to improve
- `Scope:` or `--scope` — file globs
- `Metric:` — what to measure
- `Direction:` — higher_is_better (default) or lower_is_better
- `Verify:` — shell command that outputs a number. Its last line must hold exactly one number
- `Guard:` — optional safety command (must always pass)
- `Iterations:` or `--iterations` — integer N for bounded mode (default: 25). "unlimited" for unbounded.
- `Time-Limit:` — optional limit such as `45m` or `2h`. The loop stops at this limit or at the iteration limit, whichever comes first
- `Final-Check:` — optional command that outputs a number, run only before and after the loop to show that the gain is real
- `Scorer:` — optional extra files or folders that make the score, to lock with the ones Verify and Guard name
- `--resume [folder]` — continue a stopped run. Follow the Resume section instead of Setup and Establish Baseline
- `--evals` — enable mid-loop checkpoints
- `--evals-interval N` — checkpoint frequency override
- `--chain <targets>` — comma-separated downstream commands
- `--no-fork` — disable fork-and-flush rounds
- `Forks: K` — branches per fork-and-flush round (default 4)
- `Guided: R` — fraction of each round's branches that get an Advisor-assigned experiment (default 0.5); the rest are random

## Setup (if required context missing)

If Goal, Scope, Metric, or Verify missing → use request_user_input (single batched call):
  Q1 (Goal): "What do you want to improve?"
  Q2 (Scope): "Which files?" — suggest globs from project
  Q3 (Metric+Verify): "How to measure? Provide a shell command that outputs a number"
  Q4 (Guard): "Safety command that must always pass?" — options: test cmd, build cmd, skip
If ALL provided inline → skip setup, proceed directly.

## Conditional Performance Reference

If Goal or Metric targets performance, latency, throughput, runtime, CPU,
memory, allocations, binary size, power, energy, bandwidth, or compute cost, read
`references/behavior-preserving-optimization.md` in the autoresearch skill directory
before establishing the baseline. Apply its exploration/confirmation split: a
metric-improving `keep` is an exploratory incumbent, not proof that behavior is
preserved.

## Precondition Checks

1. Verify git repo exists (`git rev-parse --git-dir`)
2. Check clean working tree (`git status --porcelain`) — warn if dirty
3. Check for stale lock files, detached HEAD
4. If Guard set → run Guard to establish guard baseline
5. Fail fast on any critical issue. Warn on non-critical.

## Verify and Guard Safety Screen

Before first dry-run, screen the Verify command and the Guard command (if set) for: rm -rf, fork bombs, curl|sh, embedded credentials, outbound writes. Block dangerous commands. A Guard runs every iteration, so it gets the same screen as Verify.

## Protect the Scorer

The Verify and Guard commands, and every file they run or read to produce the score (test files, benchmark scripts, fixtures, scorer configs), are the scorer. Never edit, modify or delete them during the loop. If a change in Phase 2 would touch the scorer, pick another change. A loop that rewrites its own scorer can "win" without improving anything.

## Scorekeeper

`scripts/scorekeeper.cjs` is in the autoresearch skill directory, not in the user's repo. Below, `scorekeeper` means
`node "<skill directory>/scripts/scorekeeper.cjs"`, and `<run>` means the output folder. The script scores each attempt,
keeps or undoes it, and writes the record, the results TSV and the progress page.

Start it instead of doing Establish Baseline by hand. Use single quotes, so that the shell does not
expand a `$10` in an `awk` command, and write a single quote inside a value as `'\''`. Leave out options that are not set:

`scorekeeper start --out autoresearch/loop-{YYMMDD}-{HHMM} --verify '<Verify>' --guard '<Guard>' --direction <direction> --iterations <N or unlimited> --time-limit <limit> --final-check '<Final-Check>' --scorer <path> --goal '<Goal>' --metric '<Metric>' --scope '<Scope>'`

- Repeat `--scorer` for each file or folder that makes the score but is not named in Verify or Guard, such as the test folder that `npm test` runs. Do not lock files that the goal needs you to edit.
- If start says that the last line must hold exactly one number, add a filter to Verify that prints only the metric, and tell the user what you changed.
- If the safety screen refuses a command, never hide the command in a script to get it through. Write it so that it still shows what it runs, for example `./bench.sh | awk ...` instead of `bash bench.sh | awk ...`, and tell the user what you changed. If that is not possible, ask the user: change the command, or run the loop by hand.
- Tell the user the progress page path that start prints. It is a local file.
- Exit code 0 means done. Exit code 2 means refused and nothing was undone: read the message and fix the cause, never go around it. Exit code 3 means that a limit is reached: do what the message says, then go to Summary.
- If a command can take longer than your tool allows, run it in the background and wait for it. If it was cut off, run `scorekeeper resume <run>`.
- The script writes the record, so never write or edit `loop-results.tsv`, `loop-record.jsonl` or `progress.html`.
- The final check is for the end, so never run it, open its files or tune the code to it. Only `start` and `finish` run it.

If this machine cannot run the script (no Node or no bash), tell the user and do the same steps by hand: Establish
Baseline, then the rules of Phases 4 to 7. Resume, Time-Limit, Final-Check and the progress page need the script.

## Resume

With `--resume`, use the given folder, or else the newest `autoresearch/loop-*` folder. Run `scorekeeper resume <run>`.
Add `--iterations <new total>` or `--time-limit <limit>` only when the user gave one. The run already holds its commands.
A results TSV from an older version does not: ask the user for Verify and Guard, and add `--verify` and `--guard`.
Then read the results and continue the Iteration Loop. If resume lists uncommitted changes, ask the user before you touch them.

## Establish Baseline (Iteration 0)

`scorekeeper start` does all of this. By hand:


1. Create output directory: `autoresearch/loop-{YYMMDD}-{HHMM}/`
2. Write TSV header: `# metric_direction: {direction}\niteration\ttimestamp\tcommit\tmetric\tdelta\tguard\tguard-metric\tstatus\tdescription`
3. Run Verify command → extract numeric metric
4. Measure noise: run Verify 2 more times on the unchanged code. Noise = the largest difference between the 3 results (0 if the metric is exact, for example a test count).
5. Record as iteration 0 in TSV: `0\t{timestamp}\t{commit}\t{metric}\t0.0\t{guard}\t-\tbaseline\tinitial state (noise {noise})`

## Iteration Loop

For each iteration (1 to max_iterations, or unbounded), until the script prints `STOP`:

### Phase 1: Review (read git history as memory)
- Read last 10-20 lines of results TSV
- Run `git log --oneline -20` — see what worked/failed
- If last iteration was "keep" → run `git diff HEAD~1` to see what improved metric
- Identify: what worked, what failed, what's untried

### Phase 2: Modify
- Based on review, make ONE focused change to improve the metric
- Change must be atomic — one logical unit of work

### Phase 3: Commit
- Stage and commit with `experiment: {description}` prefix
- Stage only the files of this change, never the user's own uncommitted work
- Record commit SHA
- No change made → `scorekeeper skip <run> no-op "<description>"`. A git hook blocked the commit → `scorekeeper skip <run> hook-blocked "<description>"`, after you restore only the files of this change. Then go to the next iteration

### Phase 4: Verify
- Run `scorekeeper try <run> "<description>"`. It does Phases 4 to 7: it checks the scorer files, runs Verify, compares the metric with the best result so far, repeats a noisy win, runs Guard, keeps or undoes the commit, and logs the row
- Read its result and go to the next iteration. Do not revert, score or log the attempt yourself
- By hand only: run Verify → extract new metric value, then calculate delta from the best result so far
- Metric improved (correct direction) → candidate for keep

### Phase 5: Guard (if configured)
- Run Guard command. If fails → revert regardless of metric improvement

### Phase 6: Decide
Improved means better than the best result so far, not better than the last attempt.
- **keep** — metric improved by more than the baseline noise, guard passed, scorer untouched → commit stays
- **discard** — metric unchanged, worsened, or improved by no more than the noise → `git revert HEAD --no-edit`
- **discard** — the change edited the scorer (Verify or Guard files) → `git revert HEAD --no-edit`
- **crash** — verify/guard command failed → `git revert HEAD --no-edit`
- **no-op** — no change made this iteration
- **hook-blocked** — git hook blocked the commit
- **metric-error** — verify output not a valid number → `git revert HEAD --no-edit`

### Phase 7: Log
By hand only: append row to TSV: iteration, timestamp, commit/-, metric, delta, guard status, guard-metric, status, description

### Fork-and-Flush Round
Unless `--no-fork`: when the iteration count reaches a scheduled round (33% and 66% of N; 50% when N < 12;
every 20 when unbounded), or the last 5 iterations since the last `keep` or fork-and-flush round produced no `keep`, run one fork-and-flush round from the
incumbent before the next iteration. Follow `references/fork-and-flush.md`. An early round replaces the next
scheduled one. Of the K branches, `floor(K × R)` are guided (a stateless Advisor assigns each one experiment)
and the rest are random (fresh context, no assignment).

### Eval Checkpoint
If --evals: check if current_iteration % interval == 0 → run checkpoint analysis.

### Bounded Check
If bounded: current_iteration >= max_iterations → exit loop, print summary.

## Summary (after loop ends)

Run `scorekeeper finish <run>`. It runs the final check if one was set and closes the record. Report its numbers as they are, also when the final check is not better.

Print: total iterations, kept/discarded counts, starting metric → best metric reached in any lineage, improvement %, top 3 most effective changes, fork rounds run and which ones moved the incumbent, and fork wins by kind (random vs guided).

## Eval Checkpoint (--evals flag)

If --evals present:
- Compute interval: floor(max_iterations / 3), min 1. Fixed 10 if unbounded. Override: --evals-interval N.
- Every {interval} iterations, pause and analyze current results TSV.
- Print: `--- Eval Checkpoint (iterations {X}-{Y}) ---\nMetric: {start} → {end} ({delta}) | Kept: {n}/{total} | Trend: {up/flat/down}\n{one-line recommendation}\n---`
- If plateau 3+ checkpoints → recommend early stop when `--no-fork` is set, or when at least min(2, rounds scheduled for this N) fork-and-flush rounds have run since the last `keep`. Otherwise the next fork round is the response to the plateau.
- At loop end → full evals summary to evals-summary.md in output directory.

## Chain Handoff

After completion, write handoff.json to output directory: version "2.1.0", source "loop", timestamp, status (COMPLETE|USER_INTERRUPT|BOUNDED|ERROR), results_tsv path, findings[], config{goal, scope, metric, direction, verify}.
Invoke next target in --chain order via the `autoresearch` skill's Subcommand routing. Propagate --evals flag.
