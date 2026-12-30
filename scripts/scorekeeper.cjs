#!/usr/bin/env node
'use strict';

// Runs the bookkeeping of a metric loop: it scores each attempt, compares it with the best result,
// keeps or undoes the commit, and writes one record per attempt.
//
//   start    --out <dir> --verify <cmd> [--guard <cmd>] [--final-check <cmd>] [--scorer <path>]...
//            [--direction higher_is_better|lower_is_better] [--iterations <n>|unlimited]
//            [--time-limit 30m|2h] [--goal <text>] [--metric <text>] [--scope <globs>]
//   start    --out <dir> --branch-of <parent run dir> [--iterations <n>]
//   try      <dir> <description> [--fork-select]
//   skip     <dir> no-op|hook-blocked|fork-select <description>
//   fork-row <dir> <branch number> <branch run dir> <description>
//   resume   <dir> [--iterations <n>] [--time-limit <t>]   (a log without a record also needs --verify)
//   status   <dir>
//   finish   <dir>
//
// Exit codes: 0 done, 2 refused (nothing was undone), 3 a limit is reached.
//
// loop-record.jsonl is the source. loop-results.tsv and progress.html are built from it.
// It stops mistakes, not a determined cheat: the agent has the same file access as this script.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const RECORD = 'loop-record.jsonl';
const RESULTS = 'loop-results.tsv';
const PAGE = 'progress.html';
const COLUMNS = ['iteration', 'timestamp', 'commit', 'metric', 'delta', 'guard', 'guard-metric', 'status', 'description'];
const LOOP_COMMIT = /^experiment\b/;
const FULL_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_OUTPUT = 256 * 1024 * 1024;

class Refusal extends Error {
  constructor(message, code = 2) {
    super(message);
    this.code = code;
  }
}

const list = (files) => [...files].slice(0, 10).join(', ') + (files.length > 10 ? ` and ${files.length - 10} more` : '');
const short = (sha) => sha.slice(0, 7);
const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();
const posix = (file) => file.split(path.sep).join('/');

// --- git ---

let root = process.cwd();

function gitRun(args, cwd = root) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: MAX_OUTPUT });
}
function git(...args) {
  const run = gitRun(args);
  if (run.error || run.status !== 0) throw new Refusal(`git ${args[0]} failed: ${oneLine(run.stderr || run.error)}`);
  return run.stdout.trim();
}
const gitOk = (...args) => gitRun(args).status === 0;
function gitFiles(args, cwd) {
  const run = gitRun(args, cwd);
  if (run.status !== 0) throw new Refusal(`git ${args[0]} failed: ${oneLine(run.stderr)}`);
  return run.stdout.split('\0').filter(Boolean);
}

const head = () => git('rev-parse', 'HEAD');
const sameTree = (a, b) => git('rev-parse', `${a}^{tree}`) === git('rev-parse', `${b}^{tree}`);
const isAncestor = (a, b) => gitOk('merge-base', '--is-ancestor', a, b);
const committedFiles = (from, to) => gitFiles(['diff', '--name-only', '--no-renames', '-z', from, to]);
const editedFiles = () => gitFiles(['diff', '--name-only', '--no-renames', '-z', 'HEAD']);
const untrackedFiles = () => gitFiles(['ls-files', '--others', '--exclude-standard', '-z']);

function commitsSince(base) {
  return git('log', '--format=%H%x09%s', `${base}..HEAD`).split('\n').filter(Boolean).map((line) => {
    const [sha, ...subject] = line.split('\t');
    return { sha, subject: subject.join('\t') };
  });
}

// --- commands ---

// Saved commands are screened on every load, because the record is only a file on disk.
function screen(config) {
  const helper = path.join(__dirname, 'orchestrate.sh');
  for (const [name, command] of [['Verify', config.verify], ['Guard', config.guard], ['Final check', config.finalCheck]]) {
    if (!command) continue;
    const run = spawnSync('bash', [helper, 'screen-cmd', command], { encoding: 'utf8' });
    if (run.error) throw new Refusal(`The safety screen needs bash: ${run.error.message}`);
    if (run.status !== 0) throw new Refusal(`The safety screen refused the ${name} command. Nothing was run: ${command}`);
  }
}

function runCommand(config, command) {
  const run = spawnSync('bash', ['-c', command], { cwd: path.join(root, config.cwd), encoding: 'utf8', maxBuffer: MAX_OUTPUT });
  const output = `${run.stdout || ''}\n${run.stderr || ''}`.trim();
  return { code: run.error ? -1 : run.status, stdout: run.stdout || '', tail: output.split('\n').slice(-5).join('\n') };
}

// The last line must hold exactly one number, so a wrong one is never picked.
function readNumber(stdout) {
  const last = stdout.split('\n').map((l) => l.trim()).filter(Boolean).pop() || '';
  const found = last.match(/(?<![\w.])[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?(?![\w.])/gi) || [];
  const value = found.length === 1 ? Number(found[0]) : NaN;
  return Number.isFinite(value) ? value : null;
}

function measure(config, command) {
  const run = runCommand(config, command);
  // `grep -c` exits with 1 when it counts zero lines.
  const countedZero = run.code === 1 && run.stdout.trim() === '0' && /\bgrep\b[^|;&]*\s-\w*c/.test(command);
  if (run.code !== 0 && !countedZero) return { error: 'crash', detail: `exit code ${run.code}\n${run.tail}` };
  const value = readNumber(run.stdout);
  if (value === null) return { error: 'metric-error', detail: `the last line must hold exactly one number\n${run.tail}` };
  return { value };
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const difference = (a, b) => Number((a - b).toPrecision(12));
const signed = (n) => (n > 0 ? `+${n}` : String(n));
const gainOver = (config, value, best) => difference(value, best) * (config.direction === 'lower_is_better' ? -1 : 1);

function measureBase(config) {
  const values = [];
  for (let i = 0; i < 3; i++) {
    const result = measure(config, config.verify);
    if (result.error) throw new Refusal(`Verify does not work on the current code (${result.error}): ${result.detail}`);
    values.push(result.value);
  }
  if (config.guard) {
    const guard = runCommand(config, config.guard);
    if (guard.code !== 0) throw new Refusal(`Guard fails on the current code (exit code ${guard.code}):\n${guard.tail}`);
  }
  return { metric: median(values), noise: difference(Math.max(...values), Math.min(...values)) };
}

// --- scorer files ---

function fingerprint(file) {
  try {
    const full = path.join(root, file);
    return { hash: crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'), time: fs.statSync(full).mtimeMs };
  } catch {
    return { hash: 'missing', time: 0 };
  }
}

const under = (file, folder) => file === folder || file.startsWith(`${folder}/`);
const filesUnder = (folder) => gitFiles(['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', `:(literal)${folder}`]);

// The files and folders that make the score: the --scorer paths, and tracked paths the commands name.
function findScorer(config, extra) {
  const base = path.join(root, config.cwd);
  const relative = (word) => posix(path.relative(root, path.resolve(base, word)));
  const paths = [];
  for (const word of extra) {
    const file = relative(word);
    if (file === '' || file.startsWith('..') || !filesUnder(file).length) throw new Refusal(`--scorer ${word} is not a file or folder in this repo`);
    paths.push(file);
  }
  const globs = config.scope.split(/[,\s]+/).filter(Boolean).map((g) => `:(glob)${g}`);
  const inScope = new Set(globs.length ? gitFiles(['ls-files', '--full-name', '-z', '--', ...globs], base) : []);
  const open = [];
  for (const command of [config.verify, config.guard, config.finalCheck].filter(Boolean)) {
    for (const [word, double, single] of command.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'|[^\s;|&()<>"']+/g)) {
      const text = double ?? single ?? word.replace(/^[\w-]+=/, '');
      if (!text || text.includes('\0') || text.length > 1000) continue;
      const file = relative(text);
      if (file === '' || file.startsWith('..') || paths.includes(file)) continue;
      const tracked = gitFiles(['ls-files', '-z', '--', `:(literal)${file}`]);
      if (!tracked.length) continue;
      if (tracked.some((f) => inScope.has(f))) open.push(file);
      else paths.push(file);
    }
  }
  return { paths, open: [...new Set(open)] };
}

const isScorer = (run, file) => run.config.scorer.some((p) => under(file, p)) && !run.config.rewritten.includes(file);

function editedScorerFiles(run) {
  const { config } = run;
  const now = config.scorer.flatMap(filesUnder);
  return [...new Set([...Object.keys(config.hashes), ...now])]
    .filter((f) => isScorer(run, f) && fingerprint(f).hash !== config.hashes[f]);
}

// --- record ---

// Follows links. A missing file counts as a name in its nearest existing folder.
// Only .native turns a short Windows name (RUNNER~1) into the long name that git gives.
function realPath(full) {
  try {
    return fs.realpathSync.native(full);
  } catch {
    return path.join(realPath(path.dirname(full)), path.basename(full));
  }
}

function insideRepo(file, what) {
  const relative = path.relative(realPath(root), realPath(path.join(root, file)));
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Refusal(`The ${what} ${file} is outside the repo. Nothing was run.`);
  }
}

// The record is only a file on disk. Its paths are read and run in, and git takes a commit like "--output=x" as an option.
function checkRecord(events) {
  const { config } = events[0];
  insideRepo(config.cwd, 'working folder');
  for (const file of [...config.scorer, ...Object.keys(config.hashes)]) insideRepo(file, 'scorer file');
  const fields = { start: 'head', attempt: 'commit', done: 'head', rebase: 'head' };
  for (const event of events) {
    const commit = event[fields[event.type]];
    if (fields[event.type] && !FULL_HASH.test(commit)) throw new Refusal(`The saved commit ${commit} is not a full commit hash. Nothing was run.`);
  }
}

function readRecord(dir) {
  const file = path.join(dir, RECORD);
  if (!fs.existsSync(file)) throw new Refusal(`No ${RECORD} in ${dir}`);
  if (fs.lstatSync(file).isSymbolicLink()) throw new Refusal(`${file} is a link, so the loop would write to another file. Put the real file there, or start a new run.`);
  const text = fs.readFileSync(file, 'utf8');
  const complete = text.slice(0, text.lastIndexOf('\n') + 1);
  try {
    return { events: complete.split('\n').filter(Boolean).map((l) => JSON.parse(l)), complete, damaged: complete !== text };
  } catch {
    throw new Refusal(`${file} is damaged. Restore it, or start a new run.`);
  }
}

function openRun(dir) {
  const { events, complete, damaged } = readRecord(dir);
  if (events[0]?.type !== 'start') throw new Refusal(`${path.join(dir, RECORD)} has no start entry`);
  checkRecord(events);
  return { ...replay(events), dir, events, complete, damaged };
}

function row(event, fields) {
  return { iteration: 0, ts: event.ts, commit: '-', metric: '-', delta: '-', guard: '-', status: '', description: '', ...fields };
}

function replay(events) {
  const { config, ...start } = events[0];
  const s = {
    config, head: start.head, best: start.metric, bestCommit: start.head, first: start.metric, noise: start.noise,
    iteration: start.iteration, iterations: config.iterations, timeLimit: config.timeLimit, generated: new Set(start.generated),
    rows: [], pending: null, finish: null, activeMs: 0, sessionStart: Date.parse(start.ts), lastEvent: Date.parse(start.ts),
  };
  if (!config.legacy) {
    s.rows.push(row(start, {
      commit: short(start.head), metric: start.metric, delta: '0.0', guard: config.guard ? 'pass' : '-',
      status: 'baseline', description: `initial state (noise ${start.noise})`,
    }));
  }
  for (const e of events.slice(1)) {
    if (e.type === 'resume') {
      s.activeMs += s.lastEvent - s.sessionStart;
      s.sessionStart = Date.parse(e.ts);
      if (e.iterations !== undefined) s.iterations = e.iterations;
      if (e.timeLimit !== undefined) s.timeLimit = e.timeLimit;
    } else if (e.type === 'attempt') {
      s.pending = { ...e };
    } else if (e.type === 'result') {
      s.pending.result = e;
      for (const f of e.generated) s.generated.add(f);
    } else if (e.type === 'done') {
      const { result, ...attempt } = s.pending;
      s.rows.push(row(e, {
        iteration: attempt.iteration, commit: short(attempt.commit), metric: result.metric ?? '-', delta: result.delta ?? '-',
        guard: result.guard, status: result.status, description: attempt.description + (result.note ? ` (${result.note})` : ''),
      }));
      s.iteration = attempt.iteration;
      s.head = e.head;
      if (result.kept) Object.assign(s, { best: result.metric, bestCommit: attempt.commit });
      s.pending = null;
    } else if (e.type === 'row') {
      s.rows.push(row(e, e.row));
      s.iteration = e.row.iteration;
    } else if (e.type === 'rebase') {
      Object.assign(s, { head: e.head, best: e.metric, bestCommit: e.head, noise: e.noise });
      for (const f of e.generated) s.generated.add(f);
    } else if (e.type === 'finish') {
      s.finish = e;
    }
    s.lastEvent = Date.parse(e.ts);
  }
  return s;
}

function replaceFile(file, text) {
  // A link left here would send the text to the file it points to. "wx" never follows a link.
  fs.rmSync(`${file}.tmp`, { force: true });
  fs.writeFileSync(`${file}.tmp`, text, { flag: 'wx' });
  fs.renameSync(`${file}.tmp`, file);
}

function save(run, event) {
  const events = [...run.events, { type: event.type, ts: new Date().toISOString(), ...event }];
  fs.appendFileSync(path.join(run.dir, RECORD), JSON.stringify(events[events.length - 1]) + '\n');
  Object.assign(run, replay(events), { events });
  writeViews(run);
}

function writeViews(run) {
  const top = run.config.legacy || `# metric_direction: ${run.config.direction}\n${COLUMNS.join('\t')}\n`;
  const lines = run.rows.map((r) =>
    [r.iteration, r.ts, r.commit, r.metric, r.delta, r.guard, '-', r.status, oneLine(r.description)].join('\t') + '\n');
  replaceFile(path.join(run.dir, RESULTS), top + lines.join(''));
  replaceFile(path.join(run.dir, PAGE), page(run));
}

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ENTITIES[c]);

function chart(run) {
  const points = run.rows.filter((r) => typeof r.metric === 'number');
  if (points.length < 2) return '';
  const values = points.map((r) => r.metric);
  const low = Math.min(...values);
  const range = Math.max(...values) - low || 1;
  const x = (i) => 10 + (i * 780) / (points.length - 1);
  const y = (v) => 190 - ((v - low) * 180) / range;
  const dots = points.map((r, i) => {
    const kept = r.status === 'keep' || r.status === 'baseline';
    return `<circle cx="${x(i).toFixed(1)}" cy="${y(r.metric).toFixed(1)}" r="5" class="${kept ? 'kept' : 'other'}"><title>${escapeHtml(`${r.iteration}: ${r.metric} ${r.status}`)}</title></circle>`;
  });
  return `<svg viewBox="0 0 800 200" role="img" aria-label="Metric of each attempt, from ${low} to ${low + range}">${dots.join('')}</svg>
<p>Filled: baseline and kept. Hollow: every other attempt.</p>`;
}

function page(run) {
  const minute = (ts) => String(ts).replace(/^(\d{4}-\d\d-\d\d)T(\d\d:\d\d).*Z$/, '$1 $2');
  const cells = (r) => [r.iteration, r.status, r.metric, r.delta, r.guard, short(r.commit)].map((c) => `<td>${escapeHtml(c)}</td>`).join('')
    + `<td class="text">${escapeHtml(r.description)}</td><td>${escapeHtml(minute(r.ts))}</td>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">${run.finish ? '' : '<meta http-equiv="refresh" content="10">'}
<meta name="viewport" content="width=device-width"><title>Autoresearch progress</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:70rem;margin:2rem auto;padding:0 1rem}
pre{white-space:pre-wrap;overflow-wrap:anywhere}.wide{overflow-x:auto}table{border-collapse:collapse;width:100%}
th,td{text-align:left;vertical-align:top;padding:.3rem .6rem;border-bottom:1px solid #8886;white-space:nowrap}td.text{white-space:normal;overflow-wrap:anywhere;min-width:14rem}
svg{width:100%}circle{stroke:currentColor;stroke-width:2;fill:none}.kept{fill:currentColor}</style></head>
<body><h1>${escapeHtml(run.config.goal || 'Autoresearch loop')}</h1>
<pre>${escapeHtml(summary(run))}</pre>
${chart(run)}
<div class="wide" role="region" aria-label="All attempts" tabindex="0"><table><thead><tr>${['Iteration', 'Status', 'Metric', 'Change', 'Guard', 'Commit', 'Description', 'Time (UTC)'].map((h) => `<th scope="col">${h}</th>`).join('')}</tr></thead>
<tbody>${run.rows.map((r) => `<tr>${cells(r)}</tr>`).reverse().join('\n')}</tbody></table></div>
</body></html>
`;
}

// --- limits and summary ---

function limitReached(run, countIteration = true) {
  if (countIteration && run.iterations && run.iteration >= run.iterations) return `STOP: the iteration limit (${run.iterations}) is reached.`;
  // Time counts only while the run is active: from start or resume to now.
  const used = run.activeMs + Date.now() - run.sessionStart;
  if (run.timeLimit && used >= run.timeLimit) return `STOP: the time limit (${Math.round(run.timeLimit / 60000)} min) is reached.`;
  return null;
}

const progress = (run) => `Iteration ${run.iteration}${run.iterations ? ` of ${run.iterations}` : ''}`;

function summary(run) {
  const count = (status) => run.rows.filter((r) => r.status === status).length;
  const lines = [
    `${progress(run)}. Kept ${count('keep')}, undone ${count('discard') + count('crash') + count('metric-error')}.`,
    `Metric: ${run.first} at the start, best ${run.best} (${run.config.direction}, noise ${run.noise}), commit ${short(run.bestCommit)}.`,
  ];
  if (run.finish) lines.push(finalLine(run));
  else if (run.config.finalCheck) lines.push('Final check: saved. The number stays hidden until finish.');
  if (run.pending) lines.push('An attempt is not finished. Run resume.');
  return lines.join('\n');
}

function finalLine(run) {
  if (!run.config.finalCheck) return 'No final check was set.';
  const { final } = run.finish;
  if (final.error) return `Final check: ${run.config.finalValue} at the start, now it fails (${final.error}): not better.`;
  const better = gainOver(run.config, final.value, run.config.finalValue) > 0;
  return `Final check: ${run.config.finalValue} at the start, ${final.value} now: ${better ? 'better' : 'not better'}.`;
}

// --- attempts ---

// Files that a measurement changed itself, such as a report. They are not an unfinished attempt.
function changedDuring(run, action) {
  const runFolder = posix(path.relative(root, run.dir));
  const names = () => [...editedFiles(), ...untrackedFiles()].filter((f) => !under(f, runFolder));
  const before = new Set(names());
  const value = action();
  return { value, generated: names().filter((f) => !before.has(f)) };
}

function judge(run, attempt) {
  const { config } = run;
  const touched = committedFiles(run.head, attempt.commit).filter((f) => isScorer(run, f));
  if (touched.length) return { status: 'discard', guard: '-', note: `changed the scorer: ${list(touched)}` };

  const first = measure(config, config.verify);
  let failure = first.error && { status: first.error, guard: '-', note: oneLine(first.detail).slice(0, 200) };
  let metric = first.value;
  const wins = () => gainOver(config, metric, run.best) > run.noise;
  if (!failure && run.noise > 0 && wins()) {
    const again = [measure(config, config.verify), measure(config, config.verify)];
    const bad = again.find((r) => r.error);
    if (bad) failure = { status: bad.error, guard: '-', note: oneLine(bad.detail).slice(0, 200) };
    else metric = median([first.value, ...again.map((r) => r.value)]);
  }
  let guard = '-';
  if (!failure && wins() && config.guard) guard = runCommand(config, config.guard).code === 0 ? 'pass' : 'fail';
  const damaged = editedScorerFiles(run);
  if (damaged.length) return { status: 'discard', guard, note: `the scorer files changed while it ran: ${list(damaged)}` };
  if (failure) return failure;
  const kept = wins() && guard !== 'fail';
  return { status: kept ? 'keep' : 'discard', kept, metric, delta: signed(difference(metric, run.best)), guard };
}

// The git command that the user started and has not finished. git keeps a note in .git for each.
function openGitCommand() {
  const note = (name) => path.resolve(root, git('rev-parse', '--git-path', name));
  if (fs.existsSync(note('MERGE_HEAD'))) return 'merge';
  if (fs.existsSync(note('CHERRY_PICK_HEAD'))) return 'cherry-pick';
  if (fs.existsSync(note('REVERT_HEAD'))) return 'revert';
  // Between two commits of a list, only the list is there.
  const todo = note('sequencer/todo');
  return fs.existsSync(todo) && (/^revert\b/m.test(fs.readFileSync(todo, 'utf8')) ? 'revert' : 'cherry-pick');
}

// Undo adds one commit with the files of the base, so nothing leaves the history.
// git moves to it completely or not at all, and keeps staged and unsaved work. No half-made undo is left to clean up.
function undo(base, tried) {
  if (isAncestor(tried, 'HEAD') && sameTree('HEAD', base)) return head();
  const open = openGitCommand();
  if (open) {
    throw new Refusal(`A git ${open} is open in this repo. The attempt ${short(tried)} was not undone and nothing was changed.\n`
      + `Finish it with git ${open} --continue, or drop it and its changes with git ${open} --abort. Then run resume.`);
  }
  const ours = git('rev-list', `${base}..${tried}`).split('\n');
  const reverts = (sha) => `This reverts commit ${sha}`;
  if (head() !== tried) {
    const later = isAncestor(tried, 'HEAD') ? git('log', '--format=%B', `${tried}..HEAD`) : '';
    // git revert refuses an empty commit, because there is nothing in it to undo.
    const left = ours.filter((sha) => !later.includes(reverts(sha)) && !sameTree(sha, `${sha}^`));
    // The user undid the attempt. Their other commits come after it, so resume measures them as a new base.
    if (!left.length) return tried;
    throw new Refusal(`New commits are on top of the attempt ${short(tried)}, so it was not undone. Run git revert ${left.map(short).join(' ')}, then run resume.`);
  }
  const message = `Revert "${git('log', '-1', '--format=%s', tried)}"\n\n${ours.map((sha) => `${reverts(sha)}.`).join('\n')}`;
  const undone = git('commit-tree', `${base}^{tree}`, '-p', tried, '-m', message);
  const run = gitRun(['merge', '--ff-only', '--no-autostash', undone]);
  if (run.status !== 0) throw new Refusal(`The attempt ${short(tried)} could not be undone: ${oneLine(run.stderr + run.stdout)}\nFix the cause, then run resume.`);
  return head();
}

function settle(run) {
  const attempt = run.pending;
  if (!attempt.result) {
    if (head() !== attempt.commit) throw new Refusal(`The attempt ${short(attempt.commit)} is not scored and HEAD moved. Go back to that commit, then run resume.`);
    const { value, generated } = changedDuring(run, () => judge(run, attempt));
    if (attempt.forkSelect) {
      if (!value.kept) value.note = [value.status, 'undone', value.note].filter(Boolean).join(', ');
      value.status = 'fork-select';
    }
    save(run, { type: 'result', ...value, generated: generated.filter((f) => !isScorer(run, f)) });
  }
  const { result } = run.pending;
  const best = run.best;
  save(run, { type: 'done', head: result.kept ? attempt.commit : undo(run.head, attempt.commit) });
  const numbers = result.metric === undefined ? '' : ` Metric ${result.metric}, best was ${best}, change ${result.delta}.`;
  console.log(`${progress(run)}: ${result.status}.${numbers}${result.guard === 'fail' ? ' Guard failed.' : ''}${result.note ? ` ${result.note}.` : ''}`);
}

function checkAttempt(run) {
  if (!isAncestor(run.head, 'HEAD')) throw new Refusal(`The history was rewritten: ${short(run.head)} is not below HEAD. Go back to it, or start a new run.`);
  const commits = commitsSince(run.head);
  if (!commits.length) throw new Refusal('There is no new commit. Commit the change as "experiment: <description>", or use skip.');
  const foreign = commits.find((c) => !LOOP_COMMIT.test(c.subject));
  if (foreign) throw new Refusal(`The commit ${short(foreign.sha)} "${foreign.subject}" is not an "experiment:" commit, so it is left alone. Run resume to accept it as the new base.`);

  const files = committedFiles(run.head, 'HEAD');
  const runFolder = posix(path.relative(root, run.dir));
  const mine = new Set([...run.config.userFiles, ...run.generated]);
  const swept = files.filter((f) => mine.has(f) || under(f, runFolder));
  if (swept.length) {
    throw new Refusal(`The commit contains files that are not part of the attempt: ${list(swept)}.\nRun: git reset --soft ${short(run.head)}, unstage those files with git restore --staged, and commit again.`);
  }
  const edited = editedFiles().filter((f) => !mine.has(f) && !under(f, runFolder));
  if (edited.length) throw new Refusal(`These changes are not committed, so the score would not match the commit: ${list(edited)}`);
  const scorer = editedScorerFiles(run).filter((f) => !files.includes(f));
  if (scorer.length) throw new Refusal(`The scorer files changed since the start: ${list(scorer)}. Restore them.`);
  const extra = untrackedFiles().filter((f) => !mine.has(f) && !under(f, runFolder));
  if (extra.length) console.log(`Note: these new files are not in the commit: ${list(extra)}`);
}

// --- commands ---

function parseLimits(options) {
  const limits = {};
  if (options.iterations !== undefined) {
    if (options.iterations !== 'unlimited' && !/^[1-9]\d*$/.test(options.iterations)) throw new Refusal('--iterations must be a whole number above 0, or unlimited');
    limits.iterations = options.iterations === 'unlimited' ? null : Number(options.iterations);
  }
  if (options['time-limit'] !== undefined) {
    const [, amount, unit] = /^(\d+(?:\.\d+)?)(s|m|h)$/.exec(options['time-limit']) || [];
    if (!(Number(amount) > 0)) throw new Refusal('--time-limit must look like 45m or 2h');
    limits.timeLimit = Number(amount) * { s: 1e3, m: 60e3, h: 3600e3 }[unit];
  }
  return limits;
}

function begin(dir, options, { legacy = '', iteration = 0 } = {}) {
  const parent = options['branch-of'] && openRun(realPath(path.resolve(options['branch-of']))).config;
  const config = {
    goal: options.goal || parent?.goal || '',
    metric: options.metric || parent?.metric || '',
    scope: options.scope || parent?.scope || '',
    direction: options.direction || parent?.direction || 'higher_is_better',
    verify: options.verify || parent?.verify,
    guard: options.guard || parent?.guard || '',
    finalCheck: options['final-check'] || '',
    cwd: posix(path.relative(root, realPath(process.cwd()))),
    iterations: 25, timeLimit: null, ...parseLimits(options),
    legacy,
  };
  if (!config.verify) throw new Refusal('--verify is needed');
  if (!/^(higher|lower)_is_better$/.test(config.direction)) throw new Refusal('--direction must be higher_is_better or lower_is_better');
  screen(config);
  if (!gitOk('rev-parse', '-q', '--verify', 'HEAD')) throw new Refusal('The repo has no commit yet');
  if (!gitOk('diff', '--cached', '--quiet')) throw new Refusal('There is staged work. Commit or unstage it first, so the loop cannot sweep it up.');

  const { paths, open } = findScorer(config, options.scorer || []);
  if (parent) paths.push(...parent.scorer.filter((p) => !paths.includes(p)));
  for (const file of [...paths, ...paths.flatMap(filesUnder)]) insideRepo(file, 'scorer file');
  const run = { dir, config: { ...config, scorer: paths, rewritten: [] } };
  const runFolder = posix(path.relative(root, dir));
  const edited = editedFiles();
  run.config.userFiles = [...edited, ...untrackedFiles()].filter((f) => !under(f, runFolder));
  const before = new Map(paths.flatMap(filesUnder).map((f) => [f, fingerprint(f)]));
  const { value: base, generated } = changedDuring(run, () => {
    const result = measureBase(config);
    if (config.finalCheck) {
      const final = measure(config, config.finalCheck);
      if (final.error) throw new Refusal(`The final check does not work on the current code (${final.error}): ${final.detail}`);
      run.config.finalValue = final.value;
    }
    return result;
  });
  // A file that Verify writes, such as a report, cannot be locked.
  run.config.rewritten = paths.flatMap(filesUnder).filter((f) => {
    const now = fingerprint(f);
    return now.hash !== before.get(f)?.hash || now.time !== before.get(f).time;
  });
  run.config.hashes = Object.fromEntries([...before].filter(([f]) => !run.config.rewritten.includes(f)).map(([f, p]) => [f, p.hash]));

  fs.mkdirSync(dir, { recursive: true });
  const event = { type: 'start', ts: new Date().toISOString(), config: run.config, head: head(), ...base, iteration, generated };
  fs.writeFileSync(path.join(dir, RECORD), JSON.stringify(event) + '\n', { flag: 'wx' });
  const opened = openRun(dir);
  writeViews(opened);
  console.log(summary(opened));
  console.log(`Locked scorer files: ${paths.length ? list(paths) : 'none found. Name them with --scorer.'}`);
  if (open.length) console.log(`Not locked, because the scope covers them: ${list(open)}. Use --scorer if they make the score.`);
  if (edited.length) console.log(`Your uncommitted edits stay as they are: ${list(edited)}`);
  console.log(`Progress page: ${path.join(dir, PAGE)}`);
}

function start(options) {
  if (!options.out) throw new Refusal('--out is needed');
  const dir = realPath(path.resolve(options.out));
  for (const name of [RECORD, RESULTS]) {
    if (fs.existsSync(path.join(dir, name))) throw new Refusal(`${dir} already holds a run. Use resume, or another folder.`);
  }
  begin(dir, options);
}

// Continues a results log that an older version wrote without a record.
function importLog(dir, options) {
  const text = fs.readFileSync(path.join(dir, RESULTS), 'utf8');
  if (!options.verify) throw new Refusal('This log is from an older version and does not hold the commands. Add --verify, and --guard if the run had one.');
  const lines = text.split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split('\t'));
  const columns = lines.shift() || [];
  const cell = (line, name) => line[columns.indexOf(name)] || '';
  const good = lines.filter((l) => /^(baseline|keep|fork-select)$/.test(cell(l, 'status')) && gitOk('rev-parse', '-q', '--verify', `${cell(l, 'commit')}^{commit}`)).pop();
  if (!good || !isAncestor(cell(good, 'commit'), 'HEAD')) throw new Refusal(`The last kept commit of ${RESULTS} is not below HEAD`);
  const later = commitsSince(cell(good, 'commit'));
  const bodies = git('log', '--format=%B', `${cell(good, 'commit')}..HEAD`);
  const loose = later.find((c) => LOOP_COMMIT.test(c.subject) && !bodies.includes(`This reverts commit ${c.sha}`));
  if (loose) throw new Refusal(`The attempt ${short(loose.sha)} was not kept and not undone. Run git revert ${short(loose.sha)}, then resume again.`);
  const direction = /^# metric_direction: (\S+)/m.exec(text)?.[1];
  const iteration = Math.max(...lines.map((l) => Number(cell(l, 'iteration')) || 0));
  begin(dir, { direction, ...options }, { legacy: text.endsWith('\n') ? text : `${text}\n`, iteration });
}

function resume(run, options) {
  const limits = parseLimits(options);
  save(run, { type: 'resume', ...limits });
  if (run.pending) settle(run);
  const changed = [...new Set([...committedFiles(run.head, 'HEAD').filter((f) => isScorer(run, f)), ...editedScorerFiles(run)])];
  const commits = isAncestor(run.head, 'HEAD') ? commitsSince(run.head) : null;
  if (!commits) throw new Refusal(`The history was rewritten: ${short(run.head)} is not below HEAD. Go back to it, or start a new run.`);
  const unscored = commits.length > 0 && commits.every((c) => LOOP_COMMIT.test(c.subject));
  if (changed.length && !unscored) throw new Refusal(`The scorer files changed since the start: ${list(changed)}. Restore them, or start a new run.`);
  if (commits.length && !unscored) {
    if (LOOP_COMMIT.test(commits[0].subject)) throw new Refusal(`The attempt ${short(commits[0].sha)} is on top of a commit that the loop did not make. Revert the attempt, run resume, then try it again.`);
    const { value, generated } = changedDuring(run, () => measureBase(run.config));
    save(run, { type: 'rebase', head: head(), ...value, generated });
    console.log('New commits were found. They are the new base, and the metric was measured again.');
  }
  status(run);
  if (unscored) console.log('The last commit is not scored yet. Run try.');
  const edited = editedFiles().filter((f) => !run.config.userFiles.includes(f) && !run.generated.has(f));
  if (edited.length) console.log(`Uncommitted changes since the start: ${list(edited)}. If they are not from the loop, ask the user before you touch them.`);
}

function attempt(run, [description], options) {
  if (!description) throw new Refusal('Usage: try <dir> <description>');
  if (run.pending) throw new Refusal('The last attempt is not finished. Run resume.');
  const forkSelect = Boolean(options['fork-select']);
  const limit = limitReached(run, !forkSelect);
  if (limit) throw new Refusal(`${limit} The attempt was not scored. Revert its commit, then run finish.`, 3);
  checkAttempt(run);
  save(run, { type: 'attempt', iteration: run.iteration + (forkSelect ? 0 : 1), commit: head(), description: oneLine(description), forkSelect });
  settle(run);
  const after = limitReached(run);
  if (after) console.log(after);
}

function skip(run, [status, description]) {
  if (!['no-op', 'hook-blocked', 'fork-select'].includes(status)) throw new Refusal('Usage: skip <dir> no-op|hook-blocked|fork-select <description>');
  if (run.pending) throw new Refusal('The last attempt is not finished. Run resume.');
  if (head() !== run.head) throw new Refusal('There is a new commit. Run try.');
  // A fork round without a win is not an iteration of the loop.
  const counts = status !== 'fork-select';
  const limit = counts && limitReached(run);
  if (limit) throw new Refusal(limit, 3);
  save(run, { type: 'row', row: { iteration: run.iteration + (counts ? 1 : 0), status, description: oneLine(description || status) } });
  console.log(`${progress(run)}: ${status}.`);
  const after = limitReached(run);
  if (after) console.log(after);
}

function forkRow(run, [number, branchDir, description]) {
  if (!/^[1-9]\d*$/.test(number || '') || !branchDir) throw new Refusal('Usage: fork-row <dir> <branch number> <branch run dir> <description>');
  const branch = openRun(realPath(path.resolve(branchDir)));
  save(run, {
    type: 'row',
    row: {
      iteration: run.iteration, commit: short(branch.bestCommit), metric: branch.best, delta: signed(difference(branch.best, run.best)),
      status: `fork-${number}`, description: oneLine(description || ''),
    },
  });
  console.log(`Branch ${number}: best ${branch.best}.`);
}

function status(run) {
  console.log(summary(run));
  for (const r of run.rows.slice(-10)) console.log([r.iteration, r.status, r.metric, r.delta, r.commit, r.description].join('  '));
  const limit = !run.finish && limitReached(run);
  if (limit) console.log(limit);
}

function finish(run) {
  if (run.pending) throw new Refusal('The last attempt is not finished. Run resume.');
  if (!sameTree('HEAD', run.head)) throw new Refusal(`HEAD holds changes that were not scored since ${short(run.head)}. Revert an unscored attempt, or run resume to accept other commits.`);
  const final = run.config.finalCheck ? measure(run.config, run.config.finalCheck) : null;
  save(run, { type: 'finish', final });
  console.log(summary(run));
}

// --- entry ---

function withLock(dir, action) {
  const lock = path.join(dir, '.lock');
  const take = () => fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
  const isRunning = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error.code === 'EPERM';
    }
  };
  try {
    take();
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const owner = Number(fs.readFileSync(lock, 'utf8'));
    if (owner > 0 && isRunning(owner)) throw new Refusal(`Another scorekeeper (process ${owner}) works on this run. Wait for it.`);
    fs.rmSync(lock, { force: true });
    take();
  }
  try {
    action();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

const START_OPTIONS = ['verify', 'guard', 'final-check', 'scorer', 'direction', 'iterations', 'time-limit', 'goal', 'metric', 'scope'];
const COMMANDS = {
  start: { options: ['out', 'branch-of', ...START_OPTIONS] },
  resume: { options: START_OPTIONS, act: (run, _, options) => resume(run, options) },
  try: { options: ['fork-select'], act: attempt },
  skip: { options: [], act: skip },
  'fork-row': { options: [], act: forkRow },
  finish: { options: [], act: finish },
  status: { options: [] },
};

function parse(argv, allowed) {
  const options = {};
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].startsWith('--') ? argv[i].slice(2) : null;
    if (name === null) {
      words.push(argv[i]);
      continue;
    }
    if (!allowed.includes(name)) throw new Refusal(`Unknown option: --${name}`);
    if (name === 'fork-select') {
      options[name] = true;
      continue;
    }
    const value = argv[++i];
    if (value === undefined) throw new Refusal(`--${name} needs a value`);
    if (name === 'scorer') (options.scorer ||= []).push(value);
    else options[name] = value;
  }
  return { options, words };
}

function main([name, ...rest]) {
  const command = Object.hasOwn(COMMANDS, name || '') && COMMANDS[name];
  if (!command) throw new Refusal(`Usage: scorekeeper.cjs ${Object.keys(COMMANDS).join('|')} ...`);
  const { options, words } = parse(rest, command.options);
  root = git('rev-parse', '--show-toplevel');
  if (name === 'start') return start(options);
  const [folder, ...args] = words;
  if (!folder) throw new Refusal(`Usage: scorekeeper.cjs ${name} <run folder> ...`);
  const dir = realPath(path.resolve(folder));
  if (name === 'status') return status(openRun(dir));
  if (!fs.existsSync(dir)) throw new Refusal(`There is no folder ${dir}`);
  return withLock(dir, () => {
    if (name === 'resume' && !fs.existsSync(path.join(dir, RECORD)) && fs.existsSync(path.join(dir, RESULTS))) return importLog(dir, options);
    const fixed = START_OPTIONS.filter((o) => !['iterations', 'time-limit'].includes(o) && options[o] !== undefined);
    if (fixed.length) throw new Refusal(`The run already holds its --${fixed[0]}. To change it, start a new run.`);
    const run = openRun(dir);
    if (run.finish) throw new Refusal('This run is finished. Start a new one.');
    screen(run.config);
    if (run.damaged) replaceFile(path.join(dir, RECORD), run.complete);
    return command.act(run, args, options);
  });
}

try {
  main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof Refusal)) throw error;
  console.error(error.message);
  process.exitCode = error.code;
}
