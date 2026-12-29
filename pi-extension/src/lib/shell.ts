// Shell tokenizer — ported from claude-plugin/hooks/lib/ar-hook-utils.cjs.
// Splits a shell command into segments of tokens, unwrapping wrappers
// (env/sudo/nohup/exec/command/builtin), sh -c, xargs, find -exec, eval,
// and $()/`` substitutions. Used by the guardrail hooks to inspect what a
// bash command actually does without executing it.

import { basename } from "node:path";

// A cd moves the commands after it only up to the end of its own scope. A detached
// scope starts in its parent's folder and hands nothing back; any other scope is the
// same place as its parent. `detached` can turn true late: `&` comes after its list.
export interface ShellScope {
  parent?: ShellScope;
  detached?: boolean;
}

export interface ShellSegment extends Array<string> {
  scope?: ShellScope;
  // Arguments that are shell text (`sh -c TEXT`); their commands follow as own segments.
  scripts?: string[];
}

export interface TokenizeResult {
  segments: ShellSegment[];
  // `at` is the number of segments that come before the substitution.
  substitutions: { text: string; at: number; scope: ShellScope }[];
}

const SHELL_KEYWORD =
  /^(?:if|then|elif|else|fi|while|until|do|done|for|case|esac|select|time|!|\{|\})$/;
const GROUP_END: Record<string, string> = {
  "{": "}",
  if: "fi",
  while: "done",
  until: "done",
  for: "done",
  select: "done",
  case: "esac",
};

function childScope(parent: ShellScope, detached = false): ShellScope {
  return { parent, detached };
}

function tokenizeShell(command: string, root: ShellScope): TokenizeResult {
  const segments: ShellSegment[] = [];
  const substitutions: TokenizeResult["substitutions"] = [];
  let tokens: string[] = [];
  let token = "";
  let quote = "";
  let lineStart = true;
  // Heredocs started on one line are read one after another, so their end words
  // wait in order. `strip` marks <<-, which drops leading tabs before comparing.
  const heredocs: { word: string; strip: boolean; at: number; scope: ShellScope }[] = [];
  let heredocBody = "";
  // bash reads `&>` as one redirect; sh reads the `&` as "run in the background".
  // Both readings are checked: the line goes on with the redirect, the part before
  // `&` is checked on its own, and so is the part from `&>` on.
  const forks: number[] = [];
  let ampRedirect = false;
  // A heredoc body is data unless a shell may read it (`bash <<EOF`, `cat <<EOF | sh`).
  // Then it is checked on its own, like $(...), so a quote in it cannot hide later lines.
  const shellFed = /(?:^|[\s|;&(/])(?:ba|z|da|k|fi)?sh(?=[\s;|&)<]|$)/.test(command);

  const pushToken = () => {
    if (token) tokens.push(token);
    token = "";
  };
  // A list is `a && b | c`; a stage is one command or group in it.
  let list = childScope(root);
  let stage = childScope(list);
  let joined = false;
  const groups: { end: string; list: ShellScope; stage: ShellScope }[] = [];
  // Only `( )` runs in a subshell; `{ }`, if, loops and case run in the current shell.
  // A function body does not run where it is defined, so its cd does not count there.
  let functionBody = false;
  const openGroup = (end: string) => {
    groups.push({ end, list, stage });
    list = childScope(childScope(stage, functionBody || end === ")"));
    functionBody = false;
    stage = childScope(list);
  };
  // The `)` of a case pattern closes nothing, and no keyword closes a `(`.
  const closeGroup = (end: string) => {
    for (let g = groups.length - 1; g >= 0; g--) {
      if (groups[g].end === end) {
        ({ list, stage } = groups[g]);
        groups.length = g;
        return;
      }
      if (groups[g].end === (end === ")" ? "esac" : ")")) return;
    }
  };
  const addSegment = (words: string[], scope: ShellScope) => {
    if (words.length) segments.push(Object.assign(words, { scope }));
  };
  const addSubstitution = (text: string) => {
    substitutions.push({ text, at: segments.length, scope: childScope(stage, true) });
  };
  const addHeredocBody = () => {
    const { at, scope } = heredocs[0];
    if (heredocBody) substitutions.push({ text: heredocBody, at, scope });
  };
  const pushSegment = () => {
    pushToken();
    if (tokens[0] === "function") functionBody = true;
    for (const word of tokens[0] === "function" ? tokens.slice(2) : tokens) {
      if (!SHELL_KEYWORD.test(word)) break;
      if (GROUP_END[word]) openGroup(GROUP_END[word]);
      else closeGroup(word);
      // The next word is a name or a value, not a command.
      if (/^(?:for|select|case)$/.test(word)) break;
    }
    addSegment(tokens, stage);
    for (const at of forks) addSegment(tokens.slice(at), childScope(stage, true));
    forks.length = 0;
    tokens = [];
  };

  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (heredocs.length && lineStart) {
      const lineEnd = command.indexOf("\n", i);
      const end = lineEnd === -1 ? command.length : lineEnd;
      const line = command.slice(i, end);
      // Bash ends a heredoc only on a line that equals the word exactly.
      if ((heredocs[0].strip ? line.replace(/^\t+/, "") : line) === heredocs[0].word) {
        if (shellFed) addHeredocBody();
        heredocs.shift();
        heredocBody = "";
      } else heredocBody += line + "\n";
      i = lineEnd === -1 ? command.length : lineEnd;
      lineStart = true;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      if (i + 1 < command.length) token += command[++i];
      continue;
    }
    if (char === "'" || char === '"') {
      if (!quote) quote = char;
      else if (quote === char) quote = "";
      else token += char;
      continue;
    }
    if (char === "$" && command[i + 1] === "(" && quote !== "'") {
      let depth = 1;
      let inner = "";
      let innerQuote = "";
      i += 2;
      for (; i < command.length && depth > 0; i++) {
        const current = command[i];
        if (current === "\\" && innerQuote !== "'" && i + 1 < command.length) {
          inner += current + command[++i];
        } else if (current === "'" || current === '"') {
          if (!innerQuote) innerQuote = current;
          else if (innerQuote === current) innerQuote = "";
          inner += current;
        } else if (!innerQuote && current === "(") {
          depth += 1;
          inner += current;
        } else if (!innerQuote && current === ")" && --depth === 0) {
          break;
        } else {
          inner += current;
        }
      }
      i -= 1;
      addSubstitution(inner);
      token += "$()";
      continue;
    }
    if (char === "`" && quote !== "'") {
      let inner = "";
      for (i += 1; i < command.length && command[i] !== "`"; i++) {
        if (command[i] === "\\" && i + 1 < command.length)
          inner += command[i++] + command[i];
        else inner += command[i];
      }
      addSubstitution(inner);
      token += "``";
      continue;
    }
    if (!quote && /[\t ]/.test(char)) {
      pushToken();
      continue;
    }
    if (!quote && char === "#" && !token) {
      pushSegment();
      const lineEnd = command.indexOf("\n", i);
      if (lineEnd === -1) break;
      i = lineEnd - 1;
      lineStart = true;
      continue;
    }
    if (!quote && char === "&" && command[i + 1] === ">") {
      pushToken();
      addSegment([...tokens], childScope(stage, true));
      ampRedirect = true;
      continue;
    }
    if (
      !quote &&
      (char === "\n" ||
        char === ";" ||
        char === "|" ||
        char === "&" ||
        char === "(" ||
        char === ")")
    ) {
      const emptyLine = char === "\n" && !tokens.length && !token;
      pushSegment();
      const doubled = (char === "|" || char === "&") && command[i + 1] === char;
      if (doubled) {
        i += 1;
        stage = childScope(list);
      } else if (char === "(") {
        openGroup(")");
      } else if (char === ")") {
        closeGroup(")");
        // `name()` starts a function; `name=()` is an empty array.
        if (/[^\s=]\s*\(\s*$/.test(command.slice(0, i))) functionBody = true;
      } else if (char === "|") {
        if (command[i + 1] === "&") i += 1;
        // Every stage of a pipeline can run in its own subshell.
        stage.detached = true;
        stage = childScope(list, true);
      } else if (!(joined && emptyLine)) {
        // `a && b &` runs all of `a && b` in the background.
        if (char === "&") list.detached = true;
        list = childScope(list.parent!);
        stage = childScope(list);
      }
      joined = doubled || char === "|" || (joined && emptyLine);
      lineStart = char === "\n";
      continue;
    }
    if (!quote && (char === "<" || char === ">")) {
      pushToken();
      let redirect = (ampRedirect ? "&" : "") + char;
      if (ampRedirect) forks.push(tokens.length);
      ampRedirect = false;
      while (command[i + 1] === redirect.slice(-1)) redirect += command[++i];
      // <>, <&, >& and >| are one operator, so `>&2 rm` keeps rm out of the command slot.
      if (/^[<>]$/.test(redirect) && /[&|>]/.test(command[i + 1] || "")) redirect += command[++i];
      tokens.push(redirect);
      // A redirect is part of the line, so a heredoc body starts only at the next line.
      lineStart = false;
      if (redirect === "<<") {
        let next = i + 1;
        // `<<-` strips leading tabs from the body; the delimiter follows the dash.
        const strip = command[next] === "-";
        if (strip) next += 1;
        while (/[\t ]/.test(command[next] || "")) next += 1;
        const match = command
          .slice(next)
          .match(/^(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^ \t\n;|&<>()'"\\])+/);
        const end = next + (match ? match[0].length : 0);
        // A word the pattern cannot read to its end (one split by a backslash-newline,
        // for example, or E$(x), which bash keeps whole) gets an end line no line can
        // equal, so the rest is checked.
        if (
          (command[end] !== undefined && !/[ \t\n;|&<>)]/.test(command[end])) ||
          /[$`]/.test(match ? match[0] : "")
        ) {
          heredocs.push({ word: "\n", strip, at: segments.length, scope: childScope(stage, true) });
        } else if (match) {
          // Remove quotes as bash does: single quotes keep everything, double quotes
          // unescape only $ ` " \, and an unquoted backslash keeps the next character.
          const word = match[0].replace(
            /'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)/g,
            (_m: string, sq?: string, dq?: string, esc?: string) =>
              sq ?? (dq !== undefined ? dq.replace(/\\([$`"\\])/g, "$1") : (esc ?? "")),
          );
          heredocs.push({ word, strip, at: segments.length, scope: childScope(stage, true) });
        }
      }
      continue;
    }
    token += char;
    lineStart = false;
  }
  pushSegment();
  // A heredoc with no end line runs to the end of the command; check it so a
  // misread delimiter cannot hide later lines.
  if (heredocs.length) addHeredocBody();
  return { segments, substitutions };
}

const REDIRECT = /^&?[<>]+[&|]?$/;

function unwrapCommand(tokens: string[]): string[] {
  let index = 0;
  const moved: string[] = [];
  while (index < tokens.length) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) {
      index += 1;
      continue;
    }
    // A redirect may come before the name (`<<EOF rm ...`, `2>/dev/null rm ...`). Skip
    // it, its file number and its target, but keep them for the path checks.
    const fd = /^\d+$/.test(tokens[index]) && REDIRECT.test(tokens[index + 1] || "") ? 1 : 0;
    if (REDIRECT.test(tokens[index + fd] || "")) {
      moved.push(...tokens.slice(index, index + fd + 2));
      index += fd + 2;
      continue;
    }
    const executable = basename(tokens[index]).toLowerCase();
    if (
      executable === "command" ||
      executable === "builtin" ||
      executable === "nohup" ||
      executable === "exec"
    ) {
      index += 1;
      while (tokens[index] && tokens[index].startsWith("-")) index += 1;
      continue;
    }
    if (executable === "env") {
      index += 1;
      while (tokens[index]) {
        const option = tokens[index];
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(option)) index += 1;
        else if (option === "-S" || option === "--split-string") return [];
        else if (["-u", "--unset", "-C", "--chdir"].includes(option)) index += 2;
        else if (option.startsWith("-")) index += 1;
        else break;
      }
      continue;
    }
    if (executable === "sudo") {
      index += 1;
      const optionsWithValue = new Set([
        "-C",
        "-D",
        "-g",
        "-h",
        "-p",
        "-R",
        "-r",
        "-T",
        "-t",
        "-U",
        "-u",
        "--chdir",
        "--close-from",
        "--group",
        "--host",
        "--prompt",
        "--role",
        "--type",
        "--user",
      ]);
      while (tokens[index] && tokens[index].startsWith("-")) {
        const option = tokens[index++];
        if (optionsWithValue.has(option)) index += 1;
      }
      continue;
    }
    break;
  }
  return tokens.slice(index).concat(moved);
}

// Segments come in the order the shell reaches them, each with the scope it runs in.
export function shellSegments(
  command: string,
  depth = 0,
  root: ShellScope = { detached: true },
): ShellSegment[] {
  if (depth > 8 || typeof command !== "string") return [];
  const parsed = tokenizeShell(command, root);
  const segments: ShellSegment[] = [];
  const substitutions = parsed.substitutions.sort((a, b) => a.at - b.at);
  const addSubstitutions = (before: number) => {
    while (substitutions.length && substitutions[0].at <= before) {
      const { text, scope } = substitutions.shift()!;
      segments.push(...shellSegments(text, depth + 1, scope));
    }
  };
  for (const [index, original] of parsed.segments.entries()) {
    addSubstitutions(index);
    let scope = original.scope!;
    if (basename(original[0] || "").toLowerCase() === "env") {
      const splitIndex = original.findIndex(
        (item) => item === "-S" || item === "--split-string",
      );
      if (splitIndex >= 0 && original[splitIndex + 1]) {
        segments.push(...shellSegments(original[splitIndex + 1], depth + 1, childScope(scope, true)));
        continue;
      }
    }
    let tokens = unwrapCommand(original);
    if (!tokens.length) continue;
    while (tokens.length && SHELL_KEYWORD.test(tokens[0])) tokens = tokens.slice(1);
    if (!tokens.length) continue;
    // Another program runs the command, so a cd in it moves nothing here.
    const wrappers = original.slice(0, original.indexOf(tokens[0]));
    if (wrappers.some((word) => /^(?:sudo|env|nohup|exec)$/.test(basename(word)))) scope = childScope(scope, true);
    const segment: ShellSegment = Object.assign(tokens, { scope });
    segments.push(segment);
    const executable = basename(tokens[0]).toLowerCase();
    if (["sh", "bash", "dash", "zsh", "ksh"].includes(executable)) {
      const commandIndex = tokens.findIndex(
        (item, index) =>
          index > 0 && (/^-[^-]*c/.test(item) || item === "--command"),
      );
      if (commandIndex >= 0 && tokens[commandIndex + 1]) {
        segment.scripts = [tokens[commandIndex + 1]];
        segments.push(...shellSegments(tokens[commandIndex + 1], depth + 1, childScope(scope, true)));
      }
    }
    if (executable === "xargs") {
      let commandIndex = 1;
      while (tokens[commandIndex] && tokens[commandIndex].startsWith("-")) {
        const option = tokens[commandIndex++];
        if (
          [
            "-a",
            "--arg-file",
            "-d",
            "--delimiter",
            "-E",
            "-I",
            "--replace",
            "-L",
            "--max-lines",
            "-n",
            "--max-args",
            "-P",
            "--max-procs",
            "-s",
            "--max-chars",
          ].includes(option)
        )
          commandIndex += 1;
      }
      if (tokens[commandIndex]) segments.push(Object.assign(tokens.slice(commandIndex), { scope: childScope(scope, true) }));
    }
    if (executable === "find") {
      for (let i = 1; i < tokens.length; i++) {
        if (
          (tokens[i] === "-exec" || tokens[i] === "-execdir") &&
          tokens[i + 1]
        ) {
          const end = tokens.findIndex(
            (item, index) => index > i && (item === ";" || item === "+"),
          );
          segments.push(Object.assign(tokens.slice(i + 1, end === -1 ? undefined : end), { scope: childScope(scope, true) }));
        }
      }
    }
    if (executable === "eval" && tokens[1]) {
      segment.scripts = tokens.slice(1);
      segments.push(...shellSegments(tokens.slice(1).join(" "), depth + 1, scope));
    }
  }
  return segments;
}
