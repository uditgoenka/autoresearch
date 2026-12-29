'use strict';

// PreToolUse hook: blocks file access to directories matching .ckignore patterns.
// Fails open on any error — never blocks legitimate work due to hook malfunction.

const fs = require('fs');
const path = require('path');
const { isEnabled, isRunActive, safeParseStdin, log, block, failOpen, shellSegments } = require('./lib/ar-hook-utils.cjs');
const ignore = require('./lib/ignore.cjs');

const HOOK_NAME = 'scout-block';

const BASELINE_PATTERNS = [
  'node_modules/',
  '__pycache__/',
  '.git/',
  'dist/',
  'build/',
  'out/',
  'coverage/',
  '.next/',
  '.nuxt/',
  'venv/',
  '.venv/',
  'env/',
  '.terraform/',
  '.aws/',
  '.ssh/'
];

function findProjectRoot(startDir) {
  let dir = startDir;
  for (let i = 0; i < 20; i++) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return startDir;
}

function loadCkIgnore(projectRoot) {
  const ig = ignore();
  ig.add(BASELINE_PATTERNS);
  try {
    const ckPath = path.join(projectRoot, '.ckignore');
    const content = fs.readFileSync(ckPath, 'utf8');
    ig.add(content);
  } catch { /* no .ckignore — baseline only */ }
  return ig;
}

function relativeToRoot(filePath, projectRoot) {
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(process.cwd(), filePath);
  const rel = path.relative(projectRoot, abs);
  // If the path escapes the project root, use the absolute path for matching.
  return (rel.startsWith('..') ? abs : rel).replace(/\\/g, '/');
}

// Extract path-like tokens from a bash command string.
// Splits on spaces, pipes, semicolons, and common shell operators.
function isRemoteOperand(token) {
  if (/^[a-zA-Z]:[\\/]/.test(token)) return false;
  return /^[^/\s:]+(?:@[^/\s:]+)?:/.test(token);
}

// After `cd DIR`, later paths in the same scope (see shellSegments) are checked inside DIR
// and, in case the cd failed, in the folder the command started in. Tokens come back resolved.
function extractPathTokens(command, cwd = process.cwd()) {
  const tokens = [];
  const folders = new Map();
  const folderOf = (scope) => {
    let owner = scope;
    while (owner.parent && !owner.detached) owner = owner.parent;
    let folder = folders.get(owner);
    if (!folder) {
      const outer = owner.parent ? folderOf(owner.parent) : { followed: cwd, pushed: [] };
      folder = { followed: outer.followed, pushed: [...outer.pushed] };
      folders.set(owner, folder);
    }
    return folder;
  };
  for (const segmentTokens of shellSegments(command)) {
    const folder = folderOf(segmentTokens.scope);
    const bases = folder.followed === cwd ? [cwd] : [cwd, folder.followed];
    const push = (token) => { for (const base of bases) tokens.push({ token, base }); };
    const executable = path.basename(segmentTokens[0] || '');
    if (executable === 'popd') folder.followed = folder.pushed.pop() || folder.followed;
    if (executable === 'cd' || executable === 'pushd') {
      if (executable === 'pushd') folder.pushed.push(folder.followed);
      const target = segmentTokens.slice(1).find((t) => !t.startsWith('-'));
      // Targets the hook cannot know (no argument, $VAR, ~) keep the start folder only.
      folder.followed = target && !/^[$~]/.test(target) ? path.resolve(folder.followed, target) : cwd;
    }
    const remoteShell = executable === 'ssh' || executable === 'tsh';
    if (remoteShell) {
      const localPathOptions = new Set(['-i', '-F', '-E', '-S']);
      const optionsWithValue = new Set(['-B', '-b', '-c', '-D', '-e', '-I', '-J', '-L', '-l', '-m', '-O', '-p', '-Q', '-R', '-W', '-w']);
      for (let i = 1; i < segmentTokens.length; i++) {
        const token = segmentTokens[i];
        if (localPathOptions.has(token) && segmentTokens[i + 1]) {
          push(segmentTokens[++i]);
        } else if (/^-[iFES].+/.test(token)) {
          push(token.slice(2));
        } else if (token === '-o' && segmentTokens[i + 1]) {
          const value = segmentTokens[++i];
          const match = value.match(/^(?:IdentityFile|UserKnownHostsFile|GlobalKnownHostsFile|CertificateFile)(?:=|\s+)(.+)$/i);
          if (match) push(match[1]);
        } else if (/^-o(?:IdentityFile|UserKnownHostsFile|GlobalKnownHostsFile|CertificateFile)=/i.test(token)) {
          push(token.slice(token.indexOf('=') + 1));
        } else if (optionsWithValue.has(token)) {
          i += 1;
        } else if (!token.startsWith('-')) {
          break;
        }
      }
      continue;
    }
    if (['echo', 'printf'].includes(executable)) continue;
    const candidates = (executable === 'grep' || executable === 'sed' || executable === 'awk')
      ? segmentTokens.slice(2)
      : segmentTokens;
    for (const token of candidates) {
      if (segmentTokens.scripts?.includes(token)) continue;
      if (!isRemoteOperand(token)) push(token);
    }
  }
  return tokens.filter(({ token: t }) => {
    if (!t || t.startsWith('-')) return false;
    // A token looks like a path if it contains '/' or starts with '.' or contains a file extension
    return t.includes('/') || t.startsWith('.') || /\.[a-z]{1,6}$/.test(t);
  }).map(({ token, base }) => path.resolve(base, token));
}

function checkPath(filePath, ig, projectRoot) {
  if (!filePath || typeof filePath !== 'string') return null;
  const rel = relativeToRoot(filePath, projectRoot);
  if (ig.ignores(rel)) return rel;
  return null;
}

function main() {
  if (!isEnabled(HOOK_NAME)) {
    process.exit(0);
  }

  const stdin = safeParseStdin(HOOK_NAME);
  if (!stdin || !isRunActive(stdin)) {
    process.exit(0);
  }

  const { tool_name, tool_input } = stdin;
  if (!tool_input) {
    process.exit(0);
  }

  const projectRoot = findProjectRoot(process.cwd());
  const ig = loadCkIgnore(projectRoot);

  // Bash: smart token extraction with build-tool allowlist
  if (tool_name === 'Bash') {
    const command = tool_input.command || '';
    const pathTokens = extractPathTokens(command, process.cwd());
    for (const token of pathTokens) {
      const matched = checkPath(token, ig, projectRoot);
      if (matched) {
        log(HOOK_NAME, { action: 'block', tool: tool_name, path: token, matched });
        block(
          `BLOCKED: Access to '${matched}' denied by .ckignore\n\n` +
          `To allow, add to .ckignore: !${matched}`
        );
      }
    }
    process.exit(0);
  }

  // Structured tools: Read, Edit, Write, Glob, Grep
  const STRUCTURED_TOOLS = new Set(['Read', 'Edit', 'Write', 'Glob', 'Grep']);
  if (STRUCTURED_TOOLS.has(tool_name)) {
    const filePath = tool_input.file_path || tool_input.path || '';
    const matched = checkPath(filePath, ig, projectRoot);
    if (matched) {
      log(HOOK_NAME, { action: 'block', tool: tool_name, path: filePath, matched });
      block(
        `BLOCKED: Access to '${matched}' denied by .ckignore\n\n` +
        `To allow, add to .ckignore: !${matched}`
      );
    }
  }

  process.exit(0);
}

if (require.main === module) {
  try {
    main();
  } catch {
    failOpen(HOOK_NAME, 'internal-error');
  }
}

module.exports = { extractPathTokens, checkPath, loadCkIgnore, findProjectRoot };
