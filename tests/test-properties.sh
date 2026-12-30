#!/usr/bin/env bash
# Seeded property and fuzz checks for the hook guards, the Pi port and the
# orchestrator classifier. Every run prints its seed. Replay one with:
#   PROP_SEED=<seed> PROP_CASES=<n> bash tests/test-properties.sh
set -uo pipefail

for ar_var in $(compgen -v AR_DISABLE_ || true); do unset "$ar_var"; done
unset AR_NOTIFY_WEBHOOK

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
HOOKS_DIR="$REPO_ROOT/.claude/hooks/autoresearch"
PI_EXT="$REPO_ROOT/pi-extension"
ORCH="$REPO_ROOT/scripts/orchestrate.sh"
PROPS="$SCRIPT_DIR/properties/scout-props.cjs"

SEED="${PROP_SEED:-20261227}"
CASES="${PROP_CASES:-300}"
# A typo such as PROP_CASES=3OO would run zero cases and still report PASS.
if [[ ! "$SEED" =~ ^[0-9]+$ || ! "$CASES" =~ ^[1-9][0-9]*$ ]]; then
  printf 'PROP_SEED must be a whole number and PROP_CASES a number above 0\n' >&2
  exit 2
fi
trap 'rm -rf "${SCOUT_ROOT:-}" "${SCOUT_OTHER:-}" "${PI_HOME:-}" "${STATE_TMP:-}" "${FUZZ_HOME:-}" "${FUZZ_CWD:-}" "${KEEPER_TMP:-}"' EXIT
export SEED CASES PROPS HOOKS_DIR
printf 'Property seed: %s, cases per property: %s\n' "$SEED" "$CASES"

PASS=0
FAIL=0
TOTAL=0

# Reads "PASS|FAIL<TAB>name<TAB>cases<TAB>detail" lines from a property runner.
record() {
  local status name count detail
  while IFS=$'\t' read -r status name count detail; do
    [[ -z "$status" ]] && continue
    TOTAL=$((TOTAL + 1))
    if [[ "$status" == "PASS" ]]; then
      PASS=$((PASS + 1))
      printf '  PASS: %s (%s cases)\n' "$name" "$count"
    else
      FAIL=$((FAIL + 1))
      printf '  FAIL: %s (case %s) — %s\n' "$name" "$count" "$detail"
    fi
  done
}

# A runner that crashes before its last line (DONE) counts as one more failure.
expect_output() {
  local label="$1" out="$2"
  if ! grep -qx 'DONE' <<<"$out"; then
    TOTAL=$((TOTAL + 1))
    FAIL=$((FAIL + 1))
    printf '  FAIL: %s did not run — %s\n' "$label" "$(printf '%s' "$out" | tail -3 | tr '\n' ' ')"
  fi
  record <<<"$(grep -E '^(PASS|FAIL)'$'\t' <<<"$out")"
}

make_scout_project() {
  local root="$1"
  mkdir -p "$root/src" "$root/node_modules" "$root/secret-dir"
  git -C "$root" init -q
  printf 'secret-dir/\n' > "$root/.ckignore"
}

# On Windows, give node "C:/..." paths; MSYS "/tmp/..." or backslash forms break the cd tokens.
winpath() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }
SCOUT_ROOT=$(winpath "$(mktemp -d)")
SCOUT_OTHER=$(winpath "$(mktemp -d)")
make_scout_project "$SCOUT_ROOT"
export SCOUT_ROOT SCOUT_OTHER

# ============================================================================
printf '\n--- scout-block (Claude hook) path and cd properties ---\n'
# ============================================================================

out=$(cd "$SCOUT_ROOT" && node -e '
const scout = require(process.env.HOOKS_DIR + "/scout-block.cjs");
const root = process.env.SCOUT_ROOT;
const ig = scout.loadCkIgnore(root);
const adapter = {
  extract: (command, cwd) => scout.extractPathTokens(command, cwd),
  blocked: (command, cwd) => scout.extractPathTokens(command, cwd).some((token) => scout.checkPath(token, ig, root)),
};
for (const r of require(process.env.PROPS).run({ adapter, root, other: process.env.SCOUT_OTHER, seed: Number(process.env.SEED), cases: Number(process.env.CASES) })) {
  process.stdout.write([r.failure ? "FAIL" : "PASS", "claude: " + r.name, r.count, r.failure || ""].join("\t") + "\n");
}
process.stdout.write("DONE\n");
' </dev/null 2>&1)
expect_output "claude scout properties" "$out"

# ============================================================================
printf '\n--- scout-block (Pi port) path and cd properties ---\n'
# ============================================================================

TSX=""
if [[ -x "$REPO_ROOT/node_modules/.bin/tsx" ]]; then
  TSX="$REPO_ROOT/node_modules/.bin/tsx"
elif command -v tsx >/dev/null 2>&1; then
  TSX="tsx"
else
  TSX="npx -y tsx@4"
fi
# Blocked commands write to the hook log under the home folder, so use a throwaway one.
PI_HOME=$(mktemp -d)
# Pass the program on stdin: on Windows npx goes through cmd.exe, which cuts an argument at its first line break.
out=$(printf '%s' '
import { extractPathTokens } from "./src/lib/paths.ts";
import { checkBashCommand } from "./src/hooks/scout-block.ts";
import { createRequire } from "node:module";
const require = createRequire(process.cwd() + "/");
const adapter = {
  extract: (command: string, cwd: string) => extractPathTokens(command, cwd),
  blocked: (command: string, cwd: string) => Boolean(checkBashCommand(command, cwd).block),
};
for (const r of require(process.env.PROPS!).run({ adapter, root: process.env.SCOUT_ROOT, other: process.env.SCOUT_OTHER, seed: Number(process.env.SEED), cases: Number(process.env.CASES) })) {
  process.stdout.write([r.failure ? "FAIL" : "PASS", "pi: " + r.name, r.count, r.failure || ""].join("\t") + "\n");
}
process.stdout.write("DONE\n");
' | (cd "$PI_EXT" && HOME="$PI_HOME" USERPROFILE="$PI_HOME" NODE_NO_WARNINGS=1 $TSX - 2>&1))
expect_output "pi scout properties" "$out"

# ============================================================================
printf '\n--- orchestrate.sh classify properties ---\n'
# ============================================================================

# The classifier as it was before security goals got their own keywords.
# Goals without those keywords must still get the same label.
classify_before() {
  local g
  g=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])(secure|insecure|harden|vuln)'; then echo "harden"; return; fi
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])(fix|bug|broken|hotfix|bugfix)|^[[:space:]]*debug'; then echo "fix-broken"; return; fi
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])debug' \
    && ! printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])((re)?(build|implement)|add(s|ed|ing)?([^[:alnum:]_]|$))'; then echo "fix-broken"; return; fi
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])(re)?(ship|release|deploy)'; then echo "ship-ready"; return; fi
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])(what.*build|what.*next)'; then echo "what-to-build"; return; fi
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])((re)?(build|implement)|add(s|ed|ing)?([^[:alnum:]_]|$))'; then echo "build-feature"; return; fi
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])(faster|smaller|reduce|optimize|coverage)'; then echo "optimize-metric"; return; fi
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])(document|docs)'; then echo "document"; return; fi
  if printf '%s' "$g" | grep -qE '(^|[^[:alnum:]_])(should we|decide|approach)'; then echo "decide-design"; return; fi
  echo "explore"
}

# Seeded goals: words from every route, near misses, and security words.
# Columns: kind<TAB>goal. kind is "plain" (no security word) or "security".
GOALS=$(node -e '
const { prng } = require(process.env.PROPS);
const rand = prng(Number(process.env.SEED));
const pick = (list) => list[Math.floor(rand() * list.length)];
const words = ["fix", "prefix", "bug", "debug", "broken", "ship", "release", "deploy", "what", "next", "build", "rebuild",
  "add", "address", "implement", "faster", "smaller", "reduce", "optimize", "coverage", "document", "docs", "should", "we",
  "decide", "approach", "secure", "harden", "vuln", "audit", "auditor", "check", "the", "login", "page", "api", "admin",
  "lock", "down", "lockdown", "sec", "cv", "cves", "sector", "unsecured", "docker", "scan", "review", "run", "a", "for",
  "payment", "endpoints", "top", "10", "issues", "-", "/", "2024", "clock", "knock"];
const security = ["security", "SECURITY", "Security", "OWASP", "owasp", "CVE-2024-3094", "cve", "lock down", "lockdown",
  "lock-down", "locked down", "locking down", "locks down"];
const lines = [];
const total = Number(process.env.CASES);
for (let i = 0; i < total; i++) {
  const goal = Array.from({ length: 1 + Math.floor(rand() * 6) }, () => pick(words));
  const withCase = goal.map((w) => (rand() < 0.2 ? w.toUpperCase() : w));
  lines.push("plain\t" + withCase.join(" "));
  if (i % 3 === 0) {
    withCase.splice(Math.floor(rand() * (withCase.length + 1)), 0, pick(security));
    lines.push("security\t" + withCase.join(" "));
  }
}
process.stdout.write(lines.join("\n") + "\n");
')

LABELS=" harden fix-broken ship-ready what-to-build build-feature optimize-metric document decide-design explore "
label_fail="" same_fail="" sec_fail="" case_fail=""
plain_n=0 sec_n=0 plain_skip=0
while IFS=$'\t' read -r kind goal; do
  [[ -z "$goal" ]] && continue
  got=$(bash "$ORCH" classify "$goal")
  [[ "$LABELS" == *" $got "* ]] || label_fail="${label_fail:-$goal -> $got}"
  lower=$(printf '%s' "$goal" | tr '[:upper:]' '[:lower:]')
  if [[ "$kind" == "plain" ]]; then
    # Skips goals with a security word that classify() in scripts/orchestrate.sh added; change both together.
    if [[ "$lower" =~ (^|[^[:alnum:]_])(secur|owasp|cve|lock(ed|ing|s)?[\ -]?down) ]]; then plain_skip=$((plain_skip + 1)); continue; fi
    plain_n=$((plain_n + 1))
    before=$(classify_before "$goal")
    [[ "$got" == "$before" ]] || same_fail="${same_fail:-$goal -> $got, was $before}"
    upper=$(printf '%s' "$goal" | tr '[:lower:]' '[:upper:]')
    [[ "$(bash "$ORCH" classify "$upper")" == "$got" ]] || case_fail="${case_fail:-$goal}"
  else
    sec_n=$((sec_n + 1))
    [[ "$got" == "harden" ]] || sec_fail="${sec_fail:-$goal -> $got}"
  fi
done <<<"$GOALS"

# A failed generator must not pass with zero cases.
want_goals=$((CASES + (CASES + 2) / 3))
if [[ "$((plain_n + sec_n + plain_skip))" -ne "$want_goals" ]]; then
  label_fail="${label_fail:-generated $((plain_n + sec_n + plain_skip)) goals, want $want_goals}"
fi

record <<<"$(
  printf '%s\tclassify: every goal gets one of the 9 labels\t%s\t%s\n' "$([[ -z "$label_fail" ]] && echo PASS || echo FAIL)" "$((plain_n + sec_n + plain_skip))" "$label_fail"
  printf '%s\tclassify: goals without a security word keep their label\t%s\t%s\n' "$([[ -z "$same_fail" ]] && echo PASS || echo FAIL)" "$plain_n" "$same_fail"
  printf '%s\tclassify: goals with a security word pick the security path\t%s\t%s\n' "$([[ -z "$sec_fail" ]] && echo PASS || echo FAIL)" "$sec_n" "$sec_fail"
  printf '%s\tclassify: letter case does not change the label\t%s\t%s\n' "$([[ -z "$case_fail" ]] && echo PASS || echo FAIL)" "$plain_n" "$case_fail"
)"

# ============================================================================
printf '\n--- session state save and read ---\n'
# ============================================================================

STATE_TMP=$(mktemp -d)
out=$(TMPDIR="$STATE_TMP" TMP="$STATE_TMP" TEMP="$STATE_TMP" node -e '
const fs = require("fs");
const os = require("os");
const assert = require("assert");
const { spawn } = require("child_process");
const utils = require(process.env.HOOKS_DIR + "/lib/ar-hook-utils.cjs");
const { prng } = require(process.env.PROPS);
const rand = prng(Number(process.env.SEED));
const cases = Number(process.env.CASES);
const emit = (ok, name, count, detail) => process.stdout.write([ok ? "PASS" : "FAIL", name, count, detail || ""].join("\t") + "\n");
const chars = "abc xyz:/\\\"\u00e9\u4e2d\ud83d\ude00\n\t{}[]";
const text = () => Array.from({ length: Math.floor(rand() * 12) }, () => chars[Math.floor(rand() * chars.length)]).join("");
const value = (depth) => {
  const r = rand();
  if (depth > 2 || r < 0.25) return text();
  if (r < 0.4) return Math.floor(rand() * 1e6) - 5e5;
  if (r < 0.5) return rand() < 0.5;
  if (r < 0.55) return null;
  if (r < 0.75) return Array.from({ length: Math.floor(rand() * 4) }, () => value(depth + 1));
  const o = {};
  for (let i = Math.floor(rand() * 4); i > 0; i--) o[text() || "k"] = value(depth + 1);
  return o;
};

let failure = null, n = 0;
for (; n < cases && !failure; n++) {
  const stdin = { session_id: rand() < 0.1 ? undefined : text() + n };
  const state = { autoresearchActive: rand() < 0.5, iterationCount: Math.floor(rand() * 100), extra: value(0) };
  try {
    utils.saveSessionState(stdin, state);
    assert.deepStrictEqual(utils.loadSessionState(stdin), state);
  } catch (e) { failure = `session ${JSON.stringify(stdin.session_id)}: ${e.message.split("\n")[0]}`; }
}
emit(!failure, "session state: save then read gives the same state", n, failure);

// A save that cannot replace the file throws and leaves no temp file behind.
failure = null;
for (n = 0; n < Math.max(10, cases / 10) && !failure; n++) {
  const stdin = { session_id: "blocked-" + n + text() };
  fs.mkdirSync(utils.sessionStatePath(stdin));
  let threw = false;
  try { utils.saveSessionState(stdin, { iterationCount: n }); } catch { threw = true; }
  const left = fs.readdirSync(os.tmpdir()).filter((f) => /^ar-session-.*\.json\..+/.test(f));
  if (!threw || left.length) failure = `threw=${threw} left=${left.join(" ")}`;
  fs.rmdirSync(utils.sessionStatePath(stdin));
}
emit(!failure, "session state: a failed save throws and leaves no temp file", n, failure);

// Windows refuses to replace a file another process has open. Fake that lock and the clock
// in-process, so every platform checks the full wait without spending the time.
const realRename = fs.renameSync, realWait = Atomics.wait, realNow = Date.now;
const leftFor = (stdin) => {
  const prefix = require("path").basename(utils.sessionStatePath(stdin)) + ".";
  return fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith(prefix));
};
const lockCodes = ["EPERM", "EACCES", "EBUSY"];
failure = null;
for (n = 0; n < Math.max(10, cases / 10) && !failure; n++) {
  const stdin = { session_id: "locked-" + process.env.SEED + "-" + n };
  const other = n % 5 === 0;
  const tooLong = !other && n % 5 === 1;
  const holdMs = tooLong ? 1100 + Math.floor(rand() * 5000) : Math.floor(rand() * 950);
  let clock = 0, calls = 0, threw = false;
  Date.now = () => clock;
  Atomics.wait = (array, index, wanted, ms) => { clock += ms; return "timed-out"; };
  fs.renameSync = (from, to) => {
    calls++;
    if (other) throw Object.assign(new Error("rename failed"), { code: "ENOSPC" });
    if (clock < holdMs) throw Object.assign(new Error("rename failed"), { code: lockCodes[calls % 3] });
    return realRename(from, to);
  };
  try { utils.saveSessionState(stdin, { iterationCount: n }); } catch { threw = true; }
  fs.renameSync = realRename; Atomics.wait = realWait; Date.now = realNow;
  const left = leftFor(stdin);
  const saved = !threw && utils.loadSessionState(stdin).iterationCount === n;
  const waitOk = other ? calls === 1 : clock <= 1100;
  if (threw !== (other || tooLong) || !waitOk || left.length || (!threw && !saved)) {
    failure = `held ${holdMs} ms, other=${other}: threw=${threw} calls=${calls} waited=${clock} left=${left.join(" ")} saved=${saved}`;
  }
  try { fs.unlinkSync(utils.sessionStatePath(stdin)); } catch {}
}
emit(!failure, "session state: a locked file is retried for 1 second, other errors are not", n, failure);

// Another process holds the file for 200-500 ms of real time; the save must wait it out.
failure = null;
for (n = 0; n < 5 && !failure; n++) {
  const stdin = { session_id: "held-" + process.env.SEED + "-" + n };
  const holdMs = 200 + Math.floor(rand() * 301);
  const until = Date.now() + holdMs;
  fs.renameSync = (from, to) => {
    if (Date.now() < until) throw Object.assign(new Error("rename failed"), { code: "EPERM" });
    return realRename(from, to);
  };
  try { utils.saveSessionState(stdin, { iterationCount: n }); }
  catch (e) { failure = `held ${holdMs} ms: ${e.code}`; }
  fs.renameSync = realRename;
  try { fs.unlinkSync(utils.sessionStatePath(stdin)); } catch {}
}
emit(!failure, "session state: a save waits out a short lock", n, failure);

// Parallel hooks: many writers and readers on one session file, in several rounds because
// a clash depends on timing.
const stdin = { session_id: "race-" + process.env.SEED };
const worker = `
  const u = require(process.argv[1]);
  const stdin = { session_id: process.argv[2] };
  let longest = 0;
  for (let i = 0; i < 40; i++) {
    const start = Date.now();
    try { u.incrementCounter(stdin, "iterationCount"); longest = Math.max(longest, Date.now() - start); u.loadSessionState(stdin); }
    catch (e) { console.log("ERR " + e.message); process.exit(1); }
  }
  console.log(longest);`;
const workers = 8, rounds = 5, saves = workers * 40;
const runWorker = () => new Promise((resolve) => {
  const child = spawn(process.execPath, ["-e", worker, process.env.HOOKS_DIR + "/lib/ar-hook-utils.cjs", stdin.session_id], { stdio: ["ignore", "pipe", "pipe"], timeout: 30000 });
  let text = "";
  child.stdout.on("data", (d) => { text += d; });
  child.stderr.on("data", (d) => { text += d; });
  child.on("close", (code) => resolve({ code, text: text.trim().split("\n")[0] }));
});
(async () => {
  const errors = [], leftovers = [], counts = [], longest = [];
  for (let round = 1; round <= rounds; round++) {
    utils.saveSessionState(stdin, { iterationCount: 0 });
    const results = await Promise.all(Array.from({ length: workers }, runWorker));
    for (const r of results) if (r.code !== 0) errors.push(`round ${round}: ${r.text || "exit " + r.code}`);
    longest.push(Math.max(...results.map((r) => Number(r.text) || 0)));
    leftovers.push(...leftFor(stdin));
    try { counts.push(utils.loadSessionState(stdin).iterationCount); }
    catch (e) { errors.push(`round ${round}, final read: ${e.message}`); }
  }
  emit(errors.length === 0, `session state: parallel writers and readers never see a broken file, ${rounds} rounds`, saves * rounds, errors.join("; "));
  emit(leftovers.length === 0, "session state: no temp files left after parallel saves", saves * rounds, leftovers.join(" "));
  emit(counts.length === rounds && counts.every((c) => c >= 1 && c <= saves), "session state: final counter is a real count", saves * rounds, counts.join(" "));
  process.stdout.write(`INFO\tlongest save per round: ${longest.join(", ")} ms\nDONE\n`);
})();
' 2>&1)
expect_output "session state properties" "$out"
sed -n $'s/^INFO\t/  /p' <<<"$out"

# ============================================================================
printf '\n--- hooks with malformed stdin (fuzz) ---\n'
# ============================================================================

FUZZ_HOME=$(mktemp -d)
FUZZ_CWD=$(mktemp -d)
out=$(cd "$FUZZ_CWD" && HOME="$FUZZ_HOME" TMPDIR="$FUZZ_HOME" node -e '
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { prng } = require(process.env.PROPS);
const rand = prng(Number(process.env.SEED) + 7);
const cases = Math.max(10, Math.floor(Number(process.env.CASES) / 10));
const hooks = fs.readdirSync(process.env.HOOKS_DIR).filter((f) => f.endsWith(".cjs")).sort();
const good = { session_id: "fuzz", prompt: "/autoresearch go", tool_name: "Bash", tool_input: { command: "cat run.log", file_path: "a.js" }, cwd: process.cwd() };
const odd = [null, 0, -1, 1e308, true, "", "x", [], [1, "a"], {}, { command: 5 }, "\u0000", "a".repeat(5000)];
const pick = (list) => list[Math.floor(rand() * list.length)];
const mutate = () => {
  const r = rand();
  const json = JSON.stringify(good);
  if (r < 0.15) return json.slice(0, Math.floor(rand() * json.length));
  if (r < 0.25) return Array.from({ length: Math.floor(rand() * 80) }, () => String.fromCharCode(Math.floor(rand() * 0x2fff))).join("");
  if (r < 0.3) return pick(["", "null", "[]", "1", "\"str\"", "{", "}", "{\"a\":", "\ufeff{}"]);
  const copy = JSON.parse(json);
  for (let k = 1 + Math.floor(rand() * 3); k > 0; k--) {
    const target = rand() < 0.4 && copy.tool_input && typeof copy.tool_input === "object" ? copy.tool_input : copy;
    const key = pick(Object.keys(target).concat(["tool_input", "session_id", "prompt", "extra"]));
    target[key] = structuredClone(pick(odd));
    if (rand() < 0.1) delete copy.tool_input;
  }
  return JSON.stringify(copy);
};
for (const hook of hooks) {
  let failure = null, n = 0;
  for (; n < cases && !failure; n++) {
    const input = mutate();
    const r = spawnSync(process.execPath, [path.join(process.env.HOOKS_DIR, hook)], { input, encoding: "utf8", timeout: 15000 });
    if (r.error) { failure = `${r.error.code} for ${JSON.stringify(input).slice(0, 80)}`; break; }
    if (![0, 2].includes(r.status)) failure = `exit ${r.status} for ${JSON.stringify(input).slice(0, 80)}: ${r.stderr.split("\n")[0]}`;
    else if (r.stdout.trim()) { try { JSON.parse(r.stdout); } catch { failure = `stdout is not JSON for ${JSON.stringify(input).slice(0, 80)}`; } }
    if (!failure && r.status === 2 && !r.stderr.startsWith("BLOCKED")) failure = `exit 2 without a block reason for ${JSON.stringify(input).slice(0, 80)}`;
  }
  process.stdout.write([failure ? "FAIL" : "PASS", `fuzz: ${hook} handles malformed stdin`, n, failure || ""].join("\t") + "\n");
}
process.stdout.write("DONE\n");
' 2>&1)
expect_output "malformed stdin fuzz" "$out"

# ============================================================================
# Scorekeeper: keep, undo and resume
# ============================================================================

# Each case makes a git repo and several commits, so it runs fewer of them, one process per property.
KEEPER_TMP=$(mktemp -d)
for property in 0 1; do
  node "$SCRIPT_DIR/properties/scorekeeper-props.cjs" "$property" "$SEED" $((CASES / 30 + 1)) >"$KEEPER_TMP/$property" 2>&1 &
done
wait
for property in 0 1; do
  expect_output "scorekeeper property $property" "$(cat "$KEEPER_TMP/$property")"
done

# ============================================================================
# Summary
# ============================================================================

printf '\n=== Results: %d/%d passed (seed %s) ===' "$PASS" "$TOTAL" "$SEED"
if [[ "$FAIL" -gt 0 ]]; then
  printf ' (%d FAILED)\n' "$FAIL"
  exit 1
fi
printf ' (all passed)\n'
