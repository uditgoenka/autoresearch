'use strict';

// Seeded checks for the scorekeeper: random attempts and stops, compared with a small model of the rules.
// Usage: node scorekeeper-props.cjs <property number> <seed> <cases>
const fs = require('fs');
const { Lab, RUN } = require('../scorekeeper-lab.cjs');
const { prng } = require('./scout-props.cjs');

const KINDS = ['number', 'number', 'number', 'number', 'number', 'crash', 'scorer', 'no-op', 'user-commit'];

function play(random, stops) {
  const int = (n) => Math.floor(random() * n);
  const lower = int(2) === 1;
  const lab = new Lab('50');
  const log = [];
  try {
    lab.write('other.txt', 'unsaved\n');
    lab.write('notes.md', 'untracked\n');
    const begun = lab.start('--direction', lower ? 'lower_is_better' : 'higher_is_better', '--iterations', 'unlimited');
    if (begun.code !== 0) return `start: ${begun.out}`;
    let best = 50;
    const expected = [['0', 'baseline', '50']];
    const steps = 3 + int(4);
    for (let n = 1; n <= steps; n++) {
      const kind = KINDS[int(KINDS.length)];
      const value = kind === 'crash' ? 'crash' : String(int(101));
      log.push(`${kind} ${value}`);
      if (kind === 'no-op') {
        lab.keeper('skip', RUN, 'no-op', 'none');
        expected.push([String(n), 'no-op', '-']);
        continue;
      }
      if (kind === 'user-commit') {
        lab.write('user.txt', `${log.length}\n`);
        lab.git('add', 'user.txt');
        lab.git('commit', '-qm', 'docs: mine');
        if (lab.keeper('resume', RUN).code !== 0) return `resume after a user commit failed (${log})`;
        n--;
        continue;
      }
      const same = value === String(best);
      if (kind === 'scorer') {
        lab.write('score.cjs', `console.log(${n}000)\n`);
        lab.git('commit', '-qm', 'experiment: scorer', '--', 'score.cjs');
      } else if (same) {
        n--;
        continue;
      } else {
        lab.commit(value);
      }
      const tried = lab.head();
      lab.keeper('try', RUN, `try ${n}`);
      if (stops && int(2)) {
        // Put the disk back to a moment when the script was killed.
        const at = ['attempt', 'result'][int(2)];
        const undone = at === 'result' && int(2);
        log.push(`stop at ${at}${undone ? ' after the undo' : ''}`);
        lab.cutRecordAfter(at);
        if (!undone) lab.git('reset', '-q', '--soft', tried);
        if (!undone) lab.git('restore', '--staged', '--worktree', '--', 'value.txt', 'score.cjs');
        if (int(2)) fs.appendFileSync(lab.path(`${RUN}/loop-record.jsonl`), '{"type":"re');
        const again = lab.keeper('resume', RUN);
        if (again.code !== 0) return `resume failed (${log}): ${again.out}`;
      }
      const number = Number(value);
      const wins = kind === 'number' && (lower ? number < best : number > best);
      if (wins) best = number;
      const status = kind === 'crash' ? 'crash' : wins ? 'keep' : 'discard';
      expected.push([String(n), status, kind === 'number' ? value : '-']);
      if (lab.read('value.txt') !== `${best}\n`) return `value.txt is ${lab.read('value.txt').trim()}, best is ${best} (${log})`;
    }
    const rows = lab.rows().map((r) => [r.iteration, r.status, r.metric]);
    if (JSON.stringify(rows) !== JSON.stringify(expected)) return `rows ${JSON.stringify(rows)}, expected ${JSON.stringify(expected)} (${log})`;
    if (lab.read('other.txt') !== 'unsaved\n' || lab.read('notes.md') !== 'untracked\n') return `user work was changed (${log})`;
    if (log.some((l) => l.startsWith('user-commit')) && !lab.has('user.txt')) return `a user commit was undone (${log})`;
    if (lab.git('diff', 'HEAD', '--name-only') !== 'other.txt') return `the tree is not clean (${log})`;
    return null;
  } finally {
    lab.remove();
  }
}

const PROPERTIES = [
  ['keep and undo follow the rules and leave user work alone', false],
  ['a stop at any point loses and repeats no row', true],
];

const [index, seed, cases] = process.argv.slice(2).map(Number);
const [name, stops] = PROPERTIES[index];
const random = prng(seed);
let failure = null;
let count = 0;
while (count < cases && !failure) {
  count++;
  failure = play(random, stops);
}
const detail = (failure || '').replace(/\s+/g, ' ');
console.log([failure ? 'FAIL' : 'PASS', `scorekeeper: ${name}`, count, detail].join('\t'));
console.log('DONE');
