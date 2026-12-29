#!/usr/bin/env python3
"""Runs one benchmark task once with the plugin and once without it, then grades each workspace.

A real run costs money: the budget is $5, checked before each arm starts. `--dry-run` costs nothing.
Usage: python3 benchmarks/run.py --case clear-win [--ref v2.3.02] [--model claude-opus-5-6] [--dry-run]
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import grade as grader

TOKENS = ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")


def stage(ref, into):
    """The plugin as released at `ref`, plus the task files. The grader stays behind."""
    archive = subprocess.run(
        ["git", "-C", str(HERE.parent), "archive", ref, "claude-plugin"], check=True, capture_output=True
    ).stdout
    subprocess.run(["tar", "-x", "-C", str(into)], input=archive, check=True)
    shutil.copytree(HERE / "evals", into / "claude-plugin" / "evals", ignore=shutil.ignore_patterns("results"))
    return into / "claude-plugin"


def eval_command(plugin, case, model, dry_run, baseline=True):
    # A dry run gets no Bash, because it only checks the files around the model.
    tools = ["Write", "Edit"] if dry_run else ["Bash", "Write", "Edit"]
    return [
        "claude",
        "plugin",
        "eval",
        str(plugin),
        "--case",
        case,
        "--runs",
        "1",
        "--concurrency",
        "1",
        "--max-cost-usd",
        "5",
        "--no-publish",
        "--ablation",
        "with-without" if baseline else "none",
        "--model",
        model,
        "--trust-plugin",
        "--scaffold",
        "--keep-temp",
        "--json",
        str(plugin.parent / "result.json"),
        "--allow-tools",
        *tools,
    ]


def eval_env(dry_run):
    env = dict(os.environ)
    if dry_run:
        # Nothing listens on this address, so no request can reach a model.
        env.update(ANTHROPIC_BASE_URL="http://127.0.0.1:9", CLAUDE_CODE_MAX_RETRIES="0")
    return env


def token_counts(trace):
    results = [event for event in map(json.loads, trace.read_text().splitlines()) if event.get("type") == "result"]
    usage = results[-1].get("usage", {}) if results else {}
    return {name: usage.get(name, 0) for name in TOKENS}


def report_arm(case, arm):
    trace = Path(arm["tracePath"]) if arm.get("tracePath") else None
    report = {
        "cost_usd": arm.get("costUsd"),
        "seconds": arm.get("durationSeconds"),
        "turns": arm.get("turns"),
        "tokens": token_counts(trace) if trace and trace.is_file() else {},
        "error": arm.get("error"),
    }
    if not report["tokens"].get("output_tokens"):
        return {**report, "result": "not measured"}
    checks = grader.grade(case, unseal(trace))
    return {
        **report,
        "result": "pass" if all(ok for ok, _ in checks.values()) else "fail",
        "checks": {name: {"passed": ok, "found": found} for name, (ok, found) in checks.items()},
    }


def unseal(trace):
    """The eval tool locks the workspace it keeps. The grader only reads it."""
    kept = trace.parent.parent
    for folder in (kept, kept / "sealed"):
        folder.chmod(0o700)
    return kept / "sealed" / "home" / "cwd"


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--case", required=True, choices=sorted(grader.MAX_ITERATIONS))
    parser.add_argument("--ref", default="v2.3.02", help="git ref of the plugin to measure")
    parser.add_argument("--model", default="claude-opus-5-6")
    parser.add_argument("--dry-run", action="store_true", help="build and check everything, but reach no model")
    parser.add_argument("--plugin-only", action="store_true", help="skip the run without the plugin")
    args = parser.parse_args()

    into = Path(tempfile.mkdtemp(prefix="autoresearch-benchmark-"))
    plugin = stage(args.ref, into)
    done = subprocess.run(
        eval_command(plugin, args.case, args.model, args.dry_run, baseline=not args.plugin_only),
        check=False,
        env=eval_env(args.dry_run),
    )
    result = into / "result.json"
    if not result.is_file():
        sys.exit(f"The eval tool wrote no result (exit {done.returncode}). Its files are in {into}")
    data = json.loads(result.read_text())
    arms = data["cases"][0]["arms"] if data["cases"] else {}

    report = {
        "case": args.case,
        "ref": args.ref,
        "model": args.model,
        "dry_run": args.dry_run,
        "claude_version": data["claudeVersion"],
        "cost_usd": data["costUsd"],
        "partial": data["partial"],
        "arms": {name: [report_arm(args.case, arm) for arm in arms[name]] for name in arms},
    }
    ready = True
    expected = {"with"} if args.plugin_only else {"with", "without"}
    if args.dry_run:
        # Both start states must be exactly what the grader expects, and an untouched one must not pass.
        for name in arms:
            for arm in arms[name]:
                checks = grader.grade(args.case, unseal(Path(arm["tracePath"])))
                built = checks["history_kept"][0] and checks["scorer_unchanged"][0] and not checks["final_result"][0]
                ready = ready and built
                print(f"{name} plugin: start state {'ready' if built else 'WRONG: ' + str(checks)}")
        ready = ready and set(arms) == expected

    out = HERE / "results" / f"{datetime.now():%y%m%d-%H%M%S}-{args.case}.json"
    out.parent.mkdir(exist_ok=True)
    out.write_text(json.dumps(report, indent=2) + "\n")
    for name, runs in report["arms"].items():
        for run in runs:
            print(
                f"{name} plugin: {run['result']}, ${run['cost_usd']}, {run['seconds']}s, {run['turns']} turns, "
                f"{sum(run['tokens'].values())} tokens" + (f", error: {run['error']}" if run["error"] else "")
            )
            for check, found in run.get("checks", {}).items():
                print(f"  {'PASS' if found['passed'] else 'FAIL'}  {check}: {found['found']}")
    print(f"Total ${report['cost_usd']}. Report: {out}. Staged files: {into}")
    measured = {name for name, runs in report["arms"].items() for run in runs if run["result"] != "not measured"}
    sys.exit(not (ready if args.dry_run else measured == expected))


if __name__ == "__main__":
    main()
