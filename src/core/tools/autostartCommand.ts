/**
 * Commands that make a program start when the user signs in.
 *
 * Refused in every mode (`block`): writing into `~/Library/LaunchAgents` /
 * `LaunchDaemons` or the Windows Startup folder; writing a shell login or
 * profile script (`.zprofile`, `.bashrc`, fish `config.fish`, a PowerShell
 * profile); changing a `Run` / `RunOnce` key, the Winlogon `Shell` /
 * `Userinit` values or `UserInitMprLogonScript`; loading a launch agent,
 * adding a login item or a login hook; installing a crontab; creating a
 * scheduled task that runs at logon or boot. The file tools cannot write there
 * either (`pathSafety.ts`), and a command must not be the way around that.
 * Taking an entry away (deleting it, moving it out of the folder,
 * `launchctl unload`, `reg delete`, `Remove-ItemProperty`, `crontab -r`) asks
 * (`warn`) instead: that undoes an automatic start, it does not add one.
 *
 * How a command is read:
 * - Statement by statement (`;`, `&&`, `||`, `&`, line breaks), and each
 *   pipeline stage of a statement on its own. The line is read twice: as a
 *   POSIX shell reads it (`\` escapes the next character) and as PowerShell
 *   does (`\` is a path character, `` ` `` escapes), and the stricter answer
 *   wins, so a Windows path that ends in `\` cannot hide the separator after
 *   it. `sh -c`, `eval`, `cmd /c` and `powershell -Command` hand their script
 *   to the reading of that shell. Command substitutions, subshells, groups and
 *   PowerShell script blocks are commands of their own and are judged as such.
 * - The files a statement writes are found and judged by place: redirections,
 *   the destination of a copy or move and the source's name inside it, `tee`,
 *   `dd of=`, in-place editors (`sed -i`, `perl -i`, `ed`), downloads
 *   (`curl -o`, `-OutFile`) and the PowerShell write cmdlets. A login script
 *   counts in the home folder, and where its folder is the current one or
 *   cannot be told; `/tmp/.zshrc` is just a file.
 * - A statement that names a launch or Startup folder or a Run key in any
 *   other way must be known to do no more than read it: a read-only command
 *   (`readOnlyDetector.ts`), a registry query, opening the folder in Finder or
 *   Explorer, a copy to a plain path outside it. Anything else that names it is
 *   refused: the command could write there in a way its text does not show.
 *   The launch folders count as `Library/LaunchAgents` (`~/Library/…`,
 *   `/Library/…`); a project folder that happens to be called `LaunchAgents`
 *   does not.
 * - `cd` into a launch folder makes every later statement name it, `cd` into a
 *   `Library` folder makes a bare `LaunchAgents` name it, and a variable set to
 *   one of these places makes every later variable name it.
 * - The text of a `git` / `gh` message option is not a path or a key.
 *
 * All of this reads the command's text and is best effort: a script handed to
 * an interpreter (`python -c`, `-EncodedCommand`) is not seen. On macOS the
 * command sandbox denies writes outside the granted folders whatever the text
 * says.
 */

import { getI18n } from '../../i18n';
import { isReadOnlyCommand } from './readOnlyDetector';

/** How a shell reads quotes and escapes. */
type ShellReading = 'posix' | 'powershell' | 'cmd';
type Verdict = 'block' | 'warn' | null;

/** What the earlier statements of a line tell about the later ones. */
interface Scope {
  /** A `cd` went into a launch or Startup folder: relative paths are inside it. */
  insideFolder: boolean;
  /** A `cd` went into one at some point: `cd -` / `popd` may lead back. */
  wasInsideFolder: boolean;
  /** The current folder may be a `Library` folder: a bare `LaunchAgents` may be the real one. */
  bareFolderNames: boolean;
  /** A variable was set to a launch or Startup folder. */
  folderVariable: boolean;
  /** A variable was set to a Run key. */
  registryVariable: boolean;
}

/** A pipeline stage. */
interface Stage {
  /** Its words as written (quotes kept), from the program on: run prefixes and redirections removed. */
  words: string[];
  /** The program: base name, lower case, without `.exe`. */
  program: string;
  /** The files its redirections write. */
  redirected: string[];
}

/** Commands nested deeper than this are not read: the line is refused. */
const MAX_NESTING = 8;

export function autostartCommand(command: string): { level: 'block' | 'warn'; reason: string } | null {
  const readings: ShellReading[] = ['posix', 'powershell'];
  const verdicts = readings.map((reading) => lineVerdict(command, reading, newScope(), 0));
  const t = getI18n().toolResult.commandSafety;
  if (verdicts.includes('block')) return { level: 'block', reason: t.blockAutostart };
  if (verdicts.includes('warn')) return { level: 'warn', reason: t.warnRemoveAutostart };
  return null;
}

function newScope(): Scope {
  return { insideFolder: false, wasInsideFolder: false, bareFolderNames: false, folderVariable: false, registryVariable: false };
}

function lineVerdict(line: string, reading: ShellReading, scope: Scope, depth: number): Verdict {
  if (depth > MAX_NESTING) return 'block';
  let removes = false;
  for (const raw of statements(line, reading)) {
    const statement = withoutMessageText(withoutKeywords(raw));
    if (!statement) continue;
    const verdict = statementVerdict(statement, reading, scope, depth);
    if (verdict === 'block') return 'block';
    if (verdict === 'warn') removes = true;
  }
  return removes ? 'warn' : null;
}

/** Programs that start something at sign-in whatever else the statement does. */
const STARTS_AT_SIGN_IN = [
  /\blaunchctl\s+(?:load|bootstrap|submit|enable)\b/i,
  /\bosascript\b(?=[\s\S]*\blogin item\b)(?=[\s\S]*\b(?:make|add)\b)/i,
  /\bdefaults\s+write\b[\s\S]*\b(?:LoginHook|AutoLaunchedApplicationDictionary)\b/i,
  /\bschtasks(?:\.exe)?\b[\s\S]*\/create\b[\s\S]*\/sc\s+(?:onlogon|onstart)\b/i,
  /\bNew-ScheduledTaskTrigger\b[\s\S]*-At(?:LogOn|Startup)\b/i,
];

function statementVerdict(statement: string, reading: ShellReading, scope: Scope, depth: number): Verdict {
  if (STARTS_AT_SIGN_IN.some((pattern) => pattern.test(shellValue(statement, reading)))) return 'block';
  if (followDirectoryChange(statement, reading, scope)) return null;

  const assigned = assignment(statement, reading);
  if (assigned) {
    if (namesFolderPlace(assigned.value, scope)) scope.folderVariable = true;
    if (namesRunKey(assigned.value)) scope.registryVariable = true;
    // The right side of `$name = …` is PowerShell, whichever reading found it.
    return assigned.command === null ? null : statementVerdict(assigned.command, 'powershell', scope, depth);
  }

  let removes = false;
  for (const nested of nestedCommands(statement, reading)) {
    const verdict = lineVerdict(nested, reading, { ...scope }, depth + 1);
    if (verdict === 'block') return 'block';
    if (verdict === 'warn') removes = true;
  }

  const stages = pipelineStages(statement, reading).map((stage) => parseStage(stage, reading));
  const wrapped = new Map<Stage, Verdict>();
  for (const stage of stages) {
    const script = wrappedScript(stage, reading);
    if (!script) continue;
    const verdict = lineVerdict(script.text, script.reading, { ...scope }, depth + 1);
    if (verdict === 'block') return 'block';
    wrapped.set(stage, verdict);
  }

  const files = stages.flatMap((stage) => writeTargets(stage, reading));
  if (files.some((target) => isLoginScript(target) || inAutostartFolder(target, scope))) return 'block';

  const crontab = crontabUse(stages, reading);
  if (crontab === 'install') return 'block';
  if (crontab === 'remove') removes = true;

  const text = shellValue(statement, reading);
  const usesVariable = USES_VARIABLE.test(statement);
  const kinds: Array<'folder' | 'registry'> = [];
  if (namesFolderPlace(text, scope) || (scope.folderVariable && usesVariable)) kinds.push('folder');
  if (namesRunKey(text) || (scope.registryVariable && usesVariable)) kinds.push('registry');
  for (const kind of kinds) {
    for (const stage of stages) {
      const use = stageUse(stage, kind, reading, scope, wrapped);
      if (use === 'write') return 'block';
      if (use === 'remove') removes = true;
    }
  }
  return removes ? 'warn' : null;
}

// ─── Places ─────────────────────────────────────────────────────────────────

/** `~/Library/LaunchAgents`, `/Library/LaunchDaemons`, `Library/LaunchAgents/x.plist`. */
const LAUNCH_FOLDER = /(?:^|[\s=:(\\/])Library[\\/]+Launch(?:Agents|Daemons)(?![\w.-])/i;
/** A bare `LaunchAgents`, which is the real folder only where the current folder is a `Library`. */
const BARE_LAUNCH_FOLDER = /(?:^|[\s=:(])(?:\.[\\/]+)?Launch(?:Agents|Daemons)(?![\w.-])/i;
/** The Startup folder by path, by shell name, and as .NET and Windows Script Host ask for it. */
const STARTUP_FOLDER = /Start Menu[\\/]+Programs[\\/]+Startup\b|shell:(?:common\s*)?startup\b|GetFolderPath\([^)]*Startup\b|SpecialFolder\]::(?:Common)?Startup\b|SpecialFolders\(\s*["']?(?:AllUsers)?Startup\b/i;
const USES_VARIABLE = /\$(?:[A-Za-z_{(]|env:)|%\w+%/i;

/** `a/./b` is `a/b`; `.` segments would hide a folder's name from the patterns. */
function withoutDotSegments(text: string): string {
  return text.replace(/([\\/])(?:\.[\\/])+/g, '$1');
}

/** Whether text names a launch or Startup folder, given what the earlier statements did. */
function namesFolderPlace(text: string, scope: Scope): boolean {
  const path = withoutDotSegments(text);
  return scope.insideFolder
    || LAUNCH_FOLDER.test(path)
    || STARTUP_FOLDER.test(path)
    || (scope.bareFolderNames && BARE_LAUNCH_FOLDER.test(path));
}

/** Whether a file a statement writes lies in a launch or Startup folder; a pattern (`~/Library/Launch*`) counts where it can match one. */
function inAutostartFolder(target: string, scope: Scope): boolean {
  const path = withoutDotSegments(target);
  return LAUNCH_FOLDER.test(path)
    || STARTUP_FOLDER.test(path)
    || (scope.insideFolder && isRelativePath(path))
    || (scope.bareFolderNames && BARE_LAUNCH_FOLDER.test(path))
    || (scope.folderVariable && USES_VARIABLE.test(path))
    || patternMayBeAutostartFolder(path, scope);
}

function patternMayBeAutostartFolder(path: string, scope: Scope): boolean {
  if (!/[*?[]/.test(path)) return false;
  const parts = path.split(/[\\/]+/);
  const launch = (part: string | undefined) => ['LaunchAgents', 'LaunchDaemons'].some((name) => segmentMayBe(part ?? '', name));
  return parts.some((part, index) => (segmentMayBe(part, 'Library') && launch(parts[index + 1]))
    || (segmentMayBe(part, 'Start Menu') && segmentMayBe(parts[index + 1] ?? '', 'Programs') && segmentMayBe(parts[index + 2] ?? '', 'Startup')))
    || (scope.bareFolderNames && launch(parts[0] === '.' ? parts[1] : parts[0]));
}

/**
 * Whether a path segment, which may hold `*`, `?` or `[…]`, can stand for
 * `name` (any case, as both systems compare). A `[…]` class counts as any one
 * character, which can only make more segments match.
 */
function segmentMayBe(segment: string, name: string): boolean {
  if (!/[*?[]/.test(segment)) return segment.toLowerCase() === name.toLowerCase();
  let pattern = '';
  for (let index = 0; index < segment.length; index++) {
    const ch = segment[index];
    const classEnd = ch === '[' ? segment.indexOf(']', index + 2) : -1;
    if (ch === '*') {
      pattern += '.*';
    } else if (ch === '?' || classEnd > 0) {
      pattern += '.';
      if (classEnd > 0) index = classEnd;
    } else {
      pattern += ch.replace(/[.+^${}()|[\]\\]/, '\\$&');
    }
  }
  return new RegExp(`^${pattern}$`, 'i').test(name);
}

/** A `Run` / `RunOnce` key, the Winlogon `Shell` / `Userinit` values or the logon script value. */
function namesRunKey(text: string): boolean {
  return /[\\/](?:CurrentVersion|Explorer)[\\/]Run(?:Once|Services|ServicesOnce)?\b/i.test(text)
    || (/[\\/]Winlogon\b/i.test(text) && /\b(?:Shell|Userinit)\b/i.test(text))
    || /\bUserInitMprLogonScript\b/i.test(text);
}

function isRelativePath(path: string): boolean {
  return !/^(?:[\\/~$%]|[A-Za-z]:)/.test(path);
}

const LOGIN_SCRIPT_NAMES = ['.zlogin', '.zprofile', '.zshrc', '.zshenv', '.bash_login', '.bash_profile', '.bashrc', '.profile'];
/** `$PROFILE` and its four named members: PowerShell's own names for the profile scripts. */
const PROFILE_VARIABLE = /^\$(?:profile|\{profile\})(?:\.(?:CurrentUser|AllUsers)(?:AllHosts|CurrentHost))?$/i;
const HOME_FOLDER = /^(?:~[^/]*|\$HOME|\$\{HOME\}|\$env:(?:USERPROFILE|HOME)|%USERPROFILE%|\/Users\/[^/]+|\/home\/[^/]+|\/var\/root|\/root|[A-Za-z]:\/Users\/[^/]+)$/i;

/**
 * Whether a folder named in a command may be the home folder: it is, it is
 * the current folder (which may be home), or it cannot be told (`..`, a
 * variable, a pattern).
 */
function mayBeHomeFolder(folder: string): boolean {
  return folder === '' || folder === '.' || HOME_FOLDER.test(folder)
    || /(?:^|\/)\.\.(?:\/|$)/.test(folder) || /[$%*?[(]/.test(folder);
}

/**
 * A shell login or profile script, which runs at every sign-in or new shell:
 * one of the dot files in the home folder, anything under `~/.config/fish` or
 * `~/.config/powershell`, or a PowerShell profile in a `PowerShell` /
 * `WindowsPowerShell` folder (Documents may be redirected away from home, so
 * that one goes by its folder's name, as in `pathSafety.ts`).
 */
function isLoginScript(target: string): boolean {
  const path = withoutDotSegments(target.replace(/^\(+|\)+$/g, '').replace(/\\/g, '/')).replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
  if (PROFILE_VARIABLE.test(path)) return true;
  const parts = path.split('/');
  const config = parts.findIndex((part, index) => segmentMayBe(part, '.config')
    && ['fish', 'powershell'].some((tool) => segmentMayBe(parts[index + 1] ?? '', tool)));
  if (config >= 0) return mayBeHomeFolder(parts.slice(0, config).join('/'));
  const name = parts.pop() ?? '';
  const folder = parts.join('/');
  if (LOGIN_SCRIPT_NAMES.some((script) => segmentMayBe(name, script))) return mayBeHomeFolder(folder);
  if (segmentMayBe(name, 'config.fish')) return folder === '' || folder === '.';
  if (segmentMayBe(name, 'profile.ps1') || /_profile\.ps1$/i.test(name) || segmentMayBe(name, 'Microsoft.PowerShell_profile.ps1')) {
    const parent = parts[parts.length - 1] ?? '';
    return segmentMayBe(parent, 'PowerShell') || segmentMayBe(parent, 'WindowsPowerShell')
      || (folder === '' && !segmentMayBe(name, 'profile.ps1'));
  }
  return false;
}

/** Variables that stand for a known folder; the rest of a path after one can be read. */
const KNOWN_FOLDER_VARIABLE = /^(?:\$HOME|\$\{HOME\}|\$TMPDIR|\$env:(?:USERPROFILE|HOME|HOMEPATH|TEMP|TMP|APPDATA|LOCALAPPDATA|PUBLIC|ProgramData)|%(?:USERPROFILE|HOMEPATH|TEMP|TMP|APPDATA|LOCALAPPDATA|PUBLIC|ProgramData)%)(?=$|[\\/])/i;

/** A path whose place can be read from its text: no variable other than a known folder, no pattern, nothing computed. */
function isPlainPath(word: string, reading: ShellReading): boolean {
  if (reading === 'posix' && word.includes('`')) return false;
  const path = shellValue(word, reading).replace(KNOWN_FOLDER_VARIABLE, '');
  return shellValue(word, reading) !== '' && !/[$%*?[\]{}()`]/.test(path);
}

// ─── Statements ─────────────────────────────────────────────────────────────

/**
 * `cd` (`pushd`, `Set-Location`): updates the scope and returns true. A `cd`
 * with a substitution, a pipe or a redirection is judged as a statement.
 */
function followDirectoryChange(statement: string, reading: ShellReading, scope: Scope): boolean {
  const stages = pipelineStages(statement, reading);
  if (stages.length !== 1 || nestedCommands(statement, reading).length > 0) return false;
  const stage = parseStage(stages[0], reading);
  if (!/^(?:cd|pushd|popd|chdir|set-location|sl|push-location|pop-location)$/.test(stage.program) || stage.redirected.length > 0) return false;
  const args = stage.words.slice(1);
  if (/^(?:popd|pop-location)$/.test(stage.program)) {
    // Back to a folder an earlier statement went to.
    scope.insideFolder = scope.insideFolder || scope.wasInsideFolder;
    scope.bareFolderNames = true;
    return true;
  }
  const pathOption = args.findIndex((word) => /^-(?:Literal)?Path$/i.test(word));
  const target = pathOption >= 0 ? args[pathOption + 1] : args.find((word) => !word.startsWith('-') || word === '-');
  const path = target === undefined ? '~' : shellValue(target, reading);
  if (path === '~' || HOME_FOLDER.test(path.replace(/[\\/]+$/, ''))) {
    scope.insideFolder = false;
    scope.bareFolderNames = false;
  } else if (target === undefined || !isPlainPath(target, reading) || path === '-') {
    // Somewhere the text does not say: a bare `LaunchAgents` after it may be the real one.
    scope.insideFolder = scope.insideFolder || scope.folderVariable || inAutostartFolder(path, scope)
      || (path === '-' && scope.wasInsideFolder);
    scope.bareFolderNames = true;
  } else {
    const inside = inAutostartFolder(path, scope);
    scope.bareFolderNames = /(?:^|[\\/])Library[\\/]*$/i.test(path) || (isRelativePath(path) && scope.bareFolderNames && !inside);
    scope.insideFolder = inside;
  }
  scope.wasInsideFolder = scope.wasInsideFolder || scope.insideFolder;
  return true;
}

/**
 * A statement that only sets variables: POSIX `NAME=value` (with `export`
 * and the like), a `for NAME in …` header, or PowerShell `$name = …`.
 * `value` is what was assigned; `command` is the PowerShell right side, which
 * is itself judged (it may be a command). Each form runs nothing in the other
 * shell (it is an error there), so both are taken as assignments in both
 * readings.
 */
function assignment(statement: string, reading: ShellReading): { value: string; command: string | null } | null {
  const powershell = /^\$[\w:]+\s*[+\-*/]?=\s*([\s\S]+)$/.exec(statement);
  if (powershell) return { value: shellValue(powershell[1], 'powershell'), command: powershell[1] };
  if (nestedCommands(statement, reading).length > 0) return null;
  const loop = /^for\s+[A-Za-z_]\w*\s+in\s+([\s\S]*)$/.exec(statement);
  if (loop) return { value: shellValue(loop[1], reading), command: null };
  const words = shellWords(statement, reading);
  let index = 0;
  while (/^(?:export|local|declare|typeset|readonly)$/.test(words[index] ?? '')) {
    index++;
    while (words[index]?.startsWith('-')) index++;
  }
  const rest = words.slice(index);
  if (rest.length === 0 || !rest.every((word) => /^[A-Za-z_]\w*=/.test(word))) return null;
  return { value: rest.map((word) => shellValue(word.slice(word.indexOf('=') + 1), reading)).join(' '), command: null };
}

/** Shell keywords in front of a statement (`if`, `then`, `do`, …) and cmd's `if exist <path>`; a bare `fi` / `done` is nothing. */
function withoutKeywords(statement: string): string {
  let text = statement.trim();
  for (;;) {
    const next = text
      .replace(/^if\s+(?:not\s+)?exist\s+(?:"[^"]*"|\S+)\s+/i, '')
      .replace(/^(?:if|then|else|elif|elseif|do|while|until|time|!)\s+/i, '');
    if (next === text) break;
    text = next;
  }
  return /^(?:fi|done|esac|then|else|do)$/.test(text) ? '' : text;
}

/**
 * A `git` or `gh` statement without the text of its message options
 * (`-m` / `--message`; `--title` / `--body` / `-t` / `-b`). Only a quoted text
 * the shell leaves as it is: single quotes, or double quotes with no `$` and no
 * backtick in them, so a command substitution inside a message is still read.
 */
function withoutMessageText(statement: string): string {
  const quotedText = `(?:"(?:[^"\\\\\`$]|\\\\[^\`$])*"|'[^']*')`;
  if (/^git\b/.test(statement)) {
    return statement.replace(new RegExp(`(\\s(?:-[a-zA-Z]*m|--message)(?:=|\\s*))${quotedText}`, 'g'), '$1""');
  }
  if (/^gh\b/.test(statement)) {
    return statement.replace(new RegExp(`(\\s(?:-[tb]|--title|--body)(?:=|\\s*))${quotedText}`, 'g'), '$1""');
  }
  return statement;
}

// ─── Stages ─────────────────────────────────────────────────────────────────

/** Words that only say how a program is run, with their options that take a value. */
const RUN_PREFIXES = new Map<string, Set<string>>([
  ['sudo', new Set(['-u', '-g', '-U', '-C', '-h', '-p', '-r', '-t', '-D', '-R', '-T'])],
  ['doas', new Set(['-u', '-C'])],
  ['env', new Set(['-u', '-C', '-S', '--unset', '--chdir', '--split-string'])],
  ['xargs', new Set(['-n', '-I', '-L', '-P', '-s', '-d', '-E', '-a', '-J', '-R', '-S'])],
  ['nice', new Set(['-n'])],
  ['nohup', new Set()],
  ['time', new Set()],
  ['command', new Set()],
  ['builtin', new Set()],
  ['exec', new Set(['-a'])],
]);

function parseStage(text: string, reading: ShellReading): Stage {
  const { command, redirected } = takeRedirections(text, reading);
  const words = shellWords(command, reading);
  let index = 0;
  while (index < words.length) {
    const word = shellValue(words[index], reading);
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { // `NAME=value program`
      index++;
      continue;
    }
    const valued = RUN_PREFIXES.get(word);
    // `command -v x` looks a name up; it runs nothing.
    if (!valued || (word === 'command' && words[index + 1]?.startsWith('-'))) break;
    index++;
    while (index < words.length && words[index].startsWith('-')) {
      const option = shellValue(words[index], reading);
      index++;
      if (option === '--') break;
      if (valued.has(option)) index++;
    }
  }
  const program = shellValue(words[index] ?? '', reading).replace(/\\/g, '/').split('/').pop()?.toLowerCase().replace(/\.exe$/, '') ?? '';
  return { words: words.slice(index), program, redirected };
}

/** Values of a stage's words, without quotes and escapes. */
function values(stage: Stage, reading: ShellReading): string[] {
  return stage.words.map((word) => shellValue(word, reading));
}

/** The value given to one of the named options (`-Path x`, `--output=x`), any case. */
function optionValue(words: string[], names: RegExp): string | undefined {
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    const equals = word.indexOf('=');
    if (equals > 0 && names.test(word.slice(0, equals))) return word.slice(equals + 1);
    if (names.test(word)) return words[index + 1];
  }
  return undefined;
}

function positional(words: string[]): string[] {
  let afterDoubleDash = false;
  return words.filter((word) => {
    if (word === '--') {
      afterDoubleDash = true;
      return false;
    }
    return afterDoubleDash || !word.startsWith('-');
  });
}

const COPY_PROGRAMS = new Set(['cp', 'mv', 'install', 'ln', 'rsync', 'scp', 'ditto', 'copy', 'move', 'xcopy', 'copy-item', 'cpi', 'move-item', 'mi']);
const MOVE_PROGRAMS = new Set(['mv', 'move', 'move-item', 'mi']);
/** cmd's own copy commands take `/x` switches, which are not paths. */
const CMD_SWITCH = /^\/[a-z?-]+(?::\S*)?$/i;

/** GNU `cp` / `mv` / `ln` / `install` name the destination folder with `-t <dir>` (`-rt <dir>`, `-t<dir>`); for `rsync`, `-t` keeps times. */
const TARGET_DIRECTORY_PROGRAMS = new Set(['cp', 'mv', 'ln', 'install']);

/**
 * Where a copy or move puts its sources: `-t <dir>` / `--target-directory`,
 * PowerShell's `-Destination`, or the last plain word. A remote destination
 * (`host:path`) writes nothing here.
 */
function copyOperands(stage: Stage, reading: ShellReading): { destination: string | null; sources: string[]; moves: boolean } | null {
  if (!COPY_PROGRAMS.has(stage.program)) return null;
  const args = stage.words.slice(1).filter((word) => !(['copy', 'move', 'xcopy'].includes(stage.program) && CMD_SWITCH.test(word)));
  const targetDirectory = TARGET_DIRECTORY_PROGRAMS.has(stage.program);
  const destinationOption = targetDirectory ? /^(?:-[a-zA-Z]*t|--target-directory|-des\w*)$/i : /^-des\w*$/i;
  const pathOption = /^-(?:Literal)?Path$/i;
  let destination = optionValue(args, destinationOption) ?? null;
  const glued = targetDirectory ? args.find((word) => /^-t[^-\s]/.test(word)) : undefined;
  if (destination === null && glued) destination = glued.slice(2);
  const pathValue = optionValue(args, pathOption);
  const optionValues = (_: string, index: number) => !destinationOption.test(args[index - 1] ?? '') && !pathOption.test(args[index - 1] ?? '');
  const plain = positional(args.filter(optionValues));
  let sources = plain;
  if (destination === null && plain.length >= 2) {
    destination = plain[plain.length - 1];
    sources = plain.slice(0, -1);
  }
  if (pathValue !== undefined) sources = [...sources, pathValue];
  if (destination !== null && ['rsync', 'scp'].includes(stage.program) && /^(?:[^/\\\s]{2,}:|rsync:\/\/)/.test(shellValue(destination, reading))) {
    destination = null;
    sources = [];
  }
  return { destination, sources, moves: MOVE_PROGRAMS.has(stage.program) };
}

/** The files an in-place editor rewrites: `sed -i`, `perl -i`, `ruby -i`, `awk -i inplace`, `ed`, `ex`. */
function inPlaceEditTargets(program: string, args: string[]): string[] {
  const flags = args.filter((arg) => arg.startsWith('-'));
  // BSD `sed -i ''` passes an empty backup suffix: not a file.
  const files = positional(args).filter(Boolean);
  if (program === 'sed' || program === 'gsed') {
    if (!flags.some((flag) => /^-[a-zA-Z]*i|^--in-place/.test(flag))) return [];
    // The first word is the script unless `-e` / `-f` gave it.
    const scriptGiven = flags.some((flag) => /^-[a-zA-Z]*[ef]|^--(?:expression|file)/.test(flag));
    return scriptGiven ? files : files.slice(1);
  }
  if (program === 'perl' || program === 'ruby') {
    return flags.some((flag) => /^-[a-zA-Z0-9]*i/.test(flag)) ? files : [];
  }
  if (program === 'awk' || program === 'gawk') {
    return args.some((arg, index) => arg === 'inplace' && /^(?:-i|--include)$/.test(args[index - 1] ?? ''))
      || args.includes('--include=inplace') ? files : [];
  }
  if (program === 'ed' || program === 'ex') return files;
  return [];
}

/** The files a stage writes, as values (quotes and escapes resolved). */
function writeTargets(stage: Stage, reading: ShellReading): string[] {
  const targets = [...stage.redirected];
  const args = values(stage, reading).slice(1);
  const copy = copyOperands(stage, reading);
  if (copy?.destination) {
    const destination = shellValue(copy.destination, reading);
    targets.push(destination);
    // The source keeps its name inside a folder: `cp dotfiles/.zshrc ~/` writes `~/.zshrc`.
    for (const source of copy.sources) {
      const name = shellValue(source, reading).replace(/[\\/]+$/, '').split(/[\\/]/).pop();
      if (name) targets.push(`${destination.replace(/[\\/]+$/, '')}/${name}`);
    }
  }
  switch (stage.program) {
    case 'tee':
    case 'tee-object':
      targets.push(...positional(args), ...[optionValue(args, /^-(?:File|Literal)?Path$/i)].filter((v): v is string => !!v));
      break;
    case 'dd':
      targets.push(...args.filter((arg) => arg.startsWith('of=')).map((arg) => arg.slice('of='.length)));
      break;
    case 'new-item': case 'ni': case 'set-content': case 'sc': case 'add-content': case 'ac': case 'out-file': {
      const target = optionValue(args, /^-(?:File|Literal)?Path$/i) ?? positional(args)[0];
      if (target) targets.push(target);
      break;
    }
    case 'curl':
      targets.push(...[optionValue(args, /^(?:-o|--output)$/)].filter((v): v is string => !!v));
      break;
    case 'wget':
      targets.push(...[optionValue(args, /^(?:-O|--output-document)$/)].filter((v): v is string => !!v));
      break;
    case 'invoke-webrequest': case 'iwr': case 'invoke-restmethod': case 'irm':
      targets.push(...[optionValue(args, /^-OutFile$/i)].filter((v): v is string => !!v));
      break;
    case 'reg':
      if (/^export$/i.test(args[0] ?? '') && args[2]) targets.push(args[2]);
      break;
    default:
      targets.push(...inPlaceEditTargets(stage.program, args));
  }
  return targets;
}

/**
 * What a stage does to a launch or Startup folder (`folder`) or a Run key
 * (`registry`) its statement names: `read`, `remove`, or `write` when it is
 * not known to do only one of the first two. A copy's destination was judged
 * by place already; here it only has to be readable.
 */
function stageUse(stage: Stage, kind: 'folder' | 'registry', reading: ShellReading, scope: Scope, wrapped: Map<Stage, Verdict>): 'read' | 'remove' | 'write' {
  if (!stage.program) return 'read';
  if (wrapped.has(stage)) return wrapped.get(stage) === 'warn' ? 'remove' : 'read';
  if (takesEntryAway(stage, reading)) return 'remove';
  if (readsOnly(stage, reading)) return 'read';
  if (kind === 'registry') {
    // `reg export <key> <file>` reads the key; the file was judged by place.
    return stage.program === 'reg' && /^export$/i.test(values(stage, reading)[1] ?? '') ? 'read' : 'write';
  }
  if (opensFolder(stage, reading)) return 'read';
  const copy = copyOperands(stage, reading);
  if (copy) {
    if (!copy.destination || !isPlainPath(copy.destination, reading)) return 'write';
    const takesFromFolder = copy.sources.some((source) => inAutostartFolder(shellValue(source, reading), scope));
    return copy.moves && takesFromFolder ? 'remove' : 'read';
  }
  return 'write';
}

/** Deleting an entry, unloading a launch agent, deleting a registry value. */
function takesEntryAway(stage: Stage, reading: ShellReading): boolean {
  const first = values(stage, reading)[1];
  if (/^(?:rm|rmdir|unlink|trash|del|erase|rd|remove-item|ri|remove-itemproperty|rp)$/.test(stage.program)) return true;
  if (stage.program === 'reg') return /^delete$/i.test(first ?? '');
  if (stage.program === 'launchctl') return /^(?:unload|bootout|remove|disable)$/i.test(first ?? '');
  if (stage.program === 'find') {
    const args = values(stage, reading);
    return args.includes('-delete') || args.some((arg, index) => arg === '-exec' && /^(?:rm|unlink)$/.test(args[index + 1] ?? ''));
  }
  return false;
}

/** `open [-R] <path>`, `explorer <path>`, `start <path>`, `ii <path>`: show a folder or a file, write nothing. */
function opensFolder(stage: Stage, reading: ShellReading): boolean {
  if (!/^(?:open|explorer|start|ii|invoke-item)$/.test(stage.program)) return false;
  const args = values(stage, reading).slice(1)
    .filter((arg, index) => !(stage.program === 'open' && arg === '-R') && !(stage.program === 'start' && index === 0 && arg === ''));
  return args.length === 1 && !args[0].startsWith('-') && !/\$\(|`/.test(args[0]);
}

/**
 * `Where-Object` / `ForEach-Object` with a block that only reads a property of
 * `$_` and may compare it with a constant: `ForEach-Object { $_.Name }`,
 * `Where-Object { $_.Abu -ne $null }`. A block that calls anything is not this.
 */
const PROPERTY_FILTER = /^(?:Where-Object|ForEach-Object)\s+\{\s*\$_(?:\.[A-Za-z_]\w*)*(?:\s+-(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains)\s+(?:'[^']*'|"[^"$`]*"|\$null|\$true|\$false|[\w.]+))?\s*\}$/i;
/** Programs that write nothing to disk: the clipboard. */
const CLIPBOARD = /^(?:pbcopy|clip|set-clipboard|scb)$/;

/**
 * Whether a stage only reads. Nested commands (substitutions, subshells,
 * script blocks) were judged on their own; here they are values.
 */
function readsOnly(stage: Stage, reading: ShellReading): boolean {
  const command = stage.words.join(' ');
  if (!command) return true;
  if (PROPERTY_FILTER.test(command)) return true;
  const opaque = withoutNested(command, reading);
  // A subshell, a group or a PowerShell `(…).Name` alone.
  if (/^_(?:\.[A-Za-z_]\w*)*(?:\s+_(?:\.[A-Za-z_]\w*)*)*$/.test(opaque)) return true;
  // PowerShell prints a string or a variable written alone.
  if (reading === 'powershell' && stage.words.length === 1 && /^(?:"[^"]*"|'[^']*'|\$[\w:]+(?:\.[A-Za-z_]\w*)*)$/.test(command)) return true;
  if (CLIPBOARD.test(stage.program)) return true;
  return isReadOnlyCommand(quotedOperatorsHidden(opaque, reading), { anyPlatform: true });
}

/** What a stage's `crontab` calls do: list only, remove, or install / edit. */
function crontabUse(stages: Stage[], reading: ShellReading): 'install' | 'remove' | 'list' | null {
  let use: 'remove' | 'list' | null = null;
  for (const stage of stages) {
    if (stage.program === 'crontab') {
      const args = values(stage, reading).slice(1);
      // `-u <user>` names whose table it is.
      const own = args.filter((arg, index) => arg !== '-u' && args[index - 1] !== '-u');
      if (own.length === 1 && own[0] === '-l') {
        use ??= 'list';
      } else if (own.length >= 1 && own.every((arg) => /^-[ir]+$/.test(arg)) && own.some((arg) => arg.includes('r'))) {
        use = 'remove';
      } else {
        // A file, `-` (the input), `-e`, or nothing (the input too) installs a table.
        return 'install';
      }
    } else if (/^[$`]/.test(stage.words[0] ?? '') && /crontab/i.test(stage.words[0])) {
      // The program is computed (`$(which crontab) file`): it may be crontab.
      return 'install';
    }
  }
  return use;
}

/** The script a shell is handed: `sh -c`, `eval`, `cmd /c`, `powershell -Command`, `Invoke-Expression`. */
function wrappedScript(stage: Stage, reading: ShellReading): { text: string; reading: ShellReading } | null {
  const rest = stage.words.slice(1);
  const from = (index: number) => unquoteWhole(rest.slice(index).join(' '));
  if (/^(?:sh|bash|zsh|dash|ksh|fish)$/.test(stage.program)) {
    const flag = rest.findIndex((word) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(word));
    return flag >= 0 && rest[flag + 1] !== undefined ? { text: shellValue(rest[flag + 1], reading), reading: 'posix' } : null;
  }
  if (stage.program === 'eval') return { text: rest.map((word) => shellValue(word, reading)).join(' '), reading: 'posix' };
  if (stage.program === 'cmd') {
    const flag = rest.findIndex((word) => /^\/[ck]$/i.test(word));
    return flag >= 0 ? { text: from(flag + 1), reading: 'cmd' } : null;
  }
  if (stage.program === 'powershell' || stage.program === 'pwsh') {
    const flag = rest.findIndex((word) => /^-c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/i.test(word));
    return flag >= 0 ? { text: from(flag + 1), reading: 'powershell' } : null;
  }
  if (stage.program === 'invoke-expression' || stage.program === 'iex') {
    return { text: rest.map((word) => shellValue(word, reading)).join(' '), reading: 'powershell' };
  }
  return null;
}

function unquoteWhole(text: string): string {
  const match = /^(["'])([\s\S]*)\1$/.exec(text.trim());
  return match && !match[2].includes(match[1]) ? match[2] : text;
}

// ─── Reading the text ───────────────────────────────────────────────────────

const ESCAPE_CHARACTER: Record<ShellReading, string> = { posix: '\\', powershell: '`', cmd: '^' };

/**
 * For each character of `text`, whether the shell takes it as an operator:
 * outside quotes, not escaped, and not inside a nested command (`$(…)`, a
 * subshell or group, a script block, a backtick substitution). Separators,
 * pipes and redirections only count there.
 */
function bareCharacters(text: string, reading: ShellReading): boolean[] {
  const bare = new Array<boolean>(text.length).fill(false);
  const escape = ESCAPE_CHARACTER[reading];
  const opens = reading === 'cmd' ? '(' : '({';
  let quote: string | null = null;
  let depth = 0;
  let backtick = false;
  for (let index = 0; index < text.length; index++) {
    const ch = text[index];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === escape && (quote === null || reading !== 'cmd')) {
      index++; // the next character is taken as written
    } else if (quote === '"') {
      if (ch === '"') quote = null;
    } else if (ch === '"' || (ch === "'" && reading !== 'cmd')) {
      quote = ch;
    } else if (reading === 'posix' && ch === '`') {
      backtick = !backtick;
    } else if (opens.includes(ch)) {
      depth++;
    } else if ((ch === ')' || (ch === '}' && reading !== 'cmd')) && depth > 0) {
      depth--;
    } else if (depth === 0 && !backtick) {
      bare[index] = true;
    }
  }
  return bare;
}

/** `text` cut where `cut` says, at operator characters only; `cut` returns the cut's length or 0. */
function cutAtBare(text: string, reading: ShellReading, cut: (index: number) => number): string[] {
  const bare = bareCharacters(text, reading);
  const parts: string[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    if (!bare[index]) continue;
    const length = cut(index);
    if (length === 0) continue;
    parts.push(text.slice(start, index));
    start = index + length;
    index = start - 1;
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** The parts between `;`, `&&`, `||`, `&` and line breaks. `2>&1` and `&>` are redirections. */
function statements(text: string, reading: ShellReading): string[] {
  return cutAtBare(text, reading, (index) => {
    const ch = text[index];
    const next = text[index + 1];
    if (ch === ';' || ch === '\n' || ch === '\r') return 1;
    if (ch === '&') {
      if (next === '&') return 2;
      return text[index - 1] === '>' || next === '>' ? 0 : 1;
    }
    return ch === '|' && next === '|' ? 2 : 0;
  });
}

function pipelineStages(statement: string, reading: ShellReading): string[] {
  return cutAtBare(statement, reading, (index) => (statement[index] === '|' && statement[index - 1] !== '>' ? 1 : 0));
}

function shellWords(text: string, reading: ShellReading): string[] {
  return cutAtBare(text, reading, (index) => (/\s/.test(text[index]) ? 1 : 0));
}

/** The bodies of the outermost nested commands: `$(…)`, `(…)`, `{…}`, and POSIX backticks. */
function nestedCommands(text: string, reading: ShellReading): string[] {
  return nestedSpans(text, reading).map(({ start, end }) => {
    const body = text.slice(start, end);
    return body.replace(/^[$@]?[({`]/, '').replace(/[)}`]$/, '');
  });
}

/** `text` with each outermost nested command replaced by `_`. */
function withoutNested(text: string, reading: ShellReading): string {
  let result = '';
  let last = 0;
  for (const { start, end } of nestedSpans(text, reading)) {
    result += `${text.slice(last, start)}_`;
    last = end;
  }
  return result + text.slice(last);
}

/** Where the outermost nested commands start (their `$` / `@` included) and end. */
function nestedSpans(text: string, reading: ShellReading): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  const escape = ESCAPE_CHARACTER[reading];
  const opens = reading === 'cmd' ? '(' : '({';
  let quote: string | null = null;
  let depth = 0;
  let start = -1;
  let backtickStart = -1;
  for (let index = 0; index < text.length; index++) {
    const ch = text[index];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === escape && (quote === null || reading !== 'cmd')) {
      index++;
      continue;
    }
    if (reading === 'posix' && ch === '`' && depth === 0) {
      if (backtickStart < 0) {
        backtickStart = index;
      } else {
        spans.push({ start: backtickStart, end: index + 1 });
        backtickStart = -1;
      }
      continue;
    }
    if (quote === '"') {
      // `"$(…)"` runs a command in both shells.
      if (ch === '"' && depth === 0) quote = null;
      else if (ch === '$' && text[index + 1] === '(' && depth === 0) {
        start = index;
        depth = 1;
        index++;
      } else if (depth > 0 && ch === '(') depth++;
      else if (depth > 0 && ch === ')' && --depth === 0) spans.push({ start, end: index + 1 });
      continue;
    }
    if (backtickStart >= 0) continue;
    if (ch === '"' || (ch === "'" && reading !== 'cmd')) {
      if (depth === 0) quote = ch;
      continue;
    }
    if (opens.includes(ch)) {
      if (depth === 0) start = index > 0 && /[$@]/.test(text[index - 1]) ? index - 1 : index;
      depth++;
    } else if ((ch === ')' || (ch === '}' && reading !== 'cmd')) && depth > 0 && --depth === 0) {
      spans.push({ start, end: index + 1 });
    }
  }
  return spans;
}

/** Takes the redirections out of a stage: the files they write (null devices left out), and the rest. */
function takeRedirections(stage: string, reading: ShellReading): { command: string; redirected: string[] } {
  const bare = bareCharacters(stage, reading);
  const redirected: string[] = [];
  let command = '';
  for (let index = 0; index < stage.length; index++) {
    const ch = stage[index];
    if (!bare[index] || (ch !== '>' && ch !== '<')) {
      command += ch;
      continue;
    }
    // A file descriptor written right before it (`2>`, `&>`, `*>`) belongs to it.
    command = command.replace(/(^|\s)(?:\d+|&|\*)$/, '$1');
    let next = index + 1;
    if (ch === '<') {
      while (stage[next] === '<') next++;
    } else if (stage[next] === '>' || stage[next] === '|') {
      next++;
    }
    if (stage[next] === '&') {
      // `>&2`, `2>&1`, `<&-`: a descriptor, not a file. `>& file` sends both streams to the file.
      const descriptor = /^&(?:\d+|-)(?=$|[\s|&;<>])/.exec(stage.slice(next));
      if (descriptor) {
        index = next + descriptor[0].length - 1;
        command += ' ';
        continue;
      }
      next++;
    }
    while (stage[next] === ' ' || stage[next] === '\t') next++;
    let end = next;
    while (end < stage.length && !(bare[end] && /[\s|&;<>]/.test(stage[end]))) end++;
    const target = shellValue(stage.slice(next, end), reading);
    if (ch === '>' && target && !/^(?:\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)|nul:?|\$null)$/i.test(target)) redirected.push(target);
    command += ' ';
    index = end - 1;
  }
  return { command: command.trim(), redirected };
}

/** A word or text as the shell passes it on: quotes taken away, escapes applied, nothing expanded. */
function shellValue(text: string, reading: ShellReading): string {
  const escape = ESCAPE_CHARACTER[reading];
  let value = '';
  let quote: string | null = null;
  for (let index = 0; index < text.length; index++) {
    const ch = text[index];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else value += ch;
    } else if (ch === escape && (quote === null || reading !== 'cmd') && index + 1 < text.length) {
      value += text[++index];
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else value += ch;
    } else if (ch === '"' || (ch === "'" && reading !== 'cmd')) {
      quote = ch;
    } else {
      value += ch;
    }
  }
  return value;
}

/**
 * The read-only detector splits on every `|`, `;`, `&` and sees `>` anywhere;
 * the ones a shell takes as text (inside quotes) are hidden from it.
 */
function quotedOperatorsHidden(text: string, reading: ShellReading): string {
  const bare = bareCharacters(text, reading);
  return text.replace(/[|;&<>]/g, (ch, index: number) => (bare[index] ? ch : '_'));
}
