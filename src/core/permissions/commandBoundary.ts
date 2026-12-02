/**
 * Best-effort command boundary detection.
 *
 * Extracts the *write targets* of a shell command (output redirects, cp/mv
 * destinations, tee targets) and decides whether the command writes outside the
 * working directories. Used only to drive the confirm/review decision — it is
 * deliberately conservative (only flags 'outside' when confident) so benign
 * in-workspace commands are never over-prompted. The real enforcement floor for
 * commands is the OS sandbox, not this parser.
 */

import { commandWritableDirectories, isInsideWorkingDirs } from './workingDirs';
import type { AuthorizationScopeId } from '../tools/pathSafety';

export type CmdBoundary = 'inside' | 'outside' | 'unknown';

/** Strip one layer of matching surrounding quotes. */
function unquote(token: string): string {
  if (token.length >= 2) {
    const first = token[0];
    const last = token[token.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return token.slice(1, -1);
    }
  }
  return token;
}

/** Resolve a raw path token to an absolute, normalized path. Returns null if it can't be resolved. */
function resolvePath(raw: string, cwd: string | undefined, home: string): string | null {
  let p = unquote(raw.trim());
  if (!p) return null;

  const isWindowsAbsolute = /^[A-Za-z]:[\\/]/.test(p);
  if (p === '~' || p.startsWith('~/')) {
    p = home + p.slice(1);
  } else if (p.startsWith('/') || isWindowsAbsolute) {
    // absolute — keep
  } else {
    // relative — needs cwd to resolve
    if (!cwd) return null;
    p = cwd + '/' + p;
  }

  // Normalize separators and resolve . / .. segments
  p = p.replace(/\\/g, '/').replace(/\/+/g, '/');
  const parts = p.split('/');
  const out: string[] = [];
  for (const seg of parts) {
    if (seg === '..') out.pop();
    else if (seg !== '.' && seg !== '') out.push(seg);
  }
  if (out[0] && /^[A-Za-z]:$/.test(out[0])) {
    return out.join('/');
  }
  return '/' + out.join('/');
}

/** Commands whose destination/path arguments represent a write/delete. */
const WRITE_DEST_COMMANDS = new Set(['cp', 'mv', 'tee', 'install']);

/**
 * Extract write-target path tokens from a command.
 * Focused on the vectors where "safe content escapes the workspace":
 * output redirections, and cp/mv/tee destinations.
 */
function extractWriteTargets(command: string): string[] {
  const targets: string[] = [];

  // Output redirections: > file, >> file. The optional fd is consumed by \d?
  // before '>', and '&' is excluded from the target, so '2>&1' captures nothing.
  const redirectRe = /(?:^|\s)\d?>>?\s*("[^"]+"|'[^']+'|[^\s|&;<>]+)/g;
  let m: RegExpExecArray | null;
  while ((m = redirectRe.exec(command)) !== null) {
    const tok = m[1];
    if (tok) targets.push(tok);
  }

  // cp/mv/tee destinations — operate on the first simple segment only
  // (compound commands with && / | are left as best-effort).
  const segment = command.split(/&&|\|\||\||;/)[0].trim();
  const tokens = segment.match(/"[^"]+"|'[^']+'|\S+/g) ?? [];
  const cmd = tokens[0];
  if (cmd && WRITE_DEST_COMMANDS.has(cmd)) {
    const args = tokens.slice(1).filter((t) => !t.startsWith('-'));
    if (cmd === 'tee') {
      targets.push(...args); // tee writes to all file args
    } else if (args.length >= 2) {
      const dest = args[args.length - 1]; // cp/mv/install: last arg is destination
      if (dest) targets.push(dest);
    }
  }

  return targets;
}

/** Split shell command segments without treating quoted control characters as operators. */
function splitUnquotedCommandSegments(command: string): string[] {
  return splitUnquoted(command, { pipes: true, newlines: false });
}

/**
 * Split a command line into its statements: the parts between `&&`, `||`,
 * `;`, `&` and line breaks, each pipeline kept whole. Quoted separators do not
 * split.
 */
export function splitCommandStatements(command: string): string[] {
  return splitUnquoted(command, { pipes: false, newlines: true });
}

function splitUnquoted(command: string, splitAt: { pipes: boolean; newlines: boolean }): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;

  const pushCurrent = () => {
    const segment = current.trim();
    if (segment) segments.push(segment);
    current = '';
  };

  for (let index = 0; index < command.length; index++) {
    const ch = command[index];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '|' && !splitAt.pipes && command[index + 1] !== '|') {
      current += ch; // a pipe inside one statement
      continue;
    }
    if (ch === ';' || ch === '|' || (ch === '\n' && splitAt.newlines)) {
      pushCurrent();
      if (ch !== '\n' && command[index + 1] === ch) index++;
      continue;
    }
    if (ch === '&' && current.endsWith('>')) {
      current += ch; // fd redirection such as 2>&1
      continue;
    }
    if (ch === '&') {
      pushCurrent();
      if (command[index + 1] === '&') index++;
      continue;
    }
    current += ch;
  }
  pushCurrent();
  return segments;
}

function simpleTokens(segment: string): string[] {
  return segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
}

function optionValue(args: string[], names: string[]): string | undefined {
  const foldedNames = names.map((name) => name.toLowerCase());
  for (let index = 0; index < args.length; index++) {
    const folded = args[index].toLowerCase();
    const exactIndex = foldedNames.indexOf(folded);
    if (exactIndex >= 0) return args[index + 1];
    for (const name of foldedNames) {
      if (folded.startsWith(`${name}=`)) return args[index].slice(name.length + 1);
    }
  }
  return undefined;
}

function positionalArgs(args: string[]): string[] {
  let afterDoubleDash = false;
  return args.filter((arg) => {
    if (arg === '--') {
      afterDoubleDash = true;
      return false;
    }
    return afterDoubleDash || !arg.startsWith('-');
  });
}

/** Words that only say how a command is run; the program is the word after them. */
const COMMAND_PREFIX_WORDS = new Set(['sudo', 'command', 'builtin', 'exec', 'nohup', 'time']);
/** Commands that copy or move onto their last argument. */
const COPY_COMMANDS = new Set(['cp', 'mv', 'install', 'ln', 'rsync', 'copy', 'move']);
/**
 * A destination that is the home folder or the fish config folder for certain:
 * the copy keeps the source's name there, so `cp dotfiles/.zshrc ~/` writes
 * `~/.zshrc`. Any other folder is left as written: `cp ~/.zshrc /tmp/` is a
 * backup of the script, not a write to it.
 */
const LOGIN_FOLDER_WORD = /^(?:~|\$HOME|\$\{HOME\}|\$env:USERPROFILE|%USERPROFILE%)(?:[\\/]\.config[\\/]fish)?[\\/]?$/i;

/** The files an in-place editor rewrites: `sed -i`, `perl -i`, `ruby -i`, `awk -i inplace`, `ed`, `ex`. */
function inPlaceEditTargets(commandName: string, args: string[]): string[] {
  const flags = args.filter((arg) => arg.startsWith('-'));
  // BSD `sed -i ''` passes an empty backup suffix: not a file.
  const positional = positionalArgs(args).map(unquote).filter(Boolean);
  if (commandName === 'sed' || commandName === 'gsed') {
    if (!flags.some((flag) => /^-[a-zA-Z]*i|^--in-place/.test(flag))) return [];
    // The first word is the script unless `-e` / `-f` gave it.
    const scriptGiven = flags.some((flag) => /^-[a-zA-Z]*[ef]|^--(?:expression|file)/.test(flag));
    return scriptGiven ? positional : positional.slice(1);
  }
  if (commandName === 'perl' || commandName === 'ruby') {
    return flags.some((flag) => /^-[a-zA-Z0-9]*i/.test(flag)) ? positional : [];
  }
  if (commandName === 'awk' || commandName === 'gawk') {
    return args.some((arg, index) => unquote(arg) === 'inplace' && /^(?:-i|--include)$/.test(args[index - 1] ?? ''))
      || args.some((arg) => /^--include=inplace$/.test(arg)) ? positional : [];
  }
  if (commandName === 'ed' || commandName === 'ex') return positional;
  return [];
}

/**
 * The words a command writes a file to, in every part of it: output
 * redirections, the destinations of `cp` / `mv` / `install` / `ln` / `rsync`
 * (and the file's own name there when the destination is the home folder), `tee`
 * and `dd of=`, the files an in-place editor rewrites (`sed -i`, `perl -i`,
 * `ruby -i`, `awk -i inplace`, `ed`, `ex`), and the PowerShell cmdlets that
 * write (`Set-Content`, `Add-Content`, `Out-File`, `New-Item`, `Copy-Item`,
 * `Move-Item`). Unquoted and unresolved: for rules that go by a file's name
 * wherever it is put (`commandSafety.ts`).
 *
 * Read from the command's text, so it is best effort: a script handed to an
 * interpreter (`python -c`, `sh -c`) or a name built from variables is not seen.
 */
export function commandWriteTargetWords(command: string): string[] {
  const targets = extractWriteTargets(command);

  for (const segment of splitUnquoted(command, { pipes: true, newlines: true })) {
    const tokens = simpleTokens(segment.replace(/^[({\s]+/, ''));
    while (tokens.length > 0 && (COMMAND_PREFIX_WORDS.has(tokens[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]))) tokens.shift();
    const commandName = unquote(tokens[0] ?? '').replace(/\\/g, '/').split('/').pop()?.toLowerCase();
    if (!commandName) continue;
    const args = tokens.slice(1);
    const positional = positionalArgs(args);

    if (COPY_COMMANDS.has(commandName) && positional.length >= 2) {
      const destination = unquote(positional[positional.length - 1]);
      targets.push(destination);
      if (LOGIN_FOLDER_WORD.test(destination)) {
        for (const source of positional.slice(0, -1)) {
          const name = unquote(source).split(/[\\/]/).pop();
          if (name) targets.push(`${destination.replace(/[\\/]$/, '')}/${name}`);
        }
      }
      continue;
    }
    if (commandName === 'tee') {
      targets.push(...positional);
      continue;
    }
    if (commandName === 'dd') {
      targets.push(...args.filter((arg) => arg.startsWith('of=')).map((arg) => arg.slice('of='.length)));
      continue;
    }
    targets.push(...inPlaceEditTargets(commandName, args));

    const pathOption = optionValue(args, ['-Path', '-LiteralPath', '-FilePath']);
    if (['new-item', 'set-content', 'add-content', 'out-file'].includes(commandName)) {
      const target = pathOption ?? positional[0];
      if (target) targets.push(target);
      continue;
    }
    if (['copy-item', 'move-item'].includes(commandName)) {
      const target = optionValue(args, ['-Destination']) ?? positional[1];
      if (target) targets.push(target);
    }
  }

  return targets.map(unquote);
}

/**
 * Extract direct write targets for the full/no-workspace hard-floor preflight.
 * This is intentionally separate from analyzeCommandBoundary: adding commands
 * here must not change standard/smart interactive confirmation behaviour.
 */
function extractFullNoWorkspaceWriteTargets(command: string): string[] {
  const targets = extractWriteTargets(command);

  for (const segment of splitUnquotedCommandSegments(command)) {
    const tokens = simpleTokens(segment);
    const rawCommand = unquote(tokens[0] ?? '').replace(/\\/g, '/');
    const commandName = rawCommand.split('/').pop()?.toLowerCase();
    if (!commandName) continue;
    const args = tokens.slice(1);
    const positional = positionalArgs(args);

    if (['touch', 'mkdir', 'md', 'rm', 'rmdir', 'unlink', 'del', 'erase'].includes(commandName)) {
      targets.push(...positional);
      continue;
    }
    if (['cp', 'mv', 'install', 'copy', 'move'].includes(commandName) && positional.length >= 2) {
      targets.push(positional[positional.length - 1]);
      continue;
    }
    if (commandName === 'tee') {
      targets.push(...positional);
      continue;
    }

    const pathOption = optionValue(args, ['-Path', '-LiteralPath', '-FilePath']);
    const destinationOption = optionValue(args, ['-Destination']);
    if (['new-item', 'set-content', 'add-content', 'clear-content', 'remove-item', 'out-file'].includes(commandName)) {
      const target = pathOption ?? positional[0];
      if (target) targets.push(target);
      continue;
    }
    if (['copy-item', 'move-item'].includes(commandName)) {
      const target = destinationOption ?? positional[1];
      if (target) targets.push(target);
    }
  }

  return targets;
}

function explicitAbuPathMentions(command: string, home: string): string[] {
  const normalizedCommand = command.replace(/\\/g, '/');
  const prefixes = [home, '~', '$HOME', '${HOME}', '%USERPROFILE%', '$env:USERPROFILE'];
  const results: string[] = [];

  for (const prefix of prefixes) {
    const needle = `${prefix}/.abu`;
    const foldedCommand = normalizedCommand.toLowerCase();
    const foldedNeedle = needle.toLowerCase();
    let start = foldedCommand.indexOf(foldedNeedle);
    while (start >= 0) {
      let end = start + needle.length;
      while (end < normalizedCommand.length && !/[\s"'`;&|<>()]/.test(normalizedCommand[end])) end++;
      const suffix = normalizedCommand.slice(start + prefix.length, end);
      results.push(`${home}${suffix}`);
      start = foldedCommand.indexOf(foldedNeedle, end);
    }
  }

  return results;
}

function resolveFullNoWorkspacePath(
  raw: string,
  cwd: string | undefined,
  home: string,
): string | null {
  let expanded = unquote(raw.trim()).replace(/\\/g, '/');
  const appData = `${home}/AppData/Roaming`;
  const replacements: Array<[RegExp, string]> = [
    [/^\$\{home\}(?=\/|$)/i, home],
    [/^\$home(?=\/|$)/i, home],
    [/^\$env:userprofile(?=\/|$)/i, home],
    [/^%userprofile%(?=\/|$)/i, home],
    [/^\$env:appdata(?=\/|$)/i, appData],
    [/^%appdata%(?=\/|$)/i, appData],
  ];
  for (const [pattern, value] of replacements) {
    if (pattern.test(expanded)) {
      expanded = expanded.replace(pattern, value);
      break;
    }
  }
  return resolvePath(expanded, cwd, home);
}

/** Resolve direct targets that need pathSafety hard-floor checks for the one
 * full-tier/no-workspace exception. Unresolved relative targets are omitted:
 * the scoped command sandbox still receives no ambient/global write grants. */
export function resolveFullNoWorkspaceCommandWriteTargets(
  command: string,
  cwd: string | undefined,
  home: string,
): string[] {
  const rawTargets = [
    ...extractFullNoWorkspaceWriteTargets(command),
    ...explicitAbuPathMentions(command, home),
  ];
  const resolved = new Set<string>();
  for (const raw of rawTargets) {
    const abs = resolveFullNoWorkspacePath(raw, cwd, home);
    if (abs) resolved.add(abs);
  }
  return Array.from(resolved);
}

/**
 * Decide whether a command writes outside the directories it may write to (the
 * workspace, the folders granted for writing, the temp folders).
 * Conservative: returns 'unknown' unless write targets are confidently resolved.
 */
export async function analyzeCommandBoundary(
  command: string,
  cwd: string | undefined,
  home: string,
  scopeId?: AuthorizationScopeId,
): Promise<CmdBoundary> {
  const targets = extractWriteTargets(command);
  if (targets.length === 0) return 'unknown';

  // Write-capable grants only, with or without a scope: a folder granted for
  // reading is outside for a command that writes.
  const dirs = await commandWritableDirectories(scopeId);
  let sawInside = false;
  for (const raw of targets) {
    const abs = resolvePath(raw, cwd, home);
    if (!abs) return 'unknown'; // can't resolve → bail conservatively
    if (isInsideWorkingDirs(abs, dirs)) {
      sawInside = true;
    } else {
      return 'outside'; // any write target outside the working set → escalate
    }
  }
  return sawInside ? 'inside' : 'unknown';
}
