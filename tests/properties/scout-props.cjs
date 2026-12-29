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

// [blocked, command]. A cd counts inside its own scope and never after it.
const SCOPE_CASES = [
  [false, '(cd node_modules && ls); cat index.js'],
  [false, '(cd node_modules && ls) && cat index.js'],
  [false, '(cd dist && ls -la) ; cat src/a.js'],
  [false, "bash -c 'cd node_modules && ls'; cat index.js"],
  [false, 'sh -c "cd node_modules && ls"; cat index.js'],
  [false, 'cd node_modules & cat index.js'],
  [false, 'x=$(cd dist && pwd); cat package.json'],
  [false, '(cd src && ls); cat index.js'],
  [false, 'cd ~/node_modules && cat index.js'],
  // A background job is the whole list before `&`, over line breaks and groups too.
  [false, 'cd node_modules && ls & cat index.js'],
  [false, 'true &&\ncd node_modules & cat index.js'],
  [false, 'cd node_modules &&\nls & cat index.js'],
  [false, 'cd node_modules &&\n\nls & cat index.js'],
  [false, 'cd node_modules && ls |\nwc & cat index.js'],
  [false, 'ls &>x cd node_modules; cat index.js'],
  [false, 'pushd node_modules &>/dev/null; popd; cat index.js'],
  [false, '(cd node_modules; ls) & cat index.js'],
  [false, "eval 'cd node_modules & ls'; cat index.js"],
  // Pipeline stages, grouped commands, functions and commands run by another program.
  [false, 'cd node_modules | cat index.js; cat index.js'],
  [false, 'ls | cd node_modules; cat index.js'],
  [false, 'ls |& cd node_modules; cat index.js'],
  [false, 'ls | while read f; do cd node_modules; done; cat index.js'],
  // A `}` inside an array does not end the braces around it.
  [false, '{ x=(a\n}\n); cd node_modules; } | wc -l; cat index.js'],
  [false, 'if true; then cd node_modules; fi | wc -l; cat index.js'],
  [false, 'until cd node_modules; do ls; done | wc -l; cat index.js'],
  [false, 'for d in 1; do cd node_modules; done | wc -l; cat index.js'],
  [false, 'for done in 1; do cd node_modules; done | wc -l; cat index.js'],
  [false, 'select d in 1; do cd node_modules; done | wc -l; cat index.js'],
  [false, '(case $x in a) cd node_modules;; esac; cd node_modules); cat index.js'],
  [false, 'sudo cd node_modules; cat index.js'],
  [false, 'env cd node_modules; cat index.js'],
  [false, 'nohup cd node_modules; cat index.js'],
  [false, 'exec cd node_modules; cat index.js'],
  [false, 'xargs cd node_modules < list; cat index.js'],
  [false, "find . -exec cd node_modules ';'; cat index.js"],
  [false, "env -S 'cd node_modules'; cat index.js"],
  [false, 'bash <<EOF\ncd node_modules\nEOF\ncat index.js'],
  // The folder at the point of use counts, not the one a later cd leads to.
  [false, 'x=$(cat index.js); cd node_modules'],
  [false, 'bash <<EOF; cd node_modules\ncat index.js\nEOF'],
  [false, 'bash <<EOF; cd node_modules; x=$(ls)\ncat index.js\nEOF'],
  [false, 'bash <<E$x; cat index.js\ncd node_modules\nE'],
  [false, 'cd node_modules $(cat index.js)'],
  [false, 'cat <<EOF\ncat node_modules/x.js\nEOF'],
  [false, "cd node_modules && sh -c 'cd ../src && cat a.js'"],
  [false, "cd node_modules && eval 'cd ../src && cat a.js'"],
  [false, 'pushd node_modules; (popd; cat index.js)'],
  [false, 'go() { cd node_modules; }; cat index.js'],
  [false, 'go ( )\n{\ncd node_modules\n}\ncat index.js'],
  [false, 'function go { cd node_modules; ls; }; cat index.js'],
  [false, 'function go {\ncd node_modules\n}\ncat index.js'],
  [false, 'function go()\n{\ncd node_modules\n}\ncat index.js'],
  [false, '{ cd node_modules; } & cat index.js'],
  [false, '({ cd node_modules; }); cat index.js'],
  [false, '{ cd node_modules; cd ..; }; cat index.js'],
  // Braces, if, loops and case run in the current shell, so their cd carries on.
  [true, '{ cd node_modules; ls; }; cat x.js'],
  [true, 'if true; then cd node_modules; fi; cat x.js'],
  [true, 'for done in 1; do cd node_modules; done; cat x.js'],
  [true, 'while true; do cd node_modules; break; done; cat x.js'],
  [true, 'until cd node_modules; do ls; done; cat x.js'],
  [true, 'select d in 1; do cd node_modules; done; cat x.js'],
  [true, 'case $x in a) cd node_modules;; esac; cat x.js'],
  [true, '{ { cd node_modules; }; }; cat x.js'],
  [true, 'go() { ls; }; { cd node_modules; }; cat x.js'],
  [true, 'x=(); { cd node_modules; }; cat x.js'],
  // popd with nothing pushed fails and stays where it is.
  [true, 'cd node_modules; popd; cat x.js'],
  // Inside its scope, and with no scope, the cd still counts.
  [true, '(cd node_modules && cat x.js)'],
  [true, "sh -c 'cd node_modules && cat x.js'"],
  [true, 'bash -c "cd node_modules; cat x.js"; ls'],
  [true, 'cd node_modules && cat x.js & ls'],
  [true, 'x=$(cd node_modules && cat x.js)'],
  [true, '{ cd node_modules; cat x.js; }'],
  [true, 'if true; then cd node_modules; cat x.js; fi'],
  [true, 'cd node_modules && (cat x.js)'],
  [true, "cd node_modules && sh -c 'cat x.js'"],
  [true, 'cd node_modules; x=$(cat x.js)'],
  [true, 'cd node_modules && (cd ..); cat x.js'],
  [true, "cd node_modules; sh -c 'cd ..'; cat x.js"],
  [true, 'cd node_modules; cd .. & cat x.js'],
  [true, 'cd node_modules; (popd); cat x.js'],
  [true, 'pushd node_modules; (popd); cat x.js'],
  [true, 'pushd node_modules; pushd ../src; (popd); popd; cat x.js'],
  [true, 'pushd node_modules; pushd ../src; (popd; cat x.js)'],
  [true, 'pushd node_modules; pushd ../src; true && popd\nls & cat x.js'],
  [true, 'true && cd node_modules\nls & cat x.js'],
  [true, 'ls || cd node_modules; cat x.js'],
  [true, 'ls | wc && cd node_modules; cat x.js'],
  [true, 'cd env && cat x.js'],
  [true, 'bash <<EOF\ncat node_modules/x.js\nEOF'],
  [true, 'bash <<E$x\ncat node_modules/x.js'],
  [true, 'cat <<EOF\ncat node_modules/x.js'],
  [true, 'ls & cd node_modules && cat x.js'],
  [true, 'ls | wc; cd node_modules && cat x.js'],
  [true, '(ls); cd node_modules && cat x.js'],
  [true, 'if true; then ls; fi; cd node_modules && cat x.js'],
  [true, "eval 'cd node_modules' && cat x.js"],
  [true, 'command cd node_modules && cat x.js'],
  [true, 'cd node_modules &>/dev/null && cat x.js'],
  [true, 'cd node_modules &&\n\ncat x.js'],
  [true, "sh -c 'cat node_modules/x.js'"],
  [true, "eval 'cat node_modules/x.js'"],
];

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

  const wrong = SCOPE_CASES.filter(([blocked, command]) => adapter.blocked(command, root) !== blocked);
  results.push({
    name: 'a cd counts only inside its own scope',
    count: SCOPE_CASES.length,
    failure: wrong.length ? JSON.stringify(wrong) : null,
  });

  // Random nested commands against a small model: a scope starts in the current folder.
  // Those in SCOPES hand nothing back; those in GROUPS run in the same shell, so their cd carries on.
  const quote = (text) => `'${text.replace(/'/g, "'\\''")}'`;
  const SCOPES = [
    (body) => `(${body})`,
    (body) => `sh -c ${quote(body)}`,
    (body) => `bash -c ${quote(body)}`,
    (body) => `x=$(${body})`,
    (body) => `(${body}) &`,
    (body) => `{ ${body}; } | wc -l`,
  ];
  const GROUPS = [
    (body) => `{ ${body}; }`,
    (body) => `if true; then ${body}; fi`,
    (body) => `for i in 1; do ${body}; done`,
  ];
  const reaches = (from, target) => [root, from].some((base) => adapter.blocked(`cat ${path.posix.join(base, target)}`, root));
  const script = (from, depth) => {
    let folder = from;
    let listStart = from;
    let blocked = false;
    let text = '';
    const steps = 1 + Math.floor(rand() * 3);
    for (let i = 0; i < steps; i++) {
      const roll = rand();
      let step;
      if (roll < 0.35 && depth < 3) {
        const inner = script(folder, depth + 1);
        const group = rand() < 0.3;
        step = pick(group ? GROUPS : SCOPES)(inner.text);
        if (group) folder = inner.folder;
        blocked = blocked || inner.blocked;
      } else if (roll < 0.7) {
        const dir = pick([...ALLOWED_DIRS, 'node_modules', 'dist', '..', '..']);
        step = `cd ${dir}`;
        if (dir === '..') blocked = blocked || reaches(folder, dir);
        folder = path.posix.join(folder, dir);
      } else {
        const file = pick(['a.js', '../a.js', 'src/a.js', '../src/a.js']);
        step = `cat ${file}`;
        blocked = blocked || reaches(folder, file);
      }
      // `a && b &` runs all of `a && b` in the background, so the folder goes back too.
      // Only a space may follow `&`, so `;` and `&&` are left out there.
      const background = step.endsWith('&');
      const separator = background ? ' ' : pick(['; ', ' && ', '\n']);
      if (background) folder = listStart;
      if (separator !== ' && ') listStart = folder;
      text += step + (i === steps - 1 ? '' : separator);
    }
    return { text: text.endsWith('&') ? `${text} true` : text, blocked, folder };
  };
  check('nested scopes agree with a model of where each command runs', () => {
    const { text, blocked } = script(root, 0);
    const got = adapter.blocked(text, root);
    return got === blocked ? null : `${JSON.stringify(text)}: ${got}, expected ${blocked}`;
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
