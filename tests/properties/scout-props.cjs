'use strict';

// Seeded property and fuzz checks for the scout-block path logic.
// The Claude hook and the Pi port both run these through a small adapter:
//   adapter.blocked(command, cwd) -> boolean
//   adapter.extract(command, cwd) -> string[]

const path = require('path');

function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALLOWED_DIRS = ['src', 'lib', 'tests', 'docs', 'app', 'pkg', 'scripts', 'sub'];
const BLOCKED_DIRS = ['node_modules', 'dist', 'build', 'coverage', '.venv', '__pycache__', 'secret-dir'];
const FILES = ['a.js', 'b.ts', 'main.py', 'x.json', 'notes.md'];
const LOG_NAMES = ['run', 'test', 'debug', 'app', 'server-2026'];
const LOG_READERS = ['cat', 'tail -3', 'head -n 5', 'less', 'wc -l', 'grep -n error'];
const FUZZ_CHARS = 'ab./~-_ $&|;()<>\'"`\\*?\n\t{}[]=!#%^@:,+cdnu\u00e9\u4e2d\ud83d\ude00';

function run({ adapter, root, other, seed, cases }) {
  const rand = prng(seed);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const allowedPath = (depth) => Array.from({ length: depth }, () => pick(ALLOWED_DIRS)).join('/');
  const results = [];
  const check = (name, fn) => {
    let failure = null;
    let count = 0;
    for (let i = 0; i < cases && !failure; i++) {
      count++;
      try {
        failure = fn();
      } catch (error) {
        failure = `threw ${error && error.message}`;
      }
    }
    results.push({ name, count, failure });
  };

  // After a cd, a path is checked where the cd leads and, in case the cd did not run, where it started.
  check('cd D && cat P blocks exactly when cat D/P, cat P or cd D does', () => {
    const dir = rand() < 0.5 ? allowedPath(1 + Math.floor(rand() * 2)) : `${allowedPath(1)}/${pick(BLOCKED_DIRS)}`;
    const up = rand() < 0.3 ? '../' : '';
    const file = `${up}${rand() < 0.3 ? `${pick(BLOCKED_DIRS)}/` : ''}${pick(FILES)}`;
    const viaCd = adapter.blocked(`cd ${dir} && cat ${file}`, root);
    const joined = adapter.blocked(`cat ${dir}/${file}`, root);
    const either = joined || adapter.blocked(`cat ${file}`, root) || adapter.blocked(`cd ${dir}`, root);
    return viaCd === either ? null : `cd ${dir} && cat ${file}: ${viaCd}, expected ${either}`;
  });

  // An absolute cd moves every later relative path to that folder.
  check('cd /abs && cat P blocks exactly when cat /abs/P or cat P does', () => {
    const base = pick([root, other, path.join(root, pick(ALLOWED_DIRS))]);
    const file = `${rand() < 0.4 ? `${pick(BLOCKED_DIRS)}/` : ''}${pick(FILES)}`;
    const viaCd = adapter.blocked(`cd ${base} && cat ${file}`, root);
    const either = adapter.blocked(`cat ${path.join(base, file)}`, root) || adapter.blocked(`cat ${file}`, root);
    return viaCd === either ? null : `cd ${base} && cat ${file}: ${viaCd}, expected ${either}`;
  });

  // Log files are output, never a blocked folder.
  check('log files are never blocked, also after cd', () => {
    const prefix = rand() < 0.5 ? `cd ${pick([allowedPath(1), other, root])} && ` : '';
    const dir = rand() < 0.5 ? `${allowedPath(1 + Math.floor(rand() * 2))}/` : '';
    const up = rand() < 0.3 ? '../' : '';
    const log = `${up}${dir}${pick(LOG_NAMES)}.log`;
    const command = rand() < 0.4
      ? `${prefix}${pick(['npm test', 'make', 'pytest -q'])} ${pick(['>', '>>', '2>'])} ${log}`
      : `${prefix}${pick(LOG_READERS)} ${log}`;
    return adapter.blocked(command, root) ? `blocked: ${command}` : null;
  });

  // A blocked folder stays blocked however the path reaches it.
  check('blocked folders stay blocked after cd', () => {
    const from = allowedPath(1 + Math.floor(rand() * 2));
    const ups = '../'.repeat(from.split('/').length);
    const target = `${ups}${pick(BLOCKED_DIRS)}/${pick(FILES)}`;
    const sep = pick([' && ', '; ', ' || ']);
    const command = `cd ${from}${sep}cat ${target}`;
    return adapter.blocked(command, root) ? null : `allowed: ${command}`;
  });

  // Random shell text never makes the parser throw.
  check('random command text never throws', () => {
    const length = Math.floor(rand() * 60);
    let command = '';
    for (let i = 0; i < length; i++) command += FUZZ_CHARS[Math.floor(rand() * FUZZ_CHARS.length)];
    if (rand() < 0.5) command = `cd ${command} && cat ${command}`;
    const tokens = adapter.extract(command, root);
    if (!Array.isArray(tokens) || tokens.some((t) => typeof t !== 'string')) return `bad tokens for ${JSON.stringify(command)}`;
    adapter.blocked(command, root);
    return null;
  });

  return results;
}

module.exports = { run, prng };
