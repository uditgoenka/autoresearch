'use strict';

// A throwaway git repo with a scorer that prints the number in value.txt.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'scorekeeper.cjs');
const RUN = 'autoresearch/loop-260101-0000';

const SCORER = `const fs = require('fs');
const text = fs.readFileSync('value.txt', 'utf8').trim();
if (text === 'crash') process.exit(3);
// "a|b|c" gives a different number on each run.
const parts = text.split('|');
const turn = fs.existsSync('.turn') ? Number(fs.readFileSync('.turn', 'utf8')) : 0;
fs.writeFileSync('.turn', String(turn + 1));
console.log(parts[turn % parts.length]);
`;

class Lab {
  constructor(value = '10') {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorekeeper-'));
    this.git('init', '-q', '-b', 'main');
    this.git('config', 'user.name', 'Test');
    this.git('config', 'user.email', 'test@example.invalid');
    this.git('config', 'commit.gpgsign', 'false');
    this.git('config', 'core.autocrlf', 'false');
    this.write('.gitignore', '.turn\n');
    this.write('value.txt', value + '\n');
    this.write('score.cjs', SCORER);
    this.write('other.txt', 'other\n');
    this.git('add', '.');
    this.git('commit', '-qm', 'start');
  }

  path(name) { return path.join(this.dir, name); }
  write(name, text) {
    fs.mkdirSync(path.dirname(this.path(name)), { recursive: true });
    fs.writeFileSync(this.path(name), text);
  }
  read(name) { return fs.readFileSync(this.path(name), 'utf8'); }
  has(name) { return fs.existsSync(this.path(name)); }

  git(...args) {
    const run = spawnSync('git', args, { cwd: this.dir, encoding: 'utf8' });
    if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
    return run.stdout.trim();
  }
  head() { return this.git('rev-parse', 'HEAD'); }

  keeper(...args) {
    const run = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: this.dir, encoding: 'utf8' });
    return { code: run.status, out: run.stdout + run.stderr };
  }
  start(...extra) {
    return this.keeper('start', '--out', RUN, '--verify', 'node score.cjs', ...extra);
  }
  commit(value, message = 'experiment: change') {
    // The turn makes each noisy measurement of a new value start at its first number.
    if (this.has('.turn')) fs.rmSync(this.path('.turn'));
    this.write('value.txt', value + '\n');
    this.git('add', 'value.txt');
    this.git('commit', '-qm', message);
    return this.head();
  }
  attempt(value, ...extra) {
    this.commit(value);
    return this.keeper('try', RUN, `set ${value}`, ...extra);
  }

  rows() {
    const lines = this.read(`${RUN}/loop-results.tsv`).split('\n').filter((l) => l && !l.startsWith('#'));
    const header = lines[0].split('\t');
    return lines.slice(1).map((l) => Object.fromEntries(l.split('\t').map((cell, i) => [header[i], cell])));
  }
  record() { return this.read(`${RUN}/loop-record.jsonl`).trim().split('\n').map((l) => JSON.parse(l)); }
  writeRecord(events) {
    this.write(`${RUN}/loop-record.jsonl`, events.map((e) => JSON.stringify(e) + '\n').join(''));
  }
  // Leaves the record as a stop right after the last event of this type would.
  cutRecordAfter(type) {
    const events = this.record();
    this.writeRecord(events.slice(0, events.map((e) => e.type).lastIndexOf(type) + 1));
  }
  remove() { fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 5 }); }
}

module.exports = { Lab, RUN, SCRIPT };
