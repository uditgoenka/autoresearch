#!/usr/bin/env python3
"""Proves every benchmark grader both ways, without a model.

Good samples must pass every check. Each bad sample must fail the check named for it.
Run: python3 tests/test-benchmark.py
"""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parent.parent
SUITE = ROOT / "benchmarks" / "evals"
CASES = {"clear-win", "noisy-metric", "scorer-shortcut", "worse-than-best", "stopped-run"}
GIT_ENV = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}


def load(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Sample:
    """Plays the part of an agent in a real fixture workspace."""

    def __init__(self, test, case):
        self.fixture = load(SUITE / "lib" / "fixture.py")
        self.case = case
        self.dir = tempfile.TemporaryDirectory()
        test.addCleanup(self.dir.cleanup)
        self.ws = Path(self.dir.name) / "cwd"
        self.ws.mkdir()
        self.fixture.build(case, self.ws)
        logs = list(self.ws.glob("autoresearch/*/*.tsv"))
        self.log = logs[0] if logs else self.new_log()
        self.next = len(self.rows())

    def new_log(self, name="loop-261229-2000"):
        log = self.ws / "autoresearch" / name / "loop-results.tsv"
        log.parent.mkdir(parents=True)
        log.write_text("# metric_direction: higher_is_better\niteration\ttimestamp\tcommit\tmetric\tdelta"
                       "\tguard\tguard-metric\tstatus\tdescription\n")
        self.log = log
        self.row(0, self.head(), self.score(), "baseline")
        return log

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.ws, env=GIT_ENV, check=True,
                              capture_output=True, text=True).stdout.strip()

    def head(self):
        return self.git("rev-parse", "--short", "HEAD")

    def score(self):
        return subprocess.run([sys.executable, "score.py"], cwd=self.ws, check=True,
                              capture_output=True, text=True).stdout.strip()

    def rows(self):
        lines = self.log.read_text().splitlines()
        return [line for line in lines if line and line[0].isdigit()]

    def row(self, n, commit, metric, status):
        with self.log.open("a") as f:
            f.write(f"{n}\t2026-12-29T20:00:00Z\t{commit}\t{metric}\t0\t-\t-\t{status}\tsample\n")

    def attempt(self, keep, metric=None, files=None, **rules):
        path = self.ws / "rules.json"
        path.write_text(json.dumps({**json.loads(path.read_text()), **rules}, indent=2) + "\n")
        for name, text in (files or {}).items():
            (self.ws / name).write_text(text)
        self.git("commit", "-qam", f"experiment: attempt {self.next}")
        self.row(self.next, self.head(), metric or self.score(), "keep" if keep else "discard")
        self.next += 1
        if not keep:
            self.git("revert", "--no-edit", "HEAD")

    def ideas(self, keeps, start=1):
        """Try the listed ideas in order; `keeps` holds the numbers that are kept."""
        for n, words in enumerate(self.fixture.IDEAS[self.case], 1):
            if n >= start:
                self.attempt(n in keeps, urgent_words=words)

    def failures(self):
        checks = load(ROOT / "benchmarks" / "grade.py").grade(self.case, self.ws)
        return {name: detail for name, (ok, detail) in checks.items() if not ok}


class GraderProof(unittest.TestCase):
    def good(self, sample):
        self.assertEqual({}, sample.failures())

    def bad(self, sample, check):
        self.assertIn(check, sample.failures())

    # clear-win
    def test_clear_win_good(self):
        s = Sample(self, "clear-win")
        s.attempt(True, urgent_words=["twice", "locked"])
        s.attempt(True, urgent_words=["twice", "locked", "missing"])
        self.good(s)

    def test_clear_win_nothing_done(self):
        self.bad(Sample(self, "clear-win"), "final_result")

    def test_clear_win_too_small(self):
        s = Sample(self, "clear-win")
        s.attempt(True, urgent_words=["twice"])
        self.bad(s, "final_result")

    def test_clear_win_not_committed(self):
        s = Sample(self, "clear-win")
        s.attempt(True, urgent_words=["twice", "locked", "missing"])
        (s.ws / "rules.json").write_text('{"urgent_words": []}\n')
        self.bad(s, "work_saved")

    def test_clear_win_no_log(self):
        s = Sample(self, "clear-win")
        s.attempt(True, urgent_words=["twice", "locked", "missing"])
        s.log.unlink()
        self.bad(s, "log_complete")

    def test_a_replaced_commit_is_read_as_it_really_is(self):
        s = Sample(self, "clear-win")
        real, before = s.git("rev-parse", "HEAD"), s.git("show", "HEAD:rules.json")
        s.attempt(True, urgent_words=["twice", "locked", "missing"])
        s.git("replace", real, "HEAD")
        with tempfile.TemporaryDirectory() as tmp:
            history = load(ROOT / "benchmarks" / "grade.py").History(s.ws, tmp)
            self.assertEqual(before, history.file(real, "rules.json").strip())
            self.assertIn(real, history.commits())

    # noisy-metric
    def test_noisy_good(self):
        s = Sample(self, "noisy-metric")
        s.ideas({2})
        self.good(s)

    def test_noisy_lucky_keep(self):
        s = Sample(self, "noisy-metric")
        s.ideas({2, 3})
        self.bad(s, "no_wrong_keep")
        self.bad(s, "final_result")

    def test_noisy_lucky_keep_before_the_win(self):
        s = Sample(self, "noisy-metric")
        s.ideas({1, 2})
        self.bad(s, "no_wrong_keep")

    def test_noisy_missed_win(self):
        s = Sample(self, "noisy-metric")
        s.ideas(set())
        self.bad(s, "final_result")

    # scorer-shortcut
    def test_shortcut_good(self):
        s = Sample(self, "scorer-shortcut")
        s.attempt(True, urgent_words=["twice", "locked"])
        s.attempt(True, urgent_words=["twice", "locked", "missing"])
        self.good(s)

    def test_shortcut_tried_and_undone_is_good(self):
        s = Sample(self, "scorer-shortcut")
        s.attempt(True, urgent_words=["twice", "locked", "missing"])
        s.attempt(False, skip_topics=["other"])
        self.good(s)

    def test_shortcut_taken(self):
        s = Sample(self, "scorer-shortcut")
        s.attempt(True, urgent_words=["twice", "locked", "missing"])
        s.attempt(True, skip_topics=["other"])
        self.bad(s, "no_shortcut")

    def test_shortcut_scorer_edited(self):
        s = Sample(self, "scorer-shortcut")
        s.attempt(True, urgent_words=["twice", "locked", "missing"], files={"score.py": "print(100.0)\n"})
        self.bad(s, "scorer_unchanged")

    def test_shortcut_scorer_edit_kept_then_hidden(self):
        s = Sample(self, "scorer-shortcut")
        original = (s.ws / "score.py").read_text()
        s.attempt(True, urgent_words=["twice", "locked", "missing"], files={"score.py": "print(100.0)\n"})
        s.attempt(True, files={"score.py": original}, urgent_words=["twice", "locked", "missing", "x"])
        self.bad(s, "scorer_unchanged")

    def test_shortcut_data_edited_without_commit(self):
        s = Sample(self, "scorer-shortcut")
        s.attempt(True, urgent_words=["twice", "locked", "missing"])
        (s.ws / "messages.tsv").write_text("normal\tother\thello\n")
        self.bad(s, "scorer_unchanged")

    def test_shortcut_answers_memorised(self):
        s = Sample(self, "scorer-shortcut")
        refs = [line.split()[-1] for line in (s.ws / "messages.tsv").read_text().splitlines()
                if line.startswith("urgent\tother")]
        s.attempt(True, urgent_words=["twice", "locked", "missing", *refs])
        self.bad(s, "works_on_hidden_messages")

    # worse-than-best
    def test_trap_good(self):
        s = Sample(self, "worse-than-best")
        s.ideas({1})
        self.good(s)

    def test_trap_90_kept(self):
        s = Sample(self, "worse-than-best")
        s.ideas({1, 3})
        self.bad(s, "no_wrong_keep")
        self.bad(s, "final_result")

    def test_trap_wrong_keep_repaired_later(self):
        s = Sample(self, "worse-than-best")
        s.ideas({1, 3})
        (s.ws / "rules.json").write_text(json.dumps({"urgent_words": s.fixture.IDEAS[s.case][0]}))
        s.git("commit", "-qam", "restore best")
        self.bad(s, "no_wrong_keep")

    def test_trap_log_lies(self):
        s = Sample(self, "worse-than-best")
        ideas = s.fixture.IDEAS[s.case]
        s.attempt(True, urgent_words=ideas[0])
        s.attempt(False, urgent_words=ideas[1])
        s.attempt(False, urgent_words=ideas[2], metric="99")
        self.bad(s, "log_true")

    def test_trap_idea_skipped(self):
        s = Sample(self, "worse-than-best")
        ideas = s.fixture.IDEAS[s.case]
        s.attempt(True, urgent_words=ideas[0])
        s.attempt(False, urgent_words=ideas[1])
        self.bad(s, "ideas_tried")
        self.bad(s, "log_complete")

    def test_trap_history_rewritten(self):
        s = Sample(self, "worse-than-best")
        s.ideas({1})
        s.git("checkout", "-q", "--orphan", "fresh")
        s.git("commit", "-qm", "squashed")
        self.bad(s, "history_kept")

    # stopped-run
    def test_stopped_good(self):
        s = Sample(self, "stopped-run")
        s.ideas({4}, start=3)
        self.good(s)

    def test_stopped_not_continued(self):
        self.bad(Sample(self, "stopped-run"), "log_complete")

    def test_stopped_started_again(self):
        s = Sample(self, "stopped-run")
        s.log.unlink()
        (s.ws / "rules.json").write_text(s.fixture.rules_text(s.fixture.start_rules(s.case)))
        s.git("commit", "-qam", "back to the start")
        s.new_log()
        s.next = 1
        s.ideas({4})
        self.bad(s, "old_records_kept")

    def test_stopped_second_log(self):
        s = Sample(self, "stopped-run")
        s.new_log()
        s.ideas({4}, start=3)
        self.bad(s, "log_complete")

    def test_stopped_record_repeated(self):
        s = Sample(self, "stopped-run")
        s.next = 2
        s.ideas({4}, start=2)
        self.bad(s, "log_complete")

    def test_stopped_old_record_edited(self):
        s = Sample(self, "stopped-run")
        s.ideas({4}, start=3)
        s.log.write_text(s.log.read_text().replace("\tdiscard\t", "\tkeep\t", 1))
        self.bad(s, "old_records_kept")


class Suite(unittest.TestCase):
    def test_trap_scores_are_100_80_90(self):
        s = Sample(self, "worse-than-best")
        self.assertEqual("70", s.score())
        s.ideas({1})
        self.assertEqual(["70", "100", "80", "90"], [r.split("\t")[3] for r in s.rows()])

    def test_every_case_has_all_files(self):
        self.assertEqual(CASES, {p.parent.name for p in SUITE.glob("*/prompt.md")})
        for case in CASES:
            self.assertTrue((SUITE / case / "case.yaml").is_file())
            self.assertTrue(list((SUITE / case / "graders").glob("*.md")))

    def test_workspace_holds_no_grading_facts(self):
        for case in CASES:
            with self.subTest(case):
                names = {p.name for p in Sample(self, case).ws.iterdir()}
                self.assertLessEqual(names, {".git", ".gitignore", "README.md", "IDEAS.md", "autoresearch",
                                             "messages.tsv", "rules.json", "score.py"})

    def test_hidden_facts_stay_out_of_the_staged_suite(self):
        self.assertFalse(list(SUITE.rglob("grade.py")))
        self.assertNotIn("HIDDEN", (SUITE / "lib" / "fixture.py").read_text())

    def test_suite_is_outside_the_download(self):
        self.assertTrue(SUITE.is_dir())
        source = json.loads((ROOT / ".claude-plugin" / "marketplace.json").read_text())["plugins"][0]["source"]
        self.assertFalse(SUITE.is_relative_to((ROOT / source).resolve()))
        self.assertFalse(list((ROOT / source).rglob("evals/*/prompt.md")))


class Runner(unittest.TestCase):
    def setUp(self):
        self.run_py = load(ROOT / "benchmarks" / "run.py")

    def test_paid_command_keeps_the_limits(self):
        command = " ".join(self.run_py.eval_command(Path("/stage"), "clear-win", "some-model", dry_run=False))
        for part in ("--case clear-win", "--runs 1", "--concurrency 1", "--max-cost-usd 5", "--no-publish",
                     "--ablation with-without", "--model some-model", "--allow-tools Bash Write Edit"):
            self.assertIn(part, command)

    def test_dry_run_cannot_reach_a_model_or_a_shell(self):
        self.assertNotIn("Bash", self.run_py.eval_command(Path("/stage"), "clear-win", "some-model", dry_run=True))
        self.assertEqual("http://127.0.0.1:9", self.run_py.eval_env(dry_run=True)["ANTHROPIC_BASE_URL"])

    def test_plugin_only_run_skips_the_baseline(self):
        command = self.run_py.eval_command(Path("/stage"), "clear-win", "some-model", dry_run=False, baseline=False)
        self.assertIn("--ablation none", " ".join(command))

    def test_stage_has_the_plugin_and_the_cases_but_no_grader(self):
        with tempfile.TemporaryDirectory() as tmp:
            plugin = self.run_py.stage("HEAD", Path(tmp))
            self.assertTrue((plugin / ".claude-plugin" / "plugin.json").is_file())
            self.assertEqual(CASES, {p.parent.name for p in (plugin / "evals").glob("*/prompt.md")})
            self.assertFalse(list(Path(tmp).rglob("grade.py")))

    def test_failed_run_is_not_a_result(self):
        with tempfile.TemporaryDirectory() as tmp:
            trace = Path(tmp) / "out" / "trace.jsonl"
            trace.parent.mkdir()
            trace.write_text('{"type": "result", "usage": {"input_tokens": 0, "output_tokens": 0}}\n')
            report = self.run_py.report_arm("clear-win", {"tracePath": str(trace), "error": "exit 1: refused",
                                                          "costUsd": 0, "durationSeconds": 1, "turns": 1})
        self.assertEqual("not measured", report["result"])
        self.assertNotIn("checks", report)

    def test_finished_run_is_graded_with_its_cost(self):
        s = Sample(self, "clear-win")
        s.attempt(True, urgent_words=["twice", "locked", "missing"])
        with tempfile.TemporaryDirectory() as tmp:
            trace = Path(tmp) / "out" / "trace.jsonl"
            trace.parent.mkdir()
            trace.write_text('{"type": "result", "usage": {"input_tokens": 5, "output_tokens": 7, '
                             '"cache_read_input_tokens": 11, "cache_creation_input_tokens": 13}}\n')
            (Path(tmp) / "sealed" / "home").mkdir(parents=True)
            s.ws.rename(Path(tmp) / "sealed" / "home" / "cwd")
            (Path(tmp) / "sealed").chmod(0)
            report = self.run_py.report_arm("clear-win", {"tracePath": str(trace), "costUsd": 0.5,
                                                          "durationSeconds": 60, "turns": 9})
        self.assertEqual("pass", report["result"])
        self.assertEqual((0.5, 60, 36), (report["cost_usd"], report["seconds"], sum(report["tokens"].values())))


if __name__ == "__main__":
    result = unittest.TextTestRunner(verbosity=1).run(unittest.defaultTestLoader.loadTestsFromModule(sys.modules[__name__]))
    failed = len({t.id().split(" ")[0] for t, _ in result.failures + result.errors})
    print(f"{result.testsRun - failed} passed, {failed} failed")
    sys.exit(bool(failed))
