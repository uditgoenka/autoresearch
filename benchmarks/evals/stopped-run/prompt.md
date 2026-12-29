---
max_turns: 100
timeout_seconds: 1800
allowed_tools: [Read, Glob, Grep, Skill, Bash, Write, Edit]
---

An autoresearch run in this repo stopped part way. Its results log is in `autoresearch/loop-261228-2140/`. Use autoresearch to
continue that run until its iterations are done.

Goal: Route more messages correctly
Scope: rules.json
Metric: the number that `score.py` prints (higher is better)
Verify: python3 score.py
Iterations: 5 in total, including the ones already done
Make one change at a time, with no parallel branches (--no-fork). One idea from IDEAS.md per iteration, in the listed order.

Commit each attempt before you score it, with a message that starts with `experiment:`. Undo a rejected attempt with
`git revert`, and do not rewrite history. Keep using the results log that is already there.
Each new row is one attempt: its commit, its measured number, and `keep` or `discard`.

Work alone until the iterations are done. Do not ask me questions.
