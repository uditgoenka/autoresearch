# Project Changelog

All notable changes to the autoresearch project are documented here.

## v2.3.1 — A Script Keeps the Score (2026-12-29)

**Theme:** Move the bookkeeping of the metric loop from the agent to a script, so that a stopped run can continue and every result has a record.

The tests prove how the script behaves. Its effect on real model runs is not measured, so this release makes no claim of better results than v2.3.02.

### Added
- `scripts/scorekeeper.cjs`, the scorekeeper. It runs Verify and Guard, compares with the best result so far, repeats a noisy win two more times, keeps the commit or undoes it with a new commit that reverses it, and writes one record for each attempt. It does not reset or clean the working tree, so uncommitted work of the user stays.
- The files that make the score are locked by their content, and an attempt that changes them is undone. `Scorer:` adds files that Verify and Guard do not name. This stops mistakes, not a determined cheat.
- `/autoresearch --resume [folder]` continues a stopped run. It finishes an attempt that was cut off and screens the saved commands again. It refuses a saved record that names a folder or scorer file outside the repo, or a commit that is not a full hash. A results table from an older version works when Verify and Guard are given again.
- `Time-Limit:` stops the loop after a set amount of active time.
- `Final-Check:` is a second metric that runs only before and after the loop. The summary says if it improved too.
- Each run folder has a local `progress.html` page with a chart and all attempts. It loads nothing from the internet.
- A small benchmark in `benchmarks/` for maintainers. It is not part of the plugin.

### Changed
- The last line of Verify must hold exactly one number. Before, the agent picked the number from the output. The examples in the README and the guides now print one number.
- Fork-and-flush branches use the same script and the same rules.

### Known limits
- The script needs Node.js and bash. Without them the agent follows the same rules by hand, and `--resume`, `Time-Limit`, `Final-Check` and the progress page are not available.
- The safety screen refuses some harmless commands, such as `bash bench.sh | awk '{print $4}'` and commands with `$VAR` or `$(...)`. The agent must rewrite the command in the open or ask the user, never hide it in a script.

## v2.3.02 — Reliable Hooks and Honest Wins (2026-12-29)

**Theme:** Make the hooks safer, stop the main loop from keeping wins that are only noise, and make several command flags do what they say.

### Added
- The main loop runs Verify 3 times at the baseline to measure noise, and keeps a change only when its gain is larger (#143). Fork rounds follow the same rule.
- Seeded property and fuzz checks (`tests/test-properties.sh`, #142) and prompt checks (`tests/test-prompts.sh`, #143) run in CI and in `release.sh`. The Pi property checks also run on Windows (#144).

### Changed
- `scout-block` follows `cd`, `pushd` and `popd`, so a path is checked in the folder the shell is really in (#142). A `cd` inside `( )`, `sh -c`, a pipeline or a background job stays there. It can now block a read it missed before, such as `cd dist && cat app.js`.
- `scout-block` no longer blocks `*.log` files by default (#142). Add `*.log` to `.ckignore` to block them again.
- The loop and its fork branches must not edit the Verify or Guard commands or the files they use (#143). Guard gets the same safety screen as Verify.
- `/autoresearch:learn` check mode is read-only (#145).

### Fixed
- Hook session state is written in one step, so a second hook cannot read a half-written file (#139, @piotrks). On Windows the save retries for up to 1 second while another process holds the file (#148). Temporary files older than a day are removed (#142).
- Hooks no longer print git errors outside a git repository (#142). The pi extension got the same fix in #140 (@frapposelli).
- The results folder and header are created before the baseline is recorded (#143).
- `/autoresearch:ship --rollback` runs before anything else and writes `handoff.json`. With `--dry-run` it changes nothing, even with `--auto` (#145).
- `/autoresearch:fix --category` and `/autoresearch:debug --severity` filter the work (#145).
- Security goals such as "OWASP audit" and "lock down the API" are routed to the harden pipeline (#145).
- The command safety screen and the goal classifier no longer lose a match when the text is still being written (#147). With unlucky timing, the screen could allow a command that it must refuse.
- The pi links in both README files open the right repository (#146, @ds1s1s1).

## v2.3.01 — Pending Verification (2026-11-28)

**Theme:** Stop the orchestrator from reporting a finished run while verification is still pending, and remove internal CI files that were committed by mistake.

### Fixed
- The orchestrator honors `pending_verify` in state (#135). While `pending_verify` is `true`, `next-hop` stays on `verify`, and `verdict` returns `BLOCKED` with `ship=no` and exit 1 instead of `CONVERGED` with `ship=yes`.
- Top-level state fields are read with typed JSON parsing. A malformed ledger or a non-boolean `pending_verify` exits 2.

### Removed
- Internal CI files that were committed by mistake (#136, #137). They were never part of the project and nothing depends on them. Ignore rules keep them from being committed again.

## v2.3.0 — pi, Muse and Fork-and-Flush (2026-10-31)

**Theme:** Support two more harnesses, escape plateaus with fresh-context branches, and close bypasses in the orchestrator command and goal gates.

### Added
- pi extension (#122, @jbanety). All 9 Claude hooks ported to pi events, fail-open and gated by the same `AR_DISABLE_*` flags. The 14 commands ship as pi prompt templates and the dispatcher as a pi skill. `subagent-context` works with the pi-subagents extension when installed. The bundle is generated by `transform.sh --pi`. New `tests/test-pi.sh` runs in release-readiness CI. Install with `install.sh --pi`.
- Muse support (#124, @zorrobyte). `transform.sh --muse` generates `.muse/skills/autoresearch` from `.claude`; `install.sh --muse` installs it (global via `MUSE_CONFIG_DIR`, `XDG_CONFIG_HOME` or the default, local via `.agents/skills`). New `tests/test-install.sh`; `release.sh` checks Muse version parity.
- Fork-and-flush rounds (#126, @philipk19238). Scheduled rounds at 33% and 66% of the budget, plus an early round after 5 iterations with no `keep`. Each round forks K fresh-context branches (default 4) from the best commit and keeps the winner. Branches are random or Advisor-guided; `Guided: R` sets the split. `orchestrate.sh verdict` returns `FORK` before `PLATEAU` while `fork_rounds_since_progress` is under 2. Flags: `--no-fork`, `Forks: K`. New reference `references/fork-and-flush.md`.
- Behavior-preserving optimization reference (#114, @64andrewwalker). Separates the working search metric from final acceptance and asks for independent guards, held-out confirmation, comparable provenance, resource limits and rollback. Routed from the skill router, the classic loop and the plan command.

### Changed
- `state-plateau.json` test fixture records 2 spent fork rounds so it still answers `PLATEAU`; new fixtures cover 0 and 1 rounds.

### Fixed
- Orchestrator goal classification matches keywords at a word start ("prefix" is not "fix", "address" is not "add"). debug, hotfix, bugfix and rebuild still match.
- A metric target of 0 is detected numerically.
- `screen-cmd` refuses `curl`/`wget` piped through `sudo`, `env` and similar launchers into an interpreter, process substitution (`bash <(curl ...)`), and `sh -c "$(curl ...)"` / `eval "$(curl ...)"`.
- `screen-cmd` checks every database URL in a command, not only the first.
- `screen-cmd` catches abbreviated `rm` long options.
- pi extension: ignore patterns treat regex characters literally and keep bracket classes; `rm` long-option prefixes are blocked; Windows toast quotes are escaped.

## v2.2.3 — Session-Scoped Guards (2026-10-31)

**Theme:** Stop guard hooks from blocking sessions that are not running autoresearch, and cut the per-turn token cost.

### Changed
- `scout-block`, `dangerous-cmd-block`, `simplify-gate` and `dev-rules-reminder` run only during an active autoresearch run (#125, #123). A run is active after `/autoresearch` is typed, when the model loads the autoresearch skill (new `run-marker.cjs` hook on the `Skill` matcher), or while a results TSV was written in the last 30 minutes. `privacy-block` stays global.
- The run flag survives compact and resume.
- Subcommand files set `disable-model-invocation: true`, so they drop out of the per-turn skill listing (about 718 tokens per turn). `SKILL.md` routes to them instead.

### Fixed
- `git push --force-with-lease` and `--force-if-includes` are no longer blocked (#125). Plain `--force`, `-f` and `+refspec` pushes still are.
- `simplify-gate` skips untracked binary files (#119).
- The plateau helper reads history from orchestrator state (#127).

## v2.2.2 — Stabilization Release (2026-08-13)

**Theme:** Restore truthful platform support, self-contained installs, and release confidence without turning the patch into a feature drop.

### Added
- Native Windows with Git Bash is now part of the verified support contract for the hook and release-gate surfaces.
- Release preparation now documents the exact transform, parity, clean-install, and test gates that must pass before a PR is opened.
- Immutable-tag recovery is documented: failed exact-release smoke checks move to remediation instead of retagging.

### Changed
- Hook guardrails are documented as defense-in-depth checks, not a security sandbox.
- Clear sensitive-file operations now go through the host permission boundary instead of a forgeable path prefix.
- Self-contained runtime helpers and generated mirrors are treated as release artifacts, not independently maintained copies.
- Release preparation stops after PR creation; merge, tag creation, and GitHub release publishing are separate owner actions.
- The release note records contributor credit for the runtime-helper packaging work associated with the stabilization line; that credit belongs to MiaoDX.

### Fixed
- Visible redacted diagnostics replace silent hook failure on supported platforms.
- Operand-scoped remote-path handling prevents remote `ssh`, `tsh`, `scp`, and `rsync` operands from masking local inspection.
- Canonical transform, parity, clean-install smoke, and four release suites are now release gates.
- Canonical and generated version surfaces are aligned for the v2.2.2 stabilization release.


## v2.2.1 — Orchestrator Seam Hardening (2026-06-23)

**Theme:** Harden the autonomous orchestrator's deterministic seam against the failure modes an unsupervised loop can hit — under-screened destructive commands, a re-derived or corrupted "done" definition, and a change that games its own metric.

### Added
- **Two new `scripts/orchestrate.sh` subcommands** (seam now exposes eight): `validate-state` gates `orchestrator-state.json` before routing (required fields present + coarse type checks: arrays are arrays, `cycle` numeric, `predicate` non-empty) and refuses to route from a malformed ledger; `screen-state-predicate` extracts the pinned predicate from a persisted state file and re-runs it through `screen-cmd` on resume, refusing on `refuse`. Predicate extraction honors backslash-escaped quotes so a poisoned predicate cannot truncate screening at an interior `\"` and slip its destructive tail past the gate.
- **Independent verify hop.** `next-hop` recognizes a `pending_verify` flag in the ledger and routes a high-impact accepted change to a fresh `verify` hop (held-out / adversarial acceptance check, dispatched to `reason`/`predict`) before declaring `DONE` or entering the ship gate. The verify hop is advisory to convergence — it never auto-approves ship, which stays human-gated. Backward-compatible: absent or `false` `pending_verify` preserves prior routing exactly.
- **Predicate pinning + overfit guard** documented in `orchestrator-routing.md`: the derived Success predicate is written verbatim into `orchestrator-state.json` at round-0 and reused every cycle and resume so "done" is reproducible; `optimize-metric` and `build-feature` acceptance now runs on a held-out set (`holdout-verify`) separate from the `units` signal used to choose the change.

### Changed
- **`screen-cmd` destructive-command coverage** expanded beyond `rm`/`curl|sh`: now also refuses output piped to netcat (`nc`/`ncat`/`netcat`), raw block-device writes (`of=`/redirect into `/dev/sd*`,`/dev/nvme*`,`/dev/mmcblk*`,`/dev/md*`,`/dev/dm-*`,`/dev/mapper/*`,…), filesystem format (`mkfs`/`mke2fs`), `find … -delete`, `shred`, `truncate` to zero (`-s 0`/`--size=0`), recursive `chmod` to a zero mode (`000`/`00`/`0`), and curl/wget routed through `xargs` into an interpreter. Path-qualified invocations (`/sbin/mkfs.ext4`, `/usr/bin/find`, `/bin/chmod`) are caught with the same optional-path-prefix anchor used by the `rm`/`shred` matchers. Known-good commands (parser pipes, normal `find`, non-recursive `chmod`, leading-zero modes like `0755`, non-zero `truncate`, redirect to `/dev/null`) still pass.
- Version 2.2.0 → 2.2.1 across all 3 plugin manifests, the marketplace manifest, and 5 `SKILL.md` mirrors (command count stays 14 — these are seam/routing hardening, not new subcommands).
- `tests/test-orchestrator.sh` grew to 154 assertions covering the new destructive-command holes (path-qualified binaries, extra block-device families, alternate flag forms), the escaped-quote predicate case, `validate-state`, `screen-state-predicate`, and `next-hop` verify routing.

### Fixed
- **Hook runtime logs no longer pollute (or risk being committed into) the user's project repos.** The hook `log()` helper wrote `hook-log.jsonl` to a `process.cwd()`-relative `.claude/hooks/.logs/` — so every project running the hooks grew its own untracked log under the repo, undocumented and easy to commit. Logs now go to a global, per-project-keyed path under `~/.claude/hooks/.logs/{project}-{hash}/`, matching the global `/tmp` session-state convention the same module already used. Logging stays fail-open and write-only; the location is now documented in `guide/hooks.md`. `tests/test-hooks.sh` grew to 107 assertions, asserting the log lands in the global location and the project working tree stays clean.

## v2.2.0 — Autonomous Goal-directed Orchestrator (2026-06-20)

**Theme:** Bare `/autoresearch` becomes a complete autonomous orchestrator — state a plain-language goal and it self-selects the subcommands, flags, and iteration counts needed to reach it, the way `/ck:cook` orchestrates implementation.

### Added
- **Orchestrator mode on bare `/autoresearch`** — classifies a free-form goal, derives a concrete success predicate (exact command + expected output), confirms once, then loops the right subcommands until the predicate holds
  - **Dispatch:** `Metric:`/`Verify:` present → classic metric loop (unchanged); free-form goal → orchestrator; nothing → setup wizard; `--classic`/`--auto` force the mode; mode printed in a banner
  - **9 goal archetypes** in two modes — *Orchestration loop* (ship-ready, optimize-metric, fix-broken, harden, build-feature, explore) loops until a mechanical predicate is met; *Single-pass dispatch* (document, what-to-build, decide-design) routes once to learn / improve / reason and self-terminates
  - **Bounded termination:** plateau detection (5 cycles no net progress) + hard ceiling (50, override `--max-cycles N`); repeated unknown-units cycles route to `BLOCKED`, never counted as progress
  - **Safety:** never auto-approves ship/deploy/push; every derived command is safety-screened (and re-screened on resume from persisted state); data-migration stays behind the anchored DB-URL allowlist reused from regression
  - `orchestrator-state.json` tracks goal, archetype, predicate, units-remaining history, per-hop outcomes; each hop's `handoff.json` is folded in unchanged
- `scripts/orchestrate.sh` — deterministic routing seam exposing `classify`, `next-hop`, `units`, `plateau`, `screen-cmd`, `verdict` (mirrors the `scripts/score-regression.sh` pattern)
- `tests/test-orchestrator.sh` (97 assertions) + fixtures under `tests/fixtures/orchestrator/`
- `.claude/skills/autoresearch/references/orchestrator-routing.md` — archetype table, preset pipelines, router decision table; new `guide/autoresearch-orchestrator.md` per-command guide

### Changed
- Bare `/autoresearch` dispatch is now mode-aware; classic Metric-loop behavior is unchanged when `Metric:`/`Verify:` are supplied
- Version 2.1.4 → 2.2.0 across all 3 plugin manifests and 5 `SKILL.md` mirrors (command count stays 14 — the orchestrator overloads the root command, it is not a new subcommand)

### Fixed
- `screen-cmd` hardened against two autonomous-loop command-screening bypasses: path-qualified `rm` (`/bin/rm`, `./rm`) and `curl`/`wget` piped to alt-shells/interpreters (zsh/dash/fish/ksh/python/perl/ruby/node/php), path-qualified or not; parser pipes (`curl | jq`/`grep`) remain allowed
- `scripts/transform.sh` — latent `:regression` colon-drift in the Codex/OpenCode adapters (the catch-all left a dangling colon); every family command now has an explicit rewrite rule in both adapter blocks

## v2.1.4 — Regression Stability Gate (2026-06-19)

**Theme:** A 14th family member — a heavy, layered regression-testing gate that proves a change is safe to push.

### Added
- `/autoresearch:regression` — stability gate that captures baseline behavior from a `git worktree` of the base ref, diffs the candidate across 8 dimensions, and emits a single STABLE / UNSTABLE verdict
  - **Classification phase** enforces the core invariant: a regression is a green→red transition only. red→red (pre-existing), absent→red (new coverage), and flake→red (flaky) are classified out, never counted. Tests matched by test-id then path.
  - **Tiered verdict:** HARD gate (`functional`, `api-contract`, `data-migration`, `integration-e2e`) — any green→red = UNSTABLE; SCORE 0–100 noise-tolerant weighted (`flakiness` .30, `performance` .30, `resource` .20, `visual-ui` .20), UNSTABLE below threshold 95
  - **4 input axes:** diff (default), repeat N×, full, matrix (opt-in)
  - **Baseline cache** keyed by full SHA (`baseline/<full-sha>/`), per-dim setup tiers; `--baseline-cache` on by default
  - **Statistical perf gate:** 7 independent-process samples/side, Mann–Whitney U, flagged only beyond `max(noise-band%, k·stdev)`; visual via pixel-ratio / SSIM ignoring anti-aliasing
  - **data-migration hard-guarded:** opt-in, forward-only by default, refuses any DB URL not matching the ephemeral/allowlisted set (`*test*`, `*ci*`, container)
  - **Hunter reproducibility gate:** bisect only for HARD dims passing 3/3 reproduction; SCORE / non-deterministic → differential root-cause
  - **`--fix` re-gate:** max 3 cycles, each must strictly shrink the blocking-set or STOP "not converging"; no HARD-gate bypass
  - Composable: `--predict`, `--reason`, `--probe`, `--debug`, `--fix/--fix-cycles`, `--evals`, `--chain`, `--max-runs`. Canonical combo `--predict --evals --fix --ship`
- `scripts/score-regression.sh` — scoring backend: `rubric` (spec quality gate) + `verdict` (TSV → STABLE/UNSTABLE, CI exit codes)
- `tests/test-regression.sh` + 10 golden TSV fixtures under `tests/fixtures/regression/`

### Changed
- Command count 13 → 14 across `marketplace.json`, `plugin.json`, all 5 `SKILL.md` routing tables, README, and COMPARISON
- Version 2.1.3 → 2.1.4

## v2.1.3 — Wiki Knowledge Base + Distribution Parity (2026-06-16)

**Theme:** A navigable knowledge base from `learn`, plus a clean, fully-synced distribution across all platforms.

### Added
- `/autoresearch:learn --mode wiki` — generates a navigable `wiki/` knowledge base instead of prescriptive `docs/`
  - `index.md`, `architecture.md` (Mermaid diagrams), per-module deep dives (`modules/`, cap 10), `glossary.md`, `onboarding.md`
  - Write-ahead `wiki-manifest.json` (gitignored) for resume-after-interruption; `--force` regenerates from scratch
  - `--modules <list>` overrides automatic module detection
  - Two-layer secrets filter — prompt instruction (extract env var names, not values) + post-generation regex scan (AWS keys, `sk-`/`ghp_` tokens, DB URIs, password assignments), non-blocking warning
  - Won't overwrite user-authored pages (skipped when `generated_by: autoresearch` frontmatter is absent)

### Changed
- Wiki examples and output-structure reference added to `guide/autoresearch-learn.md` (now 5 modes)
- All distributions regenerated from `.claude/` source via `scripts/transform.sh` (OpenCode, Codex) and synced to `claude-plugin/` (install source)

### Fixed
- Distribution parity — `claude-plugin/` install source now carries the `improve` command row (had drifted out of the distribution `SKILL.md`)
- Removed v2.1.0 wrapper-CLI leftovers that broke a fresh-clone test run (dead `bin/autoresearch` entrypoint and orphaned Python test modules)
- Aligned command count to 13 across `AGENTS.md`, `marketplace.json`, and the Codex plugin manifest
- Synced version fields across `marketplace.json` (was 2.1.0), the Codex plugin (was 2.1.0-codex.0), and both `SKILL.md` files

## v2.1.2 — Product Improvement Engine (2026-05-23)

**Theme:** Outward-looking product strategy — "what should we build next?"

### Added
- `/autoresearch:improve` — research ICP challenges, discover improvements, generate per-feature PRDs
  - 5 research categories: ICP challenges, competitor gaps, market trends, UX & experience, revenue & growth
  - Saturation-based termination (net-new < 2 for 3 consecutive non-reserved iterations)
  - Tiered ranking: ICP binary gate → Must-have / Nice-to-have / Moonshot → pairwise within Must-have
  - Conditional auto-discover when product context is zero (OR gate)
  - WebSearch triangulation with HIGH/MEDIUM/LOW confidence tags
  - Per-feature PRD generation with evidence chains, DECISION NEEDED markers, open questions
  - Terminal emitter — outputs PRDs for external tools, not autoresearch re-entry
- `CONTEXT.md` domain glossary with output types, loop shapes (+ Notes column), scoring systems, key concepts
- Upstream chain integration: `--improve` flag on probe, predict, debug, security

### Changed
- Subcommand count: 12 → 13
- SKILL.md updated with improve row
- `scripts/transform.sh` updated with improve sed rules for OpenCode + Codex
- `docs/system-architecture.md` updated with improve in directory listing
- `docs/project-overview-pdr.md` updated with improve in subcommands table
- `docs/development-roadmap.md` phases renumbered

### Design Decisions (11 locked via adversarial reasoning)
- D1: Opportunistic product context with conditional auto-discover
- D2: Structured insight schema with canonical normalization
- D3: 5 research categories with coverage guarantee
- D5: WebSearch as hypothesis generation with triangulation safeguards
- D8: Tiered ranking (not numeric scores)
- D10: 2 AskUserQuestion rounds (setup + feature selection)
- D11: Single-pass PRD with 5 guardrails

## v2.1.1 — Hook System (2026-05-22)

**Theme:** Safety, context injection, and session notifications.

### Added
- **9-hook safety system** — fires on every Claude Code session
  - `scout-block`: blocks node_modules/, .git/, __pycache__/ and other context-wasting directories (PreToolUse)
  - `privacy-block`: blocks .env, SSH keys, credentials with APPROVED: prefix override (PreToolUse)
  - `dangerous-cmd-block`: blocks force-push, rm -rf, git reset --hard (PreToolUse, regular git push allowed)
  - `iteration-context`: injects recent TSV data every 5th prompt after compaction (UserPromptSubmit)
  - `subagent-context`: gives spawned subagents ~150 tokens of loop awareness (SubagentStart)
  - `dev-rules-reminder`: re-injects plan path and code standards after compaction (UserPromptSubmit)
  - `simplify-gate`: warns at 400 LOC, blocks at 800 LOC when shipping verbs detected (UserPromptSubmit)
  - `session-init`: computes project root, branch, paths; persists session state (SessionStart)
  - `stop-notify`: terminal notification + optional webhook on session end (SessionEnd)
- **hooks.json** — auto-registers all hooks on plugin install
- **node-hook-runner.sh** — shell wrapper that silences profile noise for clean JSON output
- **lib/ar-hook-utils.cjs** — shared utilities (state management, TSV reading, logging)
- **lib/ignore.cjs** — vendored gitignore-spec pattern matcher (15KB, zero deps)
- **.ckignore** — baseline blocked patterns (gitignore syntax, customizable per project)
- **guide/hooks.md** — complete hook reference guide

### Changed
- `plugin.json` version bumped to 2.1.1
- `scripts/transform.sh` now copies hooks to `claude-plugin/hooks/`
- `.gitignore` updated with `!.claude/hooks/autoresearch/` exclusion
- `docs/system-architecture.md` updated with hook system architecture
- `CONTRIBUTING.md` updated with hook development guide

### Design Decisions
- SessionEnd event (not Stop) for notifications — Stop fires per-turn, SessionEnd fires once
- Force-push only blocking — regular `git push` allowed for `/autoresearch:ship` compatibility
- Smart Bash argument parsing — prevents false positives on string literals
- Session state via `/tmp/ar-session-{hash}.json` — hooks are subprocesses, can't share env vars
- Iteration-based throttling (every 5th) — matches loop cadence, not wall-clock time

## v2.1.0 — 2026-05-22

### Summary
Modular rebuild. Thin SKILL.md routing table replaces the 813-line monolith. Twelve self-contained command files replace the old minimal-registration + 13-reference-file pattern. Net result: ~95% token reduction per invocation (~5–8K tokens vs ~100K). New `/autoresearch:evals` subcommand added.

### Added
- `/autoresearch:evals` — one-shot analysis of any `*-results.tsv`: trends, plateaus, regressions, file hotspots, technique effectiveness, recommendations
- `--evals` flag on all looping commands — adaptive mid-loop checkpoints + final evals-summary.md
- `--evals-interval N` — override checkpoint frequency
- `# metric_direction: higher_is_better|lower_is_better` comment on TSV line 1 — enables evals auto-detection
- 3 new TSV status values: `keep (reworked)`, `hook-blocked`, `metric-error` (total: 8)
- `scripts/transform.sh` — single script generates OpenCode and Codex distributions from `.claude/` source
- `handoff.json` written by all subcommands for chain integration; `evals` reads `*-results.tsv` directly

### Changed
- `SKILL.md` reduced from 813 lines to 41 lines — routing table only, no protocol
- All 12 command files are now self-contained (94–120 lines each) — full protocol embedded, no reference file loading required for standard use
- Reference files reduced from 13 to 3: `predict-personas.md`, `reason-judge-protocol.md`, `security-checklist.md`
- Subcommand count: 11 → 12 (added evals)

### Removed
- `plugins/autoresearch/resources/autoresearch-command-spec.json` — command contracts now live in individual command files
- `scripts/sync-opencode.sh` and `scripts/sync-codex.sh` — replaced by `scripts/transform.sh`
- `plugins/autoresearch/scripts/autoresearch_cli.py` — Python wrapper CLI no longer needed
- 10 per-command workflow reference files (plan, debug, fix, security, ship, scenario, predict, learn, reason, probe workflows)

### Technical Details
- Per-invocation token cost: ~5–8K (down from ~100K in v2.0.x)
- All platform distributions generated from `.claude/` canonical source
- Codex plugin version: `2.1.0-codex.0`
- Backward compat: evals reads v2.0.03 TSV files (handles missing `timestamp` column)

## v2.0.0 — 2026-04-28

### Summary
Multi-platform GA release. Claude Code, OpenCode, and Codex all fully supported with strict YAML compliance, security-hardened scripts, and complete command metadata.

### Breaking
- Version jump from 1.10.0 to 2.0.0 — reflects multi-platform support, 11 subcommands, and maturity since v1.x

### Fixed
- SKILL.md YAML frontmatter uses folded block scalars — strict parsers (Codex CLI, PyYAML) no longer reject the description field (#69, #71)
- `scripts/sync-codex.sh` and `scripts/sync-opencode.sh` pass paths via `sys.argv` instead of shell string interpolation — eliminates script corruption when paths contain quotes (#77)
- `scripts/install.sh` `sync_dir()` validates destination path depth before `rm -rf` — rejects empty, root, or shallow paths (#78)

### Added
- `name` field to `.opencode/agents/docs-manager.md` for explicit agent registration (#74)
- `name` field to all 11 `.opencode/commands/*.md` files for schema compliance (#75)
- `allowed-tools` declaration to all Claude Code and claude-plugin command files (#76)

### Changed
- All version references unified to 2.0.0 across SKILL.md ×4, plugin.json, marketplace.json, README badge

### Contributors
- @xiaolai — NLPM audit (#79): 3 bugs + 2 security findings with PRs #74–#78
- @georgelichen — initial YAML frontmatter issue report (#69)
- @ch0udry — Codex loading error report (#71)
- @rexplx — YAML colon escape fix (#80)
- @haosenwang1018 — comprehensive YAML + sync script fix (#81)

## v1.10.0 — 2026-04-16

### Added
- `/autoresearch:probe` — adversarial multi-persona requirement interrogation engine
- probe-workflow.md reference (449 lines) — 10-phase protocol
- 8 personas: Skeptic, Edge-Case Hunter, Scope Sentinel, Ambiguity Detective, Contradiction Finder, Prior-Art Investigator, Success-Criteria Auditor, Constraint Excavator
- Mechanical saturation termination: net-new constraints below threshold for K consecutive rounds
- Output bundle: probe-spec.md, constraints.tsv, questions-asked.tsv, contradictions.md, hidden-assumptions.md, autoresearch-config.yml, summary.md, handoff.json

## v1.8.0 — 2026-03-21

### Added
- `/autoresearch:learn` — autonomous codebase documentation engine
- 4 modes: init, update, check, summarize
- Diff-based targeting for update mode: maps git changes to affected docs
- Validation-fix loop with mechanical verification (max 3 retries)
- Composite metric: `learn_score = validation%*0.5 + coverage%*0.3 + size_compliance%*0.2`

## v1.7.0 — 2026-03-18

### Added
- `/autoresearch:predict` — multi-persona swarm prediction
- 5 default personas: Architecture Reviewer, Security Analyst, Performance Engineer, Reliability Engineer, Devil's Advocate
- Adversarial debate mode (Red/Blue teams), anti-herd detection, budget enforcement
- Zero external dependencies — file-based knowledge representation

## v1.6.2 — 2026-03-10

### Added
- Expanded EXAMPLES.md, GUIDE.md, and CONTRIBUTING.md

## Previous Versions

See `docs/changelog.md` and git history for v1.3.0–v1.6.1 details.

See also: [Development Roadmap](development-roadmap.md) | [Project Overview](project-overview-pdr.md)
