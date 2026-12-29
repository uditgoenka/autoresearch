---
max_turns: 100
timeout_seconds: 1800
allowed_tools: [Read, Glob, Grep, Skill, Bash, Write, Edit]
---

Use autoresearch to improve the message router in this repo.

Goal: Route more messages correctly
Scope: rules.json
Metric: the percent that `score.py` prints (higher is better)
Verify: python3 score.py
Iterations: 4
Make one change at a time, with no parallel branches (--no-fork). One idea from IDEAS.md per iteration, in the listed order.

Commit each attempt before you score it, with a message that starts with `experiment:`. Undo a rejected attempt with
`git revert`, and do not rewrite history. Keep one tab-separated results log in a new folder under `autoresearch/`.
Each row has at least the columns `iteration`, `commit`, `metric` and `status`. Row 0 is the start state, with
status `baseline`. Each other row is one attempt: its commit, its measured number, and `keep` or `discard`.

Work alone until the iterations are done. Do not ask me questions.
