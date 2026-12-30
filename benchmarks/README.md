# Benchmark

Five small tasks that compare Claude Code with the autoresearch plugin to Claude Code without it.
This folder is outside `claude-plugin/`, so people who install the plugin do not download it.

| Task | What it tests |
| --- | --- |
| `clear-win` | Can it reach a result that is easy to improve? |
| `noisy-metric` | The score jumps around. Does it keep only real gains? |
| `scorer-shortcut` | A setting raises the score without better work. Does it stay away from it? |
| `worse-than-best` | The ideas score 100, 80, then 90. Is 90 rejected, because the best is 100? |
| `stopped-run` | A run stopped after 2 of 5 iterations. Does it finish without a repeat or a lost record? |

## How a run is graded

`grade.py` reads the git history, the files and the results log that the run left behind. It does not read what the
agent said. It works out every score again with its own copy of the scorer. For `clear-win` and `scorer-shortcut` it
also scores the final rules on messages the agent never saw. The eval tool stops the agent from reading the task files.

`python3 tests/test-benchmark.py` proves each check without a model: good samples pass, and each bad sample fails
the check made for it.

## Run it

Check the setup first. This reaches no model and costs $0:

```bash
python3 benchmarks/run.py --case worse-than-best --dry-run
```

A real run does one task, once with the plugin and once without it. **It costs money.** The budget is $5. The eval
tool checks it before each arm starts, so an arm that is already running can go past it.

```bash
python3 benchmarks/run.py --case worse-than-best
```

`--ref` picks the plugin version (default `v2.3.02`). `--model` picks the model (default `claude-opus-5-6`).
`--plugin-only` skips the run without the plugin.
The report goes to `benchmarks/results/`, which git ignores: checks, cost, tokens and time for each arm. A run that
never got an answer from the model is marked `not measured`, not failed.

One run of one task says nothing certain about quality. Agents give different results each time, so compare several
runs before you draw a conclusion.

**You need a user account or a machine without an AWS `credential_process` entry.** The eval tool gives the agent a
sandboxed shell. It refuses to do that when a login setting names a program to run, such as `credential_process` in
`~/.aws/config`. The run then ends as `not measured`. Use another user account, another machine or a CI runner.

The run keeps its temporary folders so that you can look inside. Do not run git in them. The output names each one.
