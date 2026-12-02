/**
 * Commands that make a program start when the user signs in.
 *
 * One rule in three tiers, judged over a whole command line:
 *
 * 1. Refused in every mode (`block`) when a statement, as parsed, writes into
 *    an autostart place or registers something to start: the target of a
 *    redirection, of a copy, move, link, `install`, `tee`, `dd of=`, `touch`,
 *    an archive or a download; a file an in-place editor rewrites (`sed -i`,
 *    `perl -i`, `ed`, `vim`, `patch`, `plutil` with an editing verb,
 *    `PlistBuddy` with a command other than `Print`, `defaults write` on a
 *    file); what `git` writes into `-C <dir>`; the path of the PowerShell
 *    writers (`Set-Content`, `Add-Content`, `Out-File`, `Tee-Object`,
 *    `New-Item`, `Copy-Item`, `Move-Item`, `Rename-Item`, `Expand-Archive`, …),
 *    also when it is piped from `Get-Item` / `Get-ChildItem`; a registry value
 *    that starts a program written by `reg add|copy|restore`,
 *    `Set-ItemProperty` or `New-ItemProperty`; and `launchctl
 *    load|bootstrap|enable|submit`, `crontab <file>` / `crontab -` /
 *    `crontab -e`, `schtasks /create|/change`, `Register-ScheduledTask` (any
 *    trigger, as for crontab), a login hook or a login item, whatever their
 *    target. Brace forms (`~/Library/{LaunchAgents,x}`) are expanded, a pattern
 *    counts where it can match an autostart place, and `(Join-Path …)`,
 *    `[Environment]::GetFolderPath('Startup')` and `('a' + 'b')` of quoted
 *    literals are read.
 * 2. Asked (`warn`) when the line takes an entry away (`rm`, `Remove-Item`,
 *    moving it out of its folder, `launchctl unload|bootout`, `crontab -r`,
 *    `reg delete`, `Remove-ItemProperty`, `schtasks /delete`), and when the
 *    line names an autostart place and a statement writes to a place the text
 *    does not give, so it cannot be told whether it writes there: a target
 *    held in a variable or computed by a command substitution (a `for` /
 *    `select` / `while read` loop variable included), the paths `xargs`
 *    hands on, a program named by a variable, shell code built at run time
 *    (`eval "$x"`, `sh -c "$x"`, `iex $x`, `curl … | sh`), code in another
 *    language written into the line (`python3 -c`, a heredoc fed to `node`),
 *    a PowerShell method call, a link to an autostart place (`ln -s
 *    ~/Library/LaunchAgents ~/la`), files of names not given written into a
 *    folder that holds one (`rsync -a dotfiles/ ~/`, `tar x -C ~`). A relative
 *    path is resolved against the folder the command runs in when the caller
 *    gives it; when it does not, that folder may be the home folder, so
 *    `Library/LaunchAgents/x` and `.zshrc` are such places.
 * 3. Anything else gets no verdict here, and `analyzeCommand` rates the
 *    command exactly as it would without this rule. A command that only reads
 *    an autostart place and writes elsewhere (`| tee /tmp/x`, `tar czf
 *    out.tgz ~/Library/LaunchAgents`, `> C:\Temp\x`) is such a command, and
 *    so is text that only mentions a place: heredoc and here-string bodies fed
 *    to a program that does not run them, the text of `git` / `gh` messages,
 *    search patterns, the arguments of a program that is not a writer.
 *
 * The autostart places are the real ones (`autostartPlaces.ts`, shared with
 * the file tools): `~/Library/LaunchAgents`, `~/Library/LaunchDaemons`, the
 * login items store, `/Library/LaunchAgents`, `/Library/LaunchDaemons`, the
 * Windows Startup folders, the shell login and profile scripts in the home
 * folder, a PowerShell profile, the `Run` / `RunOnce` keys and the other
 * registry values `namesRunKey` lists. A project folder that mirrors them
 * (`~/proj/pkg/Library/LaunchAgents`) is not one.
 *
 * A line is read the way the shell that runs it reads it: zsh / bash on macOS
 * and Linux (`$SHELL -lc`, `electron/commandHost.cjs`), PowerShell on Windows
 * (`powershell -Command`). `sh -c`, `bash -s` with a heredoc, `cmd /c`,
 * `powershell -Command` (and `-EncodedCommand`) hand their script to the
 * reading of that shell, and command substitutions, subshells, groups and
 * script blocks are judged as commands of their own.
 *
 * This reads the command's text. A script file run by an interpreter, the
 * keys in a file `reg import` reads, a program that writes where its own
 * configuration says, an 8.3 short name of the Startup folder (`STARTM~1`) or
 * a key built at run time are not seen. On macOS the command sandbox (on by
 * default, in every mode) refuses writes outside the working folder, the
 * workspace, the folders granted for writing and the temporary folders,
 * whatever the text says.
 */

import { getI18n } from '../../i18n';
import { isWindows } from '../../utils/platform';
import {
  AUTOSTART_PATHS_MAC,
  AUTOSTART_PATHS_WIN,
  LOGIN_SCRIPT_PATHS,
  SYSTEM_AUTOSTART_PATHS,
  isPowerShellProfile,
} from './autostartPlaces';

/** How a shell reads quotes and escapes. */
type ShellReading = 'posix' | 'powershell' | 'cmd';

/**
 * Where a path points, as far as the text tells:
 * - `autostart`: into an autostart place;
 * - `maybe`: into one if the folder it starts from is the home folder or a
 *   variable holds the right value (`Library/LaunchAgents/x`, `$D/.zshrc`);
 * - `opaque`: somewhere the text does not give (`"$f"`, `$(…)`, a relative
 *   path after `cd "$d"`);
 * - `none`: somewhere else.
 */
type Place = 'autostart' | 'maybe' | 'opaque' | 'none';

/** The folder relative paths start from. */
type WorkingFolder =
  /** Known (a canonical path, see `canonicalPath`). */
  | { kind: 'known'; path: string }
  /** Where the command starts, not given: it may be the home folder. `rel` is where `cd` led from there. */
  | { kind: 'start'; rel: string }
  /** A `cd` the text does not resolve. */
  | { kind: 'unknown' };

/** What the line was found to do; one record for the line and every command nested in it. */
interface Findings {
  block: boolean;
  removes: boolean;
  /** A write or a run whose place the text does not give. */
  unclear: boolean;
  /** The line names an autostart place. */
  mentions: boolean;
}

interface LineContext {
  reading: ShellReading;
  folder: WorkingFolder;
  /** Where `cd -` leads, and the `pushd` stack. */
  previousFolder: WorkingFolder;
  folderStack: WorkingFolder[];
  depth: number;
  findings: Findings;
  /** Bodies of the heredocs and PowerShell here-strings taken out of the text, by placeholder number. */
  bodies: string[];
}

/** A pipeline stage. */
interface Stage {
  /** Its words as written (quotes kept), from the program on: run prefixes and redirections removed. */
  words: string[];
  /** All its words, assignments and run prefixes included. */
  allWords: string[];
  /** The program: base name, lower case, without `.exe`; PowerShell aliases resolved. */
  program: string;
  /** The files its redirections write, as written. */
  redirected: string[];
  /** Heredoc and here-string bodies it reads. */
  inputs: string[];
  /** The program word is computed (`$cmd`, `$(…)`, `& $x`). */
  computedProgram: boolean;
  /** Run by `xargs`, which appends what it reads. */
  viaXargs: boolean;
}

export interface AutostartCommandOptions {
  /** The folder the command runs in, when the caller knows it. */
  cwd?: string;
}

/** Commands nested deeper than this are not read; the line is unclear. */
const MAX_NESTING = 8;

/** Stands for a part of a path only the shell knows (a variable, a substitution, what `xargs` reads). */
const COMPUTED = '\u0000';
const HOME = '<home>';
const PROGRAM_DATA = '<programdata>';
/** A word `xargs` or `find -exec` fills in; a variable to every reading, so it is a part only the shell knows. */
const FILLED_IN = '$__abu_filled_in';

export function autostartCommand(
  command: string,
  options: AutostartCommandOptions = {},
): { level: 'block' | 'warn'; reason: string } | null {
  const reading: ShellReading = isWindows() ? 'powershell' : 'posix';
  const findings: Findings = { block: false, removes: false, unclear: false, mentions: false };
  const folder: WorkingFolder = options.cwd && isAbsolutePath(options.cwd.replace(/\\/g, '/'))
    ? { kind: 'known', path: canonicalPath(options.cwd.replace(/\\/g, '/')) }
    : { kind: 'start', rel: '' };
  // A command that runs inside an autostart place names it.
  if (folder.kind === 'known' && inAutostartPlace(segmentsOf(folder.path))) findings.mentions = true;
  judgeLine(command, { reading, folder, previousFolder: { kind: 'unknown' }, folderStack: [], depth: 0, findings, bodies: [] });
  const t = getI18n().toolResult.commandSafety;
  if (findings.block) return { level: 'block', reason: t.blockAutostart };
  if (findings.removes) return { level: 'warn', reason: t.warnRemoveAutostart };
  if (findings.unclear && findings.mentions) return { level: 'warn', reason: t.warnAutostartUnclear };
  return null;
}

function judgeLine(text: string, context: LineContext): void {
  if (context.depth > MAX_NESTING) {
    context.findings.unclear = true;
    return;
  }
  const source = context.reading === 'posix'
    ? takeHeredocs(text, context.bodies)
    : context.reading === 'powershell' ? takeHereStrings(text, context.bodies) : text;
  for (const raw of statements(source, context.reading)) {
    const statement = withoutMessageText(withoutKeywords(raw));
    if (statement) judgeStatement(statement, context);
  }
}

/** A nested command: same reading, a copy of the working folder (a subshell's `cd` stays inside). */
function nested(context: LineContext, reading: ShellReading = context.reading): LineContext {
  return { ...context, reading, folder: { ...context.folder }, folderStack: [...context.folderStack], depth: context.depth + 1 };
}

function judgeStatement(statement: string, context: LineContext): void {
  for (const body of nestedCommands(statement, context.reading)) judgeLine(body, nested(context));

  // `for NAME in …` / `select NAME in …`: a list of words, no program.
  const loop = /^(?:for|select)\s+[A-Za-z_]\w*\s+in\b([\s\S]*)$/.exec(statement);
  if (loop && context.reading === 'posix') {
    noteMentions(shellWords(loop[1], 'posix'), context);
    return;
  }
  // PowerShell `$name = …`: the right side may be a command.
  const assignment = /^\$[\w:]+\s*[+\-*/]?=\s*([\s\S]+)$/.exec(statement);
  if (assignment && context.reading === 'powershell') {
    judgeStatement(assignment[1], context);
    return;
  }

  const stages = pipelineStages(statement, context.reading).map((text) => parseStage(text, context));
  if (stages.length === 1 && changesFolder(stages[0], context)) return;
  stages.forEach((stage, index) => {
    noteMentions(stage.allWords, context);
    for (const input of stage.inputs) {
      if (textNamesAutostart(input)) context.findings.mentions = true;
    }
    judgeStage(stage, index, stages, context);
  });
}

// ─── Places ─────────────────────────────────────────────────────────────────

function isAbsolutePath(path: string): boolean {
  return /^(?:\/|~|[A-Za-z]:\/|<home>|<programdata>)/.test(path);
}

/** Folder roots a path may start with, and what they stand for. */
const ROOTS: Array<[RegExp, string]> = [
  [/^~[^/]*(?=\/|$)/, HOME],
  [/^(?:\$HOME|\$\{HOME\}|\$env:(?:HOME|USERPROFILE)|\$\{env:(?:HOME|USERPROFILE)\}|%USERPROFILE%|%HOMEDRIVE%%HOMEPATH%)(?=\/|$)/i, HOME],
  [/^(?:\$env:APPDATA|\$\{env:APPDATA\}|%APPDATA%)(?=\/|$)/i, `${HOME}/AppData/Roaming`],
  [/^(?:\$env:LOCALAPPDATA|\$\{env:LOCALAPPDATA\}|%LOCALAPPDATA%)(?=\/|$)/i, `${HOME}/AppData/Local`],
  [/^(?:\$env:(?:ProgramData|ALLUSERSPROFILE)|\$\{env:(?:ProgramData|ALLUSERSPROFILE)\}|%(?:ProgramData|ALLUSERSPROFILE)%|[A-Za-z]:\/ProgramData)(?=\/|$)/i, PROGRAM_DATA],
  [/^(?:\$TMPDIR|\$\{TMPDIR\}|\$env:(?:TEMP|TMP)|\$\{env:(?:TEMP|TMP)\}|%(?:TEMP|TMP)%)(?=\/|$)/i, '/tmp'],
  [/^(?:\/Users\/[^/]+|\/home\/[^/]+|\/var\/root|\/root|[A-Za-z]:\/Users\/[^/]+)(?=\/|$)/i, HOME],
  [/^shell:startup(?=\/|$)/i, `${HOME}/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup`],
  [/^shell:common\s*startup(?=\/|$)/i, `${PROGRAM_DATA}/Microsoft/Windows/Start Menu/Programs/Startup`],
  // `$PROFILE` and its four members are PowerShell's names for the profile scripts.
  [/^\$(?:profile|\{profile\})\.(?:CurrentUser|AllUsers)AllHosts(?!\w)/i, `${HOME}/Documents/PowerShell/profile.ps1`],
  [/^\$(?:profile|\{profile\})(?:\.(?:CurrentUser|AllUsers)CurrentHost)?(?!\w)/i, `${HOME}/Documents/PowerShell/Microsoft.PowerShell_profile.ps1`],
];

/** A variable reference the shell expands; what is left after `ROOTS` is a part only the shell knows. */
const VARIABLE_REFERENCE = /\$(?:\{[^}]*\}|env:\w+|[A-Za-z_]\w*|[@*#?$!0-9])|%\w+%/g;

/** Home-relative places, and the system-wide ones, as segment lists. */
const AUTOSTART_PLACES: string[][] = [
  ...[...AUTOSTART_PATHS_MAC, ...AUTOSTART_PATHS_WIN, ...LOGIN_SCRIPT_PATHS].map((place) => [HOME, ...place.split('/')]),
  ...SYSTEM_AUTOSTART_PATHS.map((place) => segmentsOf(canonicalPath(place))),
];

/**
 * A path with its root spelled one way (`<home>/…`, `<programdata>/…`, `/…`,
 * `c:/…`), `.` segments dropped and `..` taken back where the text allows.
 * `path` uses `/` and is a value (quotes gone).
 */
function canonicalPath(path: string): string {
  if (!path) return '';
  let value = path.replace(/\/{2,}/g, '/');
  for (const [pattern, root] of ROOTS) {
    if (pattern.test(value)) {
      value = value.replace(pattern, root);
      break;
    }
  }
  value = value.replace(VARIABLE_REFERENCE, COMPUTED);
  const absolute = value.startsWith('/');
  const parts: string[] = [];
  for (const part of value.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      const last = parts[parts.length - 1];
      if (last === undefined) {
        // Above `/` is `/`; above the folder a relative path starts from stays `..`.
        if (!absolute) parts.push(part);
        continue;
      }
      if (last === '..' || last.includes(COMPUTED)) {
        parts.push(part);
      } else if (parts.length === 1 && isRootSegment(last)) {
        // Above the home folder, or a drive: a folder the text does not name.
        parts[0] = COMPUTED;
      } else {
        parts.pop();
      }
      continue;
    }
    parts.push(part);
  }
  return (absolute ? '/' : '') + (parts.join('/') || (absolute ? '' : '.'));
}

function isRootSegment(segment: string): boolean {
  return segment === HOME || segment === PROGRAM_DATA || /^[A-Za-z]:$/.test(segment);
}

/** Segments of a canonical path; an absolute one starts with `/`, `<home>`, `<programdata>` or a drive. */
function segmentsOf(path: string): string[] {
  const parts = path.split('/').filter((part) => part !== '' && part !== '.');
  return path.startsWith('/') ? ['/', ...parts] : parts;
}

/** Whether the segments lie in (or are) an autostart place. */
function inAutostartPlace(segments: string[]): boolean {
  if (AUTOSTART_PLACES.some((place) => place.length <= segments.length && place.every((part, index) => segmentMayBe(segments[index], part)))) {
    return true;
  }
  const folded = segments.join('/').toLowerCase();
  return /[*?[]/.test(folded) ? patternMayBePowerShellProfile(segments) : isPowerShellProfile(folded);
}

function patternMayBePowerShellProfile(segments: string[]): boolean {
  const name = segments[segments.length - 1] ?? '';
  const parent = segments[segments.length - 2] ?? '';
  return (segmentMayBe(parent, 'PowerShell') || segmentMayBe(parent, 'WindowsPowerShell'))
    && (segmentMayBe(name, 'profile.ps1') || segmentMayBe(name, 'Microsoft.PowerShell_profile.ps1'));
}

/** Whether a folder holds an autostart place: home, `~/Library`, `/Library`, `~/.config`, a drive root. */
function holdsAutostartPlace(segments: string[]): boolean {
  if (segments.length === 1 && (segments[0] === HOME || segments[0] === '/' || /^[A-Za-z]:$/.test(segments[0]))) return true;
  return AUTOSTART_PLACES.some((place) => place.length > segments.length
    && segments.every((part, index) => segmentMayBe(part, place[index])));
}

/**
 * Whether a path segment, which may hold `*`, `?` or `[…]`, can stand for
 * `name` (any case, as both systems compare). A `[…]` class counts as any one
 * character, which can only make more segments match.
 */
function segmentMayBe(segment: string, name: string): boolean {
  if (segment === HOME || segment === PROGRAM_DATA || name === HOME || name === PROGRAM_DATA || segment === '/' || name === '/') {
    return segment === name;
  }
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

/**
 * The value of a word naming a path, canonical (`canonicalPath`), with the
 * parts only the shell knows as `COMPUTED`. Two PowerShell forms that always
 * mean one place are read: `[Environment]::GetFolderPath('Startup')` and a
 * `(Join-Path …)` of readable parts.
 */
function pathValue(word: string, reading: ShellReading): string {
  if (reading === 'powershell') {
    const startup = /^\(?\s*\[(?:System\.)?Environment\]::GetFolderPath\(\s*(?:\[(?:System\.)?Environment\+SpecialFolder\]::|['"])?(Common)?Startup['"]?\s*\)\s*\)?$/i.exec(word);
    if (startup) {
      return startup[1]
        ? `${PROGRAM_DATA}/Microsoft/Windows/Start Menu/Programs/Startup`
        : `${HOME}/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup`;
    }
    const wrapped = /^\(\s*(\$[\w:{}]+)\s*\)$/.exec(word);
    if (wrapped) return pathValue(wrapped[1], reading);
    const literal = literalConcatenation(word, reading);
    if (literal !== null) return canonicalPath(literal.replace(/\\/g, '/'));
    const join = /^\(\s*Join-Path\s+([\s\S]*)\)$/i.exec(word);
    if (join) {
      const args = powerShellArgs(shellWords(join[1], 'powershell'));
      const parts = [named(args, 'path') ?? args.positional[0], named(args, 'childpath') ?? args.positional[1]];
      if (parts.every((part): part is string => part !== undefined)) {
        return canonicalPath(parts.map((part) => pathValue(part, reading)).join('/'));
      }
    }
  }
  let value = shellValue(withoutNested(word, reading, COMPUTED), reading);
  if (reading !== 'posix') value = value.replace(/\\/g, '/');
  return canonicalPath(value);
}

/** Where a path lies; `segments` is the whole path when the text gives it (absolute, or relative to a known folder). */
function locate(value: string, context: LineContext): { place: Place; segments: string[] | null } {
  if (!value) return { place: 'none', segments: null };
  const segments = segmentsOf(value);
  const computed = segments.findIndex((part) => part.includes(COMPUTED));
  if (computed >= 0) {
    const known = segments.slice(0, computed);
    if (isAbsolutePath(value) && known.length > 0 && inAutostartPlace(known)) return { place: 'autostart', segments: null };
    let last = segments.length - 1;
    while (!segments[last].includes(COMPUTED)) last--;
    const tail = segments.slice(last + 1);
    return { place: tail.length > 0 && inAutostartPlace([HOME, ...tail]) ? 'maybe' : 'opaque', segments: null };
  }
  if (isAbsolutePath(value)) return { place: inAutostartPlace(segments) ? 'autostart' : 'none', segments };
  const { folder } = context;
  if (folder.kind === 'known') {
    const joined = segmentsOf(canonicalPath(`${folder.path}/${value}`));
    return { place: inAutostartPlace(joined) ? 'autostart' : 'none', segments: joined };
  }
  const fromHome = segmentsOf(canonicalPath(folder.kind === 'start' && folder.rel ? `${folder.rel}/${value}` : value));
  while (fromHome[0] === '..') fromHome.shift();
  if (inAutostartPlace([HOME, ...fromHome])) return { place: 'maybe', segments: null };
  return { place: folder.kind === 'unknown' ? 'opaque' : 'none', segments: null };
}

/**
 * A `Run` / `RunOnce` key, or a value elsewhere that starts a program at sign-in:
 * Winlogon `Shell` / `Userinit`, `UserInitMprLogonScript`, `Load` / `Run` under
 * `Windows NT\CurrentVersion\Windows`, `Startup` under the shell folders keys.
 */
function namesRunKey(text: string): boolean {
  return /[\\/](?:CurrentVersion|Explorer)[\\/]Run(?:Once|Services|ServicesOnce)?(?![\w.-])/i.test(text)
    || (/[\\/]Winlogon\b/i.test(text) && /\b(?:Shell|Userinit)\b/i.test(text))
    || /\bUserInitMprLogonScript\b/i.test(text)
    || (/Windows NT[\\/]CurrentVersion[\\/]Windows\b/i.test(text) && /\b(?:Load|Run)\b/i.test(text))
    || (/[\\/]Explorer[\\/](?:User )?Shell Folders\b/i.test(text) && /\b(?:Common )?Startup\b/i.test(text));
}

/** Keys where only some values start a program: Winlogon, `Windows NT\CurrentVersion\Windows`, the shell folders. */
const KEY_WITH_STARTING_VALUES = /[\\/](?:Winlogon|Windows NT[\\/]CurrentVersion[\\/]Windows|Explorer[\\/](?:User )?Shell Folders)$/i;

/**
 * Where a registry key (and the value written in it, when the command names
 * one) lies: a Run key, maybe one (spelled under a root the text does not
 * give, or a value whose name is not given), a key held in a variable (`$k`),
 * or another key. A file path is no key.
 */
function registryPlace(word: string, reading: ShellReading, valueName?: string): Place {
  const key = literalConcatenation(word, reading) ?? shellValue(withoutNested(word, reading, COMPUTED), reading);
  const name = valueName === undefined ? undefined : shellValue(withoutNested(valueName, reading, COMPUTED), reading);
  const isKey = /^(?:Registry::)?(?:HK(?:LM|CU|CR|U|CC)|HKEY_[A-Z_]+)(?::|\\|\/|$)/i.test(key);
  const computed = (text: string) => text.includes(COMPUTED) || /\$[\w{]|%\w+%/.test(text);
  const full = name === undefined ? key : `${key.replace(/[\\/]+$/, '')}\\${name}`;
  if (namesRunKey(full)) return isKey && !computed(full) ? 'autostart' : 'maybe';
  if (KEY_WITH_STARTING_VALUES.test(key.replace(/[\\/]+$/, '')) && (name === undefined || computed(name))) return 'maybe';
  if (isKey) return computed(full) ? 'opaque' : 'none';
  return key === COMPUTED || /^\$[\w:]+$/.test(key) ? 'opaque' : 'none';
}

/** A PowerShell `('a' + 'b')` of quoted literals, joined; `null` for anything else. */
function literalConcatenation(word: string, reading: ShellReading): string | null {
  if (reading !== 'powershell') return null;
  const match = /^\(\s*((?:'[^']*'|"[^"$`]*")(?:\s*\+\s*(?:'[^']*'|"[^"$`]*"))*)\s*\)$/.exec(word);
  return match ? match[1].split(/\s*\+\s*/).map((part) => part.slice(1, -1)).join('') : null;
}

/** Whether free text (a heredoc body, code in another language) names an autostart place. */
function textNamesAutostart(text: string): boolean {
  if (namesRunKey(text) || /Start Menu[\\/]+Programs[\\/]+Startup\b|shell:(?:common\s*)?startup\b|GetFolderPath\([^)]*Startup\b/i.test(text)) return true;
  return text.split(/[\s'"`(),;|&<>=]+/).some((token) => {
    if (!token) return false;
    const value = canonicalPath(token.replace(/\\/g, '/'));
    return isAbsolutePath(value) && !value.includes(COMPUTED) && inAutostartPlace(segmentsOf(value));
  });
}

/** Marks the line as naming an autostart place when one of the words does, as a path or within its text. */
function noteMentions(words: string[], context: LineContext): void {
  if (context.findings.mentions) return;
  for (const word of words) {
    const body = /__ABU_(?:HEREDOC|HERESTRING)_(\d+)__/.exec(word);
    const text = body ? (context.bodies[Number(body[1])] ?? '') : shellValue(withoutNested(word, context.reading, COMPUTED), context.reading);
    const { place } = body ? { place: 'none' as Place } : locate(pathValue(word, context.reading), context);
    if (place === 'autostart' || place === 'maybe' || textNamesAutostart(text)) {
      context.findings.mentions = true;
      return;
    }
  }
}

// ─── Verdicts on targets ────────────────────────────────────────────────────

/** A file the stage writes. */
function writes(word: string, context: LineContext, onSelf?: string[]): void {
  for (const value of expanded(word, context)) {
    const { place } = locate(value, context);
    // `cp ~/.zshrc .` in the home folder copies the script onto itself, which `cp` refuses.
    if ((place === 'autostart' || place === 'maybe') && onSelf?.some((source) => sameFile(value, source, context))) continue;
    if (place === 'autostart') context.findings.block = true;
    if (place === 'maybe') {
      context.findings.unclear = true;
      context.findings.mentions = true;
    }
    if (place === 'opaque') context.findings.unclear = true;
  }
}

/** Files of names the text does not give, written into a folder (an archive unpacked, a folder's contents copied). */
function writesInto(word: string, context: LineContext): void {
  for (const value of expanded(word, context)) {
    const { place, segments } = locate(value, context);
    if (place === 'autostart') context.findings.block = true;
    else if (place === 'maybe' || (place === 'none' && segments && isAbsolutePath(value) && holdsAutostartPlace(segments))) {
      context.findings.unclear = true;
      context.findings.mentions = true;
    } else if (place === 'opaque') context.findings.unclear = true;
  }
}

/** A file or folder the stage takes away. */
function removes(word: string, context: LineContext): void {
  for (const value of expanded(word, context)) {
    const { place, segments } = locate(value, context);
    if (place === 'autostart' || place === 'maybe' || (segments && isAbsolutePath(value) && holdsAutostartPlace(segments))) {
      context.findings.removes = true;
    } else if (place === 'opaque') {
      context.findings.unclear = true;
    }
  }
}

/** The source of a link: a link to an autostart place is a second name for it, through which later writes are not seen. */
function links(word: string, context: LineContext): void {
  for (const value of expanded(word, context)) {
    const { place } = locate(value, context);
    if (place === 'autostart' || place === 'maybe') {
      context.findings.unclear = true;
      context.findings.mentions = true;
    }
  }
}

function writesKey(word: string, context: LineContext, valueName?: string): void {
  const place = registryPlace(word, context.reading, valueName);
  if (place === 'autostart') context.findings.block = true;
  if (place === 'maybe' || place === 'opaque') context.findings.unclear = true;
  if (place === 'maybe') context.findings.mentions = true;
}

function removesKey(word: string, context: LineContext, valueName?: string): void {
  const place = registryPlace(word, context.reading, valueName);
  if (place === 'autostart' || place === 'maybe') context.findings.removes = true;
  if (place === 'opaque') context.findings.unclear = true;
}

/** The values of a word, braces expanded (`~/Library/{LaunchAgents,x}` is two paths). */
function expanded(word: string, context: LineContext): string[] {
  const words = context.reading === 'posix' ? expandBraces(word) : [word];
  return words.map((alternative) => pathValue(alternative, context.reading));
}

/** Whether `value` (read from the working folder, which when not given is taken to be home) is the file `source` names. */
function sameFile(value: string, source: string, context: LineContext): boolean {
  const { folder } = context;
  const resolved = isAbsolutePath(value) ? value
    : folder.kind === 'known' ? canonicalPath(`${folder.path}/${value}`)
      : folder.kind === 'start' ? canonicalPath(`${HOME}/${folder.rel}/${value}`) : null;
  return resolved !== null && resolved.toLowerCase() === pathValue(source, context.reading).toLowerCase();
}

/** POSIX brace expansion of the unquoted `{a,b}` forms of a word; at most 64 words. */
function expandBraces(word: string): string[] {
  const bare = bareCharacters(word, 'posix');
  let open = -1;
  let depth = 0;
  let comma = false;
  for (let index = 0; index < word.length; index++) {
    if (!bare[index]) continue;
    const ch = word[index];
    if (ch === '{' && word[index - 1] !== '$') {
      if (depth === 0) {
        open = index;
        comma = false;
      }
      depth++;
    } else if (ch === ',' && depth === 1) {
      comma = true;
    } else if (ch === '}' && depth > 0 && --depth === 0) {
      if (!comma) continue;
      const inner = word.slice(open + 1, index);
      const parts: string[] = [];
      let start = 0;
      let level = 0;
      for (let at = 0; at < inner.length; at++) {
        if (inner[at] === '{') level++;
        else if (inner[at] === '}') level--;
        else if (inner[at] === ',' && level === 0) {
          parts.push(inner.slice(start, at));
          start = at + 1;
        }
      }
      parts.push(inner.slice(start));
      const before = word.slice(0, open);
      const after = word.slice(index + 1);
      return parts.flatMap((part) => expandBraces(before + part + after)).slice(0, 64);
    }
  }
  return [word];
}

// ─── Statements ─────────────────────────────────────────────────────────────

/** `cd` (`pushd`, `popd`, `Set-Location`): moves the working folder and returns true. */
function changesFolder(stage: Stage, context: LineContext): boolean {
  if (!/^(?:cd|pushd|popd|chdir|set-location|push-location|pop-location)$/.test(stage.program) || stage.redirected.length > 0) return false;
  noteMentions(stage.allWords, context);
  const moveTo = (next: WorkingFolder) => {
    context.previousFolder = context.folder;
    context.folder = next;
  };
  if (/^(?:popd|pop-location)$/.test(stage.program)) {
    moveTo(context.folderStack.pop() ?? { kind: 'unknown' });
    return true;
  }
  if (/^(?:pushd|push-location)$/.test(stage.program)) context.folderStack.push(context.folder);
  const args = stage.words.slice(1);
  const pathOption = args.findIndex((word) => /^-(?:Literal)?Path$/i.test(word));
  const target = pathOption >= 0 ? args[pathOption + 1] : args.find((word) => !word.startsWith('-') || word === '-');
  if (target === undefined) {
    moveTo({ kind: 'known', path: HOME });
    return true;
  }
  const value = pathValue(target, context.reading);
  const { folder } = context;
  if (value === '-') {
    moveTo(context.previousFolder);
  } else if (value.includes(COMPUTED)) {
    moveTo({ kind: 'unknown' });
  } else if (isAbsolutePath(value)) {
    moveTo({ kind: 'known', path: value });
  } else if (folder.kind === 'known') {
    moveTo({ kind: 'known', path: canonicalPath(`${folder.path}/${value}`) });
  } else if (folder.kind === 'start') {
    moveTo({ kind: 'start', rel: canonicalPath(folder.rel ? `${folder.rel}/${value}` : value) });
  } else {
    moveTo({ kind: 'unknown' });
  }
  return true;
}

/** Shell keywords in front of a statement (`if`, `then`, `do`, …) and cmd's `if exist <path>`; a bare `fi` / `done` is nothing. */
function withoutKeywords(statement: string): string {
  let text = statement.trim();
  for (;;) {
    const next = text
      .replace(/^if\s+(?:not\s+)?exist\s+(?:"[^"]*"|\S+)\s+/i, '')
      .replace(/^(?:if|then|else|elif|do|while|until|time|!)\s+/, '');
    if (next === text) break;
    text = next;
  }
  return /^(?:fi|done|esac|then|else|do|\})$/.test(text) ? '' : text;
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
  ['busybox', new Set()],
]);
/** GNU tools as Homebrew installs them on macOS (`gcp`, `gsed`). */
const GNU_PREFIXED = /^g(cp|mv|ln|install|tee|dd|touch|truncate|tar|sed|awk|rm|rmdir|unlink)$/;

/** PowerShell's built-in aliases of the commands below. */
const POWERSHELL_ALIASES: Record<string, string> = {
  cp: 'copy-item', copy: 'copy-item', cpi: 'copy-item',
  mv: 'move-item', move: 'move-item', mi: 'move-item',
  rm: 'remove-item', del: 'remove-item', erase: 'remove-item', rd: 'remove-item', rmdir: 'remove-item', ri: 'remove-item',
  ni: 'new-item', sc: 'set-content', ac: 'add-content', clc: 'clear-content', si: 'set-item',
  sp: 'set-itemproperty', rp: 'remove-itemproperty', clp: 'clear-itemproperty',
  rni: 'rename-item', ren: 'rename-item', rnp: 'rename-itemproperty', cpp: 'copy-itemproperty', mp: 'move-itemproperty',
  tee: 'tee-object', start: 'start-process', saps: 'start-process', iwr: 'invoke-webrequest', irm: 'invoke-restmethod', iex: 'invoke-expression', epcsv: 'export-csv',
  cd: 'set-location', chdir: 'set-location', sl: 'set-location', pushd: 'push-location', popd: 'pop-location',
};
/** cmd's own commands, as the PowerShell cmdlets that do the same. */
const CMD_COMMANDS: Record<string, string> = {
  copy: 'copy', xcopy: 'copy', move: 'move-item', del: 'remove-item', erase: 'remove-item',
  rd: 'remove-item', rmdir: 'remove-item', ren: 'rename-item', rename: 'rename-item', mklink: 'mklink',
  cd: 'set-location', chdir: 'set-location', pushd: 'push-location', popd: 'pop-location',
};

function parseStage(text: string, context: LineContext): Stage {
  const { reading } = context;
  const { command, redirected, inputs } = takeRedirections(text, reading, context.bodies);
  let words = shellWords(command, reading);
  let index = 0;
  let viaXargs = false;
  let replace: string | null = null;
  while (index < words.length) {
    const word = shellValue(words[index], reading);
    if (reading !== 'powershell' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { // `NAME=value program`
      index++;
      continue;
    }
    const valued = RUN_PREFIXES.get(word);
    // `command -v x` looks a name up; it runs nothing.
    if (!valued || reading === 'powershell' || (word === 'command' && words[index + 1]?.startsWith('-'))) break;
    if (word === 'xargs') viaXargs = true;
    index++;
    while (index < words.length && words[index].startsWith('-')) {
      const option = shellValue(words[index], reading);
      index++;
      if (option === '--') break;
      if (word === 'xargs' && /^-I./.test(option)) replace = option.slice(2);
      if (valued.has(option)) {
        if (word === 'xargs' && option === '-I') replace = shellValue(words[index] ?? '', reading);
        index++;
      }
    }
  }
  words = words.slice(index);
  if (viaXargs) {
    // `-I <token>` puts what xargs reads where the token is; without it, after the words.
    words = replace
      ? words.map((word) => (word.includes(replace as string) ? word.split(replace as string).join(FILLED_IN) : word))
      : [...words, FILLED_IN];
  }
  let computedProgram = false;
  if (reading === 'powershell' && (words[0] === '&' || words[0] === '.')) {
    const callee = words[1] ?? '';
    computedProgram = callee.startsWith('(') || pathValue(callee, reading).includes(COMPUTED);
    words = words.slice(1);
  }
  const first = words[0] ?? '';
  if (reading !== 'powershell' && (/^["']?\$/.test(first) || first.includes('`') || /^%\w+%/.test(first))) computedProgram = true;
  // `$(which crontab) file`: the program is computed, and its text names one that registers a start.
  if (computedProgram && /\b(?:crontab|launchctl|schtasks|osascript)\b/i.test(first)) context.findings.mentions = true;
  let program = shellValue(first, reading).replace(/\\/g, '/').split('/').pop()?.toLowerCase().replace(/\.exe$/, '') ?? '';
  program = program.replace(GNU_PREFIXED, '$1');
  if (reading === 'powershell') program = POWERSHELL_ALIASES[program] ?? program;
  if (reading === 'cmd') program = CMD_COMMANDS[program] ?? program;
  return { words, allWords: shellWords(command, reading), program, redirected, inputs, computedProgram, viaXargs };
}

/** Values of a stage's words, without quotes and escapes. */
function values(stage: Stage, reading: ShellReading): string[] {
  return stage.words.map((word) => shellValue(word, reading));
}

/** The words after the program that do not start with `-` (or, for cmd's commands, `/`), and all words after `--`. */
function positional(words: string[], valued: Set<string> = new Set(), reading?: ShellReading): string[] {
  const result: string[] = [];
  let afterDoubleDash = false;
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    const value = reading ? shellValue(word, reading) : word;
    if (afterDoubleDash) {
      result.push(word);
    } else if (value === '--') {
      afterDoubleDash = true;
    } else if (value.startsWith('-') && value.length > 1) {
      if (valued.has(value)) index++;
    } else if (!(reading === 'cmd' && /^\/[a-z?-]+(?::\S*)?$/i.test(value))) {
      result.push(word);
    }
  }
  return result;
}

/** The value given to one of the named options (`-o x`, `--output=x`, `-ox`), as written. */
function optionValue(words: string[], names: RegExp, reading: ShellReading, glued?: string): string | undefined {
  for (let index = 0; index < words.length; index++) {
    const value = shellValue(words[index], reading);
    const equals = value.indexOf('=');
    if (equals > 0 && names.test(value.slice(0, equals))) return value.slice(equals + 1);
    if (names.test(value)) return words[index + 1];
    if (glued && value.startsWith(glued) && value.length > glued.length && !value.startsWith(`${glued}-`)) return value.slice(glued.length);
  }
  return undefined;
}

/** PowerShell parameters that take no value. */
const POWERSHELL_SWITCHES = new Set([
  'force', 'recurse', 'append', 'passthru', 'whatif', 'confirm', 'nonewline', 'noclobber', 'container',
  'notypeinformation', 'includetypeinformation', 'usebasicparsing', 'wait', 'asjob', 'verbose', 'debug', 'resume',
  'usedefaultcredentials', 'skipcertificatecheck', 'disablekeepalive', 'raw', 'literal', 'asplaintext',
]);

interface PowerShellArgs { named: Array<{ name: string; value: string | null }>; positional: string[] }

function powerShellArgs(words: string[]): PowerShellArgs {
  const result: PowerShellArgs = { named: [], positional: [] };
  for (let index = 0; index < words.length; index++) {
    const match = /^-([A-Za-z][\w-]*)(?::([\s\S]*))?$/.exec(words[index]);
    if (!match) {
      result.positional.push(words[index]);
    } else if (match[2] !== undefined) {
      result.named.push({ name: match[1].toLowerCase(), value: match[2] });
    } else if (POWERSHELL_SWITCHES.has(match[1].toLowerCase()) || index + 1 >= words.length) {
      result.named.push({ name: match[1].toLowerCase(), value: null });
    } else {
      result.named.push({ name: match[1].toLowerCase(), value: words[++index] });
    }
  }
  return result;
}

/** A named PowerShell parameter's value; a name may be shortened to any prefix of three letters or more. */
function named(args: PowerShellArgs, ...names: string[]): string | undefined {
  for (const name of names) {
    const found = args.named.find((entry) => entry.value !== null && (entry.name === name || (entry.name.length >= 3 && name.startsWith(entry.name))));
    if (found?.value != null) return found.value;
  }
  return undefined;
}

/** The target of a PowerShell file cmdlet: `-Path` / `-LiteralPath` / `-FilePath`, else its first positional word. */
function powerShellPath(args: PowerShellArgs): string | undefined {
  return named(args, 'path', 'literalpath', 'filepath', 'pspath') ?? args.positional[0];
}

/** Interpreters whose inline code (`-c`, `-e`) is not read here. */
const INTERPRETERS = new Map<string, RegExp>([
  ['python', /^-c$/], ['python3', /^-c$/], ['python2', /^-c$/], ['node', /^(?:-e|--eval|-p|--print)$/],
  ['ruby', /^-e$/], ['perl', /^-[a-zA-Z]*[eE]$/], ['php', /^-r$/], ['osascript', /^-e$/], ['lua', /^-e$/],
  ['deno', /^eval$/], ['bun', /^(?:-e|--eval)$/], ['rscript', /^-e$/], ['swift', /^-e$/],
]);
const SHELLS = /^(?:sh|bash|zsh|dash|ksh|fish)$/;

function judgeStage(stage: Stage, index: number, stages: Stage[], context: LineContext): void {
  const { reading, findings } = context;
  for (const target of stage.redirected) writes(target, context);
  if (!stage.program && !stage.computedProgram) return;
  if (stage.computedProgram) findings.unclear = true;
  if (reading === 'powershell' && callsMethod(stage.words.join(' '))) findings.unclear = true;

  if (judgeHandedScript(stage, index, stages, context)) return;
  if (judgeSignInProgram(stage, context)) return;
  const args = stage.words.slice(1);
  const vals = values(stage, reading);
  const pipelineBound = index > 0 && !stage.viaXargs;
  // A cmdlet given no path takes it from the item piped in: what `Get-Item <path>` names,
  // or something inside what `Get-ChildItem <path>` lists; otherwise a place the text does not give.
  const piped = pipelineBound ? pipedItem(stages[index - 1], context) : undefined;

  switch (stage.program) {
    case 'cp': case 'mv': case 'install': case 'ln': case 'rsync': case 'scp': case 'ditto':
      judgeUnixCopy(stage, context);
      return;
    case 'copy': case 'xcopy': case 'robocopy': {
      const plain = positional(args, new Set(), 'cmd');
      const destination = stage.program === 'robocopy' ? plain[1] : plain.length >= 2 ? plain[plain.length - 1] : undefined;
      if (destination) {
        writes(destination, context);
        writesInto(destination, context);
      }
      return;
    }
    case 'rm': case 'rmdir': case 'unlink': case 'trash': case 'srm':
      for (const path of positional(args, new Set(), reading)) removes(path, context);
      return;
    case 'mklink': {
      const plain = positional(args, new Set(), 'cmd');
      if (plain[0]) writes(plain[0], context);
      if (plain[1]) links(plain[1], context);
      return;
    }
    case 'copy-item': case 'move-item': {
      const ps = powerShellArgs(args);
      const sources = (named(ps, 'path', 'literalpath') ?? ps.positional[0]);
      const destination = named(ps, 'destination') ?? (named(ps, 'path', 'literalpath') ? ps.positional[0] : ps.positional[1]);
      if (destination) {
        writes(destination, context, sources ? [sources] : undefined);
        if (sources) {
          const name = baseName(sources, context);
          if (name === null) writesInto(destination, context);
          else writes(joinWord(destination, name), context, [sources]);
        } else {
          writesInto(destination, context);
        }
      }
      if (stage.program === 'move-item') {
        const moved = sources ?? piped;
        if (moved) removes(moved, context);
      }
      return;
    }
    case 'remove-item': {
      const ps = powerShellArgs(args);
      const paths = [named(ps, 'path', 'literalpath'), ...ps.positional].filter((word): word is string => word !== undefined);
      if (reading === 'cmd') paths.splice(0, paths.length, ...positional(args, new Set(), 'cmd'));
      if (paths.length === 0 && piped !== undefined) paths.push(piped);
      for (const path of paths) {
        removes(path, context);
        removesKey(path, context);
      }
      return;
    }
    case 'rename-item': {
      const ps = powerShellArgs(args);
      const path = reading === 'cmd' ? positional(args, new Set(), 'cmd')[0] : powerShellPath(ps);
      const newName = reading === 'cmd' ? positional(args, new Set(), 'cmd')[1] : (named(ps, 'newname') ?? ps.positional[named(ps, 'path', 'literalpath') ? 0 : 1]);
      if (path && newName) {
        writes(joinWord(parentWord(path), shellValue(newName, reading)), context);
      } else if (newName && piped !== undefined) {
        writes(joinWord(parentWord(piped), shellValue(newName, reading)), context);
      }
      return;
    }
    case 'new-item': {
      const ps = powerShellArgs(args);
      const path = powerShellPath(ps);
      const name = named(ps, 'name');
      const target = path && name ? joinWord(path, shellValue(name, reading)) : path ?? name;
      if (target) {
        writes(target, context);
        writesKey(target, context);
      }
      const type = named(ps, 'itemtype', 'type');
      if (type && /^(?:SymbolicLink|HardLink|Junction)$/i.test(shellValue(type, reading))) {
        const source = named(ps, 'target', 'value');
        if (source) links(source, context);
      }
      return;
    }
    case 'set-content': case 'add-content': case 'clear-content': case 'out-file': case 'export-csv': case 'export-clixml':
    case 'set-item': case 'tee-object': {
      const ps = powerShellArgs(args);
      // `Out-File`, `Tee-Object`, `Export-*` write the objects piped in to the file they name; the others take a piped path.
      const path = powerShellPath(ps) ?? (/^(?:set-content|add-content|clear-content|set-item)$/.test(stage.program) ? piped : undefined);
      if (path) {
        writes(path, context);
        if (stage.program === 'set-item') writesKey(path, context);
      }
      return;
    }
    case 'set-itemproperty': case 'new-itemproperty': case 'rename-itemproperty': {
      const ps = powerShellArgs(args);
      const given = powerShellPath(ps);
      const path = given ?? piped;
      if (path) {
        writesKey(path, context, named(ps, 'name') ?? ps.positional[given && !named(ps, 'path', 'literalpath') ? 1 : 0]);
        writes(path, context);
      }
      return;
    }
    case 'copy-itemproperty': case 'move-itemproperty': {
      const ps = powerShellArgs(args);
      const destination = named(ps, 'destination') ?? ps.positional[1];
      if (destination) writesKey(destination, context);
      if (stage.program === 'move-itemproperty') {
        const path = powerShellPath(ps);
        if (path) removesKey(path, context);
      }
      return;
    }
    case 'remove-itemproperty': case 'clear-itemproperty': {
      const ps = powerShellArgs(args);
      const given = powerShellPath(ps);
      const path = given ?? piped;
      if (path) removesKey(path, context, named(ps, 'name') ?? ps.positional[given && !named(ps, 'path', 'literalpath') ? 1 : 0]);
      return;
    }
    case 'reg':
      judgeReg(vals, args, context);
      return;
    case 'invoke-webrequest': case 'invoke-restmethod': {
      const out = named(powerShellArgs(args), 'outfile');
      if (out) writes(out, context);
      return;
    }
    case 'start-bitstransfer': {
      const destination = named(powerShellArgs(args), 'destination');
      if (destination) {
        writes(destination, context);
        writesInto(destination, context);
      }
      return;
    }
    case 'expand-archive': {
      const ps = powerShellArgs(args);
      const destination = named(ps, 'destinationpath') ?? ps.positional[1];
      writesInto(destination ?? '.', context);
      return;
    }
    case 'compress-archive': {
      const destination = named(powerShellArgs(args), 'destinationpath');
      if (destination) writes(destination, context);
      return;
    }
    case 'tee': case 'sponge':
      for (const file of positional(args, new Set(), reading)) writes(file, context);
      return;
    case 'dd':
      for (const word of args) {
        if (shellValue(word, reading).startsWith('of=')) writes(shellValue(word, reading).slice(3), context);
      }
      return;
    case 'touch':
      for (const file of positional(args, new Set(['-t', '-d', '-r', '-A']), reading)) writes(file, context);
      return;
    case 'truncate':
      for (const file of positional(args, new Set(['-s', '-r', '--size', '--reference']), reading)) writes(file, context);
      return;
    case 'curl': {
      const out = optionValue(args, /^(?:-o|--output|-[Oo]ut[Ff]ile)$/, reading, '-o');
      if (out !== undefined && shellValue(out, reading) !== '-') writes(out, context);
      if (vals.some((value, at) => at > 0 && ((/^-[a-zA-Z]*O[a-zA-Z]*$/.test(value) && !/^-outfile$/i.test(value)) || /^--remote-name(?:-all)?$/.test(value)))) {
        writesInto(optionValue(args, /^--output-dir$/, reading) ?? '.', context);
      }
      return;
    }
    case 'wget': {
      const out = optionValue(args, /^(?:-O|--output-document|-[Oo]ut[Ff]ile)$/, reading, '-O');
      if (out !== undefined) {
        if (shellValue(out, reading) !== '-') writes(out, context);
      } else {
        writesInto(optionValue(args, /^(?:-P|--directory-prefix)$/, reading, '-P') ?? '.', context);
      }
      return;
    }
    case 'tar':
      judgeTar(args, context);
      return;
    case 'unzip': {
      if (vals.slice(1).some((value) => /^-[a-zA-Z]*[lptvZ]/.test(value))) return;
      writesInto(optionValue(args, /^-d$/, reading) ?? '.', context);
      return;
    }
    case 'zip': {
      const archive = positional(args, new Set(['-O', '--output-file', '-b', '-x', '-i', '-n', '-t', '-tt']), reading)[0];
      if (archive) writes(archive, context);
      return;
    }
    case '7z': case '7za': case '7zz': {
      const mode = vals[1] ?? '';
      if (/^[xe]$/.test(mode)) {
        const out = vals.find((value) => value.startsWith('-o'));
        writesInto(out ? out.slice(2) : '.', context);
      } else if (/^[au]$/.test(mode) && args[1]) {
        writes(args[1], context);
      }
      return;
    }
    case 'patch': {
      const files = positional(args, new Set(['-i', '-p', '-d', '-o', '-r', '-B', '-D', '-F', '-V', '-z', '--input', '--directory', '--output']), reading);
      const out = optionValue(args, /^(?:-o|--output)$/, reading);
      if (out) writes(out, context);
      if (files[0]) writes(files[0], context);
      else if (!out) findings.unclear = true;
      return;
    }
    case 'plutil':
      judgePlutil(args, context);
      return;
    case 'plistbuddy': {
      const commands = args.filter((_, at) => /^-c$/.test(shellValue(args[at - 1] ?? '', reading)));
      const file = positional(args, new Set(['-c']), reading).pop();
      if (!file) return;
      if (commands.some((word) => !/^\s*Print\b/.test(shellValue(word, reading)) || word.includes('$'))) writes(file, context);
      return;
    }
    case 'defaults':
      judgeDefaults(args, context);
      return;
    case 'find':
      judgeFind(args, context);
      return;
    case 'git':
      judgeGit(args, context);
      return;
    default:
      for (const file of inPlaceEditTargets(stage.program, args, reading)) writes(file, context);
  }
}

/** The path of the item an earlier PowerShell stage pipes on, as a word; `$_` (unknown) when it is not a plain `Get-Item` / `Get-ChildItem`. */
function pipedItem(stage: Stage, context: LineContext): string {
  if (context.reading !== 'powershell') return '$_';
  const ps = powerShellArgs(stage.words.slice(1));
  const path = powerShellPath(ps);
  if (!path) return '$_';
  if (/^(?:get-item|gi|get-itemproperty|gp)$/.test(stage.program)) return path;
  if (/^(?:get-childitem|gci|ls|dir)$/.test(stage.program)) return joinWord(path, '$_');
  return '$_';
}

/** A PowerShell method call that may change something: `$k.SetValue(…)`, `[IO.File]::Delete(…)`. Reading methods (`Get…`, `To…`, string methods) are left alone. */
function callsMethod(text: string): boolean {
  const unquoted = text.replace(/'[^']*'|"(?:[^"`]|`.)*"/g, '""');
  for (const match of unquoted.matchAll(/(?:\.|::)([A-Za-z_]\w*)\s*\(/g)) {
    if (!/^(?:Get|Read|To|Is|Has|Contains|StartsWith|EndsWith|Equals|CompareTo|Combine|Join|Split|Replace|Trim|Substring|IndexOf|LastIndexOf|PadLeft|PadRight|Format|Parse|TryParse|Where|ForEach|Normalize)/i.test(match[1])) {
      return true;
    }
  }
  return false;
}

/** The name a copied source keeps in its destination folder; `null` when the text does not give it (contents, a pattern, a variable). */
function baseName(word: string, context: LineContext): string | null {
  const text = shellValue(withoutNested(word, context.reading, COMPUTED), context.reading);
  const value = context.reading === 'posix' ? text : text.replace(/\\/g, '/');
  if (/\/\.?$/.test(value) && value !== '/') return null;
  const name = value.split('/').pop() ?? '';
  if (!name || name === '.' || name === '..' || /[*?[]/.test(name) || name.includes(COMPUTED) || /\$[\w{]|%\w+%/.test(name) || word.includes(FILLED_IN)) return null;
  return name;
}

/** `folder` with `name` appended, as a word (single-quoted when it has no quote). */
function joinWord(folder: string, name: string): string {
  return `${folder.replace(/[\\/]+(["']?)$/, '$1')}/${name.includes("'") ? name : `'${name}'`}`;
}

function parentWord(word: string): string {
  const index = Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\'));
  return index > 0 ? word.slice(0, index) : '.';
}

/** GNU `cp` / `mv` / `ln` / `install` name the destination folder with `-t <dir>`; for `rsync`, `-t` keeps times. */
const TARGET_DIRECTORY_PROGRAMS = new Set(['cp', 'mv', 'ln', 'install']);
const COPY_VALUED: Record<string, string[]> = {
  cp: ['-S', '--suffix'],
  mv: ['-S', '--suffix'],
  ln: ['-S', '--suffix'],
  install: ['-m', '-o', '-g', '-S', '-B', '--mode', '--owner', '--group', '--suffix'],
  rsync: ['-e', '--exclude', '--include', '-f', '--filter', '--rsync-path', '-B', '--backup-dir', '--suffix', '--log-file',
    '--exclude-from', '--include-from', '--files-from', '-T', '--temp-dir', '--partial-dir', '--compare-dest', '--link-dest', '--copy-dest'],
  scp: ['-i', '-P', '-o', '-F', '-c', '-l', '-S', '-J'],
  ditto: ['--arch', '--bom'],
};

/**
 * `cp`, `mv`, `install`, `ln`, `rsync`, `scp`, `ditto`: the destination and
 * each source's name inside it; contents copied in (`rsync src/`, `ditto`) as
 * names not given; `mv` out of an autostart place takes the entry away; `ln`
 * makes a second name for its source.
 */
function judgeUnixCopy(stage: Stage, context: LineContext): void {
  const { reading } = context;
  const args = stage.words.slice(1);
  const vals = args.map((word) => shellValue(word, reading));
  const targetDirectory = TARGET_DIRECTORY_PROGRAMS.has(stage.program);
  let destination: string | undefined;
  if (targetDirectory) {
    destination = optionValue(args, /^(?:-[a-zA-Z]*t|--target-directory)$/, reading);
    const glued = vals.find((value) => /^-t[^-\s]/.test(value));
    if (destination === undefined && glued) destination = glued.slice(2);
  }
  const valued = new Set([...(COPY_VALUED[stage.program] ?? []), ...(targetDirectory ? ['-t', '--target-directory'] : [])]);
  const plain = positional(args, valued, reading);
  let sources = plain;
  if (destination === undefined) {
    if (plain.length >= 2) {
      destination = plain[plain.length - 1];
      sources = plain.slice(0, -1);
    } else if (stage.program === 'ln' && plain.length === 1) {
      destination = '.';
    }
  }
  const remote = (word: string) => /^(?:[^/\\\s]{2,}:|rsync:\/\/)/.test(shellValue(word, reading));
  if (stage.program === 'ln') for (const source of sources) links(source, context);
  if (destination === undefined) return;
  if ((stage.program === 'rsync' || stage.program === 'scp') && remote(destination)) {
    // A copy to this machine over ssh lands in its home folder (a relative path starts there).
    const local = /^(?:[^@\s]+@)?(?:localhost|127\.0\.0\.1|\[::1\]|::1):(.*)$/i.exec(shellValue(destination, reading));
    if (!local) return;
    destination = `'${/^[/~]/.test(local[1]) ? local[1] : `~/${local[1]}`}'`.replace(/^'~/, "~'");
  }
  writes(destination, context, sources);
  for (const source of sources) {
    const name = stage.program === 'ditto' ? null : baseName(source, context);
    if (name === null) writesInto(destination, context);
    else writes(joinWord(destination, name), context, [source]);
  }
  if (stage.program === 'mv') for (const source of sources) removes(source, context);
}

/** `reg add|copy|restore|load|import|delete|export|save`. */
function judgeReg(vals: string[], args: string[], context: LineContext): void {
  const verb = (vals[1] ?? '').toLowerCase();
  const rest = args.slice(1);
  const plain = positional(rest.filter((_, index) => !/^\/v$/i.test(shellValue(rest[index - 1] ?? '', 'cmd'))), new Set(), 'cmd');
  const nameAt = rest.findIndex((word) => /^\/v$/i.test(shellValue(word, 'cmd')));
  const valueName = nameAt >= 0 ? rest[nameAt + 1] : rest.some((word) => /^\/ve$/i.test(shellValue(word, 'cmd'))) ? "''" : undefined;
  if (verb === 'add' || verb === 'restore' || verb === 'load') {
    if (plain[0]) writesKey(plain[0], context, verb === 'add' ? valueName : undefined);
  } else if (verb === 'copy') {
    if (plain[1]) writesKey(plain[1], context);
  } else if (verb === 'import') {
    // The keys are in the file.
    context.findings.unclear = true;
  } else if (verb === 'delete') {
    if (plain[0]) removesKey(plain[0], context, valueName);
  } else if (verb === 'export' || verb === 'save') {
    if (plain[1]) writes(plain[1], context);
  }
}

/** `tar`: an archive it creates is a file it writes; what it extracts lands in `-C <dir>` or the working folder under names not given. */
function judgeTar(args: string[], context: LineContext): void {
  const { reading } = context;
  const vals = args.map((word) => shellValue(word, reading));
  const first = vals[0] ?? '';
  const bundle = first && !first.startsWith('-') ? first : '';
  const flags = [bundle, ...vals.filter((value) => /^-[a-zA-Z]+$/.test(value))].join('');
  const extracts = /x/.test(flags) || vals.includes('--extract') || vals.includes('--get');
  const creates = /[cru]/.test(flags) || vals.some((value) => /^--(?:create|append|update)$/.test(value));
  let archive = optionValue(args, /^(?:-f|--file)$/, reading);
  if (archive === undefined) {
    const withF = vals.findIndex((value, index) => (index === 0 ? /f/.test(value) && !value.startsWith('--') : /^-[a-zA-Z]*f$/.test(value)));
    if (withF >= 0) archive = args[withF + 1];
  }
  if (creates && archive !== undefined && shellValue(archive, reading) !== '-') writes(archive, context);
  if (extracts) writesInto(optionValue(args, /^(?:-C|--directory)$/, reading) ?? '.', context);
}

/**
 * `plutil`: `-p` and `-lint` print or check. The editing verbs (`-convert`,
 * `-insert`, `-replace`, `-remove`, `-create`) write `-o <file>` when given,
 * and otherwise each input file in place. `-extract <keypath> raw` prints the
 * value (plutil(1): "The result will be output to stdout unless -o is
 * specified"); `-extract` to another format writes like an editing verb.
 */
function judgePlutil(args: string[], context: LineContext): void {
  const { reading } = context;
  const vals = args.map((word) => shellValue(word, reading));
  const consumed: Record<string, number> = { '-convert': 1, '-remove': 1, '-create': 1, '-extract': 2, '-o': 1, '-e': 1, '-insert': 3, '-replace': 3 };
  let edits = false;
  let output: string | undefined;
  const files: string[] = [];
  for (let index = 0; index < vals.length; index++) {
    const value = vals[index];
    const count = consumed[value];
    if (count === undefined) {
      if (!value.startsWith('-') || value === '-') files.push(args[index]);
      continue;
    }
    if (value === '-o') output = args[index + 1];
    else if (value === '-extract') edits ||= (vals[index + 2] ?? '').toLowerCase() !== 'raw';
    else if (value !== '-e') edits = true;
    // `-insert` / `-replace` take a key path, a type and a value; `-json`, `-xml` and the other types are the type word.
    index += value === '-insert' || value === '-replace' ? (/^-(?:bool|integer|float|string|date|data|xml|json|dictionary|array)$/.test(vals[index + 2] ?? '') ? 2 : 1) + (vals[index + 2] === '-dictionary' || vals[index + 2] === '-array' ? -1 : 0) : count;
  }
  if (output !== undefined && shellValue(output, reading) !== '-') writes(output, context);
  else if (edits && output === undefined) for (const file of files) writes(file, context);
}

/**
 * `defaults write|import|rename|delete <domain>`: a domain given as a path is
 * a property list file (`<path>.plist`); the login hooks and the login items of
 * `loginwindow` start programs at sign-in.
 */
function judgeDefaults(args: string[], context: LineContext): void {
  const { reading } = context;
  const vals = args.map((word) => shellValue(word, reading));
  let index = 0;
  while (index < vals.length && /^-(?:currentHost|host)$/.test(vals[index])) index += vals[index] === '-host' ? 2 : 1;
  const verb = vals[index];
  const domainWord = args[index + 1];
  if (!verb || !domainWord) return;
  if (/^write$/.test(verb) && vals.slice(index + 2).some((value) => /^(?:LoginHook|LogoutHook|AutoLaunchedApplicationDictionary)$/.test(value))) {
    context.findings.block = true;
    return;
  }
  const domain = shellValue(domainWord, reading);
  if (!domain.includes('/')) return;
  const file = /\.plist$/i.test(domain) ? domainWord : `${domainWord}.plist`;
  if (/^(?:write|import|rename)$/.test(verb)) writes(file, context);
  else if (verb === 'delete') removes(file, context);
}

/** `find <roots> … -exec|-execdir|-ok <command> {} ;` and `-delete`: `{}` is a path found under each root. */
function judgeFind(args: string[], context: LineContext): void {
  const { reading } = context;
  const vals = args.map((word) => shellValue(word, reading));
  const firstTest = vals.findIndex((value) => /^[-(!]/.test(value));
  const roots = (firstTest < 0 ? args : args.slice(0, firstTest));
  const under = (roots.length > 0 ? roots : ['.']).map((root) => `${root.replace(/[\\/]+$/, '')}/${FILLED_IN}`);
  if (vals.includes('-delete')) for (const path of under) removes(path, context);
  for (let index = 0; index < vals.length; index++) {
    if (!/^-(?:exec|execdir|ok|okdir)$/.test(vals[index])) continue;
    let end = index + 1;
    while (end < vals.length && vals[end] !== ';' && vals[end] !== '+') end++;
    const command = args.slice(index + 1, end);
    for (const path of under) {
      const text = command.map((word) => (shellValue(word, reading).includes('{}') ? word.split('{}').join(path) : word)).join(' ');
      const stage = parseStage(text, context);
      judgeStage(stage, 0, [stage], context);
    }
    index = end;
  }
}

/**
 * `git` commands that write files of a work tree (`checkout`, `restore`,
 * `reset --hard`, `pull`, `clone`, …): into `-C <dir>` (or the working folder)
 * under names from the repository, and the paths after `--` there.
 */
function judgeGit(args: string[], context: LineContext): void {
  const { reading } = context;
  const vals = args.map((word) => shellValue(word, reading));
  let index = 0;
  let folder = '.';
  while (index < vals.length && vals[index].startsWith('-')) {
    if (vals[index] === '-C') folder = args[index + 1] ?? folder;
    index += /^(?:-C|-c|--git-dir|--work-tree|--namespace)$/.test(vals[index]) ? 2 : 1;
  }
  const command = vals[index] ?? '';
  if (command === 'clone') {
    const plain = positional(args.slice(index + 1), new Set(['-b', '--branch', '-o', '--origin', '--depth', '-c', '--config', '--reference', '--separate-git-dir', '-u', '--upload-pack', '--template', '-j', '--jobs']), reading);
    writesInto(plain[1] ?? '.', context);
    return;
  }
  if (!/^(?:checkout|restore|reset|pull|merge|rebase|stash|apply|am|switch|cherry-pick|revert|worktree|mv|rm)$/.test(command)) return;
  if (command === 'reset' && !vals.includes('--hard') && !vals.includes('--merge') && !vals.includes('--keep')) return;
  if (command === 'stash' && !/^(?:pop|apply)$/.test(vals[index + 1] ?? '')) return;
  const dashes = vals.indexOf('--', index);
  if (dashes >= 0) {
    for (const path of args.slice(dashes + 1)) {
      if (command === 'rm') removes(folder === '.' ? path : joinWord(folder, shellValue(path, reading)), context);
      else writes(folder === '.' ? path : joinWord(folder, shellValue(path, reading)), context);
    }
  } else if (command !== 'rm' && command !== 'mv') {
    writesInto(folder, context);
  }
}

/** The files an in-place editor rewrites: `sed -i`, `perl -i`, `ruby -i`, `awk -i inplace`, `ed`, `ex`, `vim`, `emacs`. */
function inPlaceEditTargets(program: string, words: string[], reading: ShellReading): string[] {
  const args = words.map((word) => shellValue(word, reading));
  const flags = args.filter((arg) => arg.startsWith('-'));
  // BSD `sed -i ''` passes an empty backup suffix: not a file.
  const filesWith = (valued: string[]) => positional(words, new Set(valued), reading).filter((word) => shellValue(word, reading) !== '');
  if (program === 'sed' || program === 'gsed') {
    if (!flags.some((flag) => /^-[a-zA-Z]*i|^--in-place/.test(flag))) return [];
    // The first word is the script unless `-e` / `-f` gave it.
    const scriptGiven = flags.some((flag) => /^-[a-zA-Z]*[ef]$|^--(?:expression|file)/.test(flag));
    const sedFiles = positional(words, new Set(['-e', '-f', '--expression', '--file']), reading).filter((word) => shellValue(word, reading) !== '');
    return scriptGiven ? sedFiles : sedFiles.slice(1);
  }
  if (program === 'perl' || program === 'ruby') {
    return flags.some((flag) => /^-[a-zA-Z0-9]*i/.test(flag)) ? positional(words, new Set(['-e', '-E', '-I', '-M', '-m']), reading) : [];
  }
  if (program === 'awk' || program === 'gawk') {
    return args.some((arg, index) => arg === 'inplace' && /^(?:-i|--include)$/.test(args[index - 1] ?? ''))
      || args.includes('--include=inplace') ? filesWith(['-f', '-v', '-i']).slice(1) : [];
  }
  if (program === 'ed') return filesWith(['-p']);
  if (/^(?:ex|vim|vi|nvim)$/.test(program)) {
    return filesWith(['-c', '-S', '-s', '-u', '-i', '-T', '-w', '-W', '--cmd']).filter((word) => !shellValue(word, reading).startsWith('+'));
  }
  if (program === 'emacs') return filesWith(['-l', '-f', '--eval', '--load', '--funcall']).filter((word) => !shellValue(word, reading).startsWith('+'));
  return [];
}

/**
 * Programs that start something at sign-in whatever their target, and the
 * commands that take such a registration away. Returns true when it decided.
 */
function judgeSignInProgram(stage: Stage, context: LineContext): boolean {
  const { reading, findings } = context;
  const vals = values(stage, reading);
  const verb = (vals[1] ?? '').toLowerCase();
  switch (stage.program) {
    case 'launchctl':
      if (/^(?:load|bootstrap|enable|submit)$/.test(verb)) findings.block = true;
      if (/^(?:unload|bootout|remove|disable)$/.test(verb)) findings.removes = true;
      return true;
    case 'crontab': {
      // `-u <user>` names whose table it is.
      const own = vals.slice(1).filter((arg, index, all) => arg !== '-u' && all[index - 1] !== '-u');
      if (own.length === 1 && own[0] === '-l') return true;
      if (own.length >= 1 && own.every((arg) => /^-[ir]+$/.test(arg)) && own.some((arg) => arg.includes('r'))) {
        findings.removes = true;
        return true;
      }
      // A file, `-` (the input), `-e`, or nothing (the input too) installs a table.
      findings.block = true;
      return true;
    }
    case 'schtasks':
      if (vals.some((value) => /^\/(?:create|change)$/i.test(value))) findings.block = true;
      if (vals.some((value) => /^\/delete$/i.test(value))) findings.removes = true;
      return true;
    case 'register-scheduledtask': case 'set-scheduledtask': case 'register-scheduledjob':
      findings.block = true;
      return true;
    case 'unregister-scheduledtask': case 'unregister-scheduledjob':
      findings.removes = true;
      return true;
    default:
      return false;
  }
}

/**
 * A script handed to a shell or an interpreter. Shell code the text gives is
 * judged as a line of that shell; shell code built at run time, and code in
 * another language, cannot be read: they are unclear when they name an
 * autostart place (another language) or always (built at run time). Returns
 * true when the stage is such a hand-over.
 */
function judgeHandedScript(stage: Stage, index: number, stages: Stage[], context: LineContext): boolean {
  const { reading, findings } = context;
  const rest = stage.words.slice(1);
  const vals = rest.map((word) => shellValue(word, reading));
  /** What a native program receives from these words: their values, one that holds a blank quoted again. */
  const passed = (words: string[]) => words.map((word) => {
    const value = shellValue(word, reading);
    return reading === 'powershell' && /\s/.test(value) && !value.includes('"') ? `"${value}"` : value;
  }).join(' ');
  const script = (text: string, word: string | undefined, as: ShellReading) => {
    if (word !== undefined && builtAtRunTime(word, reading)) findings.unclear = true;
    judgeLine(text, nested(context, as));
  };
  const fromInput = (as: ShellReading) => {
    if (stage.inputs.length > 0) {
      for (const input of stage.inputs) judgeLine(input, nested(context, as));
      return;
    }
    // Code read from the pipe: readable when an earlier stage prints a heredoc or literal text.
    const before = stages[index - 1];
    if (!before) return;
    if (before.inputs.length > 0 && /^(?:cat|tee)$/.test(before.program)) {
      for (const input of before.inputs) judgeLine(input, nested(context, as));
    } else if (/^(?:echo|printf|write-output)$/.test(before.program) && !before.words.slice(1).some((word) => builtAtRunTime(word, reading))) {
      judgeLine(before.words.slice(1).map((word) => shellValue(word, reading)).join(' '), nested(context, as));
    } else {
      findings.unclear = true;
    }
  };

  if (SHELLS.test(stage.program)) {
    const flag = rest.findIndex((word) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(shellValue(word, reading)));
    if (flag >= 0) {
      if (rest[flag + 1] !== undefined) script(shellValue(rest[flag + 1], reading), rest[flag + 1], 'posix');
      return true;
    }
    if (positional(rest, new Set(['-o', '-O']), reading).length === 0) {
      fromInput('posix');
      return true;
    }
    return false;
  }
  if (stage.program === 'wsl') {
    const flag = rest.findIndex((word) => /^(?:-e|--exec|--)$/.test(shellValue(word, reading)));
    if (flag >= 0) script(rest.slice(flag + 1).map((word) => shellValue(word, reading)).join(' '), rest[flag + 1], 'posix');
    return flag >= 0;
  }
  if (stage.program === 'eval') {
    script(vals.join(' '), rest.find((word) => builtAtRunTime(word, reading)), 'posix');
    return true;
  }
  if (stage.program === 'cmd') {
    const flag = rest.findIndex((word) => /^\/[ck]$/i.test(shellValue(word, reading)));
    if (flag < 0) return false;
    const words = rest.slice(flag + 1);
    // cmd takes the quotes off a command line that `/c` gets whole in quotes.
    script(unquoteWhole(reading === 'cmd' ? words.join(' ') : passed(words)), words.find((word) => builtAtRunTime(word, reading)), 'cmd');
    return true;
  }
  if (stage.program === 'powershell' || stage.program === 'pwsh') {
    const encoded = rest.findIndex((word) => /^-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc\w*)$/i.test(shellValue(word, reading)));
    if (encoded >= 0) {
      const decoded = decodeEncodedCommand(shellValue(rest[encoded + 1] ?? '', reading));
      if (decoded === null) findings.unclear = true;
      else judgeLine(decoded, nested(context, 'powershell'));
      return true;
    }
    const flag = rest.findIndex((word) => /^-c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/i.test(shellValue(word, reading)));
    if (flag < 0) return false;
    const text = rest.slice(flag + 1);
    if (text.length === 1 && shellValue(text[0], reading) === '-') fromInput('powershell');
    else script(text.length === 1 ? shellValue(text[0], reading) : passed(text), text.find((word) => builtAtRunTime(word, reading)), 'powershell');
    return true;
  }
  if (stage.program === 'start-process') {
    // `Start-Process <file> [-ArgumentList] <args>`: judged as `<file> <args>`.
    let file: string | undefined;
    const argumentList: string[] = [];
    for (let at = 0; at < rest.length; at++) {
      const word = rest[at];
      if (/^-FilePath$/i.test(word)) file = rest[++at];
      else if (/^-(?:WindowStyle|Verb|WorkingDirectory|RedirectStandard\w+|Credential)$/i.test(word)) at++;
      else if (/^-(?:ArgumentList|Wait|NoNewWindow|PassThru|UseNewEnvironment|LoadUserProfile)$/i.test(word)) continue;
      else if (file === undefined) file = word;
      else argumentList.push(word.replace(/,$/, ''));
    }
    if (file === undefined) return false;
    const inner = parseStage([file, ...argumentList].join(' '), context);
    judgeStage(inner, 0, [inner], context);
    return true;
  }
  if (stage.program === 'invoke-expression') {
    if (rest.length === 0) fromInput('powershell');
    else script(vals.join(' '), rest.find((word) => builtAtRunTime(word, reading)), 'powershell');
    return true;
  }
  const codeFlag = INTERPRETERS.get(stage.program);
  if (codeFlag) {
    const flag = vals.findIndex((value) => codeFlag.test(value));
    const code = flag >= 0 ? [rest[flag + 1] ?? ''] : vals.includes('-') || positional(rest, new Set(), reading).length === 0 ? stage.inputs : [];
    for (const [at, text] of code.entries()) {
      if (flag >= 0 && builtAtRunTime(rest[flag + 1] ?? '', reading)) findings.unclear = true;
      const value = flag >= 0 && at === 0 ? shellValue(text, reading) : text;
      if (stage.program === 'osascript' && /\blogin item\b/i.test(value) && /\b(?:make|add)\b/i.test(value)) findings.block = true;
      if (textNamesAutostart(value)) {
        findings.unclear = true;
        findings.mentions = true;
      }
    }
    // The stage is still judged for what it writes (`perl -pi -e … file`).
    return false;
  }
  return false;
}

/** Whether a word holds something only the shell knows: a variable, a substitution. */
function builtAtRunTime(word: string, reading: ShellReading): boolean {
  if (nestedSpans(word, reading).length > 0) return true;
  if (reading === 'posix') {
    // Single-quoted text is taken as written.
    return /\$[\w{@*#?$!]/.test(word.replace(/'[^']*'/g, ''));
  }
  if (reading === 'powershell') return /\$[\w{:]/.test(word.replace(/'[^']*'/g, ''));
  return /%\w+%|![\w]+!/.test(word);
}

/** `-EncodedCommand` takes Base64 of UTF-16LE text. */
function decodeEncodedCommand(text: string): string | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length % 4 !== 0) return null;
  // The test above leaves `atob` nothing to reject.
  const binary = atob(text);
  if (binary.length % 2 !== 0) return null;
  let decoded = '';
  for (let index = 0; index < binary.length; index += 2) {
    decoded += String.fromCharCode(binary.charCodeAt(index) | (binary.charCodeAt(index + 1) << 8));
  }
  return decoded;
}

function unquoteWhole(text: string): string {
  const match = /^(["'])([\s\S]*)\1$/.exec(text.trim());
  return match && !match[2].includes(match[1]) ? match[2] : text;
}

// ─── Reading the text ───────────────────────────────────────────────────────

const ESCAPE_CHARACTER: Record<ShellReading, string> = { posix: '\\', powershell: '`', cmd: '^' };

/**
 * Takes POSIX heredoc bodies out of a line: each `<<WORD` / `<<-WORD` becomes
 * `<<__ABU_HEREDOC_<n>__` and its body (the lines after the command line, up
 * to `WORD`) goes into `bodies`. A body is the input of its stage, not
 * commands of the line.
 */
function takeHeredocs(text: string, bodies: string[]): string {
  let out = '';
  let quote: string | null = null;
  const pending: Array<{ id: number; delimiter: string; stripTabs: boolean }> = [];
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    if (quote === "'") {
      if (ch === "'") quote = null;
      out += ch;
      index++;
      continue;
    }
    if (ch === '\\' && index + 1 < text.length) {
      out += ch + text[index + 1];
      index += 2;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      out += ch;
      index++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      index++;
      continue;
    }
    if (ch === '<' && text[index + 1] === '<' && text[index + 2] !== '<' && text[index - 1] !== '<') {
      let at = index + 2;
      const stripTabs = text[at] === '-';
      if (stripTabs) at++;
      while (text[at] === ' ' || text[at] === '\t') at++;
      let end = at;
      let wordQuote: string | null = null;
      while (end < text.length) {
        const c = text[end];
        if (wordQuote) {
          if (c === wordQuote) wordQuote = null;
        } else if (c === '"' || c === "'") {
          wordQuote = c;
        } else if (/[\s;&|<>()]/.test(c)) {
          break;
        }
        end++;
      }
      const word = text.slice(at, end);
      if (word) {
        const id = bodies.length;
        bodies.push('');
        pending.push({ id, delimiter: shellValue(word, 'posix'), stripTabs });
        out += `<<__ABU_HEREDOC_${id}__`;
        index = end;
        continue;
      }
    }
    if (ch === '\n' && pending.length > 0) {
      out += '\n';
      let position = index + 1;
      for (const doc of pending) {
        const lines: string[] = [];
        while (position < text.length) {
          const newline = text.indexOf('\n', position);
          const lineEnd = newline < 0 ? text.length : newline;
          const raw = text.slice(position, lineEnd);
          position = lineEnd + 1;
          const lineText = doc.stripTabs ? raw.replace(/^\t+/, '') : raw;
          if (lineText.replace(/\r$/, '') === doc.delimiter) break;
          lines.push(lineText);
        }
        bodies[doc.id] = lines.join('\n');
      }
      pending.length = 0;
      index = position;
      continue;
    }
    out += ch;
    index++;
  }
  return out;
}

/** PowerShell here-strings (`@'…'@`, `@"…"@`) become `'__ABU_HERESTRING_<n>__'`; their text goes into `bodies`. */
function takeHereStrings(text: string, bodies: string[]): string {
  return text.replace(/@(["'])[ \t]*\r?\n([\s\S]*?)\r?\n\1@/g, (_whole, _quote: string, body: string) => {
    bodies.push(body);
    return `'__ABU_HERESTRING_${bodies.length - 1}__'`;
  });
}

/**
 * For each character of `text`, whether the shell takes it as an operator:
 * outside quotes, not escaped, and not inside a nested command (`$(…)`, a
 * subshell or group, a script block, a backtick substitution). Separators,
 * pipes and redirections only count there.
 */
function bareCharacters(text: string, reading: ShellReading): boolean[] {
  const bare = new Array<boolean>(text.length).fill(false);
  const nestedRanges = nestedSpans(text, reading);
  const escape = ESCAPE_CHARACTER[reading];
  let quote: string | null = null;
  let range = 0;
  for (let index = 0; index < text.length; index++) {
    while (range < nestedRanges.length && nestedRanges[range].end <= index) range++;
    if (range < nestedRanges.length && nestedRanges[range].start <= index) continue;
    const ch = text[index];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === escape && (quote === null || reading !== 'cmd')) {
      index++; // the next character is taken as written
    } else if (quote === '"') {
      if (ch === '"') quote = null;
    } else if (ch === '"' || (ch === "'" && reading !== 'cmd')) {
      quote = ch;
    } else {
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
      // PowerShell's `&` at the start of a statement calls a command (`& 'C:\\x.exe'`);
      // after a command it runs that command in the background and ends it (PowerShell 7).
      if (reading === 'powershell') return /(?:^|[;|\n{(])\s*$/.test(text.slice(0, index)) ? 0 : 1;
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

/** The bodies of the outermost nested commands: `$(…)`, `(…)`, `{ …; }`, script blocks, and POSIX backticks. */
function nestedCommands(text: string, reading: ShellReading): string[] {
  return nestedSpans(text, reading).map(({ start, end }) => {
    const body = text.slice(start, end);
    return body.replace(/^[$@<>]?[({`]/, '').replace(/[)}`]$/, '');
  });
}

/** `text` with each outermost nested command replaced by `marker`. */
function withoutNested(text: string, reading: ShellReading, marker: string): string {
  let result = '';
  let last = 0;
  for (const { start, end } of nestedSpans(text, reading)) {
    result += `${text.slice(last, start)}${marker}`;
    last = end;
  }
  return result + text.slice(last);
}

/**
 * Where the outermost nested commands start (their `$`, `@`, `<`, `>` included)
 * and end. POSIX: `(…)`, `$(…)`, `<(…)`, backticks, and a `{` group only when
 * a blank follows it (`{a,b}` and `{}` are words); `${…}` is a variable in both
 * shells. PowerShell: `(…)`, `$(…)`, `@(…)` and every `{…}` script block.
 */
function nestedSpans(text: string, reading: ShellReading): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  const escape = ESCAPE_CHARACTER[reading];
  let quote: string | null = null;
  /** What each open nesting level closes with. */
  const stack: string[] = [];
  let start = -1;
  let backtickStart = -1;
  const open = (index: number, closer: string, from: number) => {
    if (stack.length === 0) start = from;
    stack.push(closer);
    return index;
  };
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
    if (reading === 'posix' && ch === '`' && stack.length === 0) {
      if (backtickStart < 0) {
        backtickStart = index;
      } else {
        spans.push({ start: backtickStart, end: index + 1 });
        backtickStart = -1;
      }
      continue;
    }
    if (backtickStart >= 0) continue;
    if (ch === '$' && text[index + 1] === '{' && reading !== 'cmd') {
      // `${name}` / `${env:APPDATA}`: a variable, read as a word.
      const close = text.indexOf('}', index + 2);
      if (close > 0) {
        index = close;
        continue;
      }
    }
    if (quote === '"') {
      // `"$(…)"` runs a command in both shells.
      if (ch === '"' && stack.length === 0) quote = null;
      else if (ch === '$' && text[index + 1] === '(' && stack.length === 0) index = open(index + 1, ')', index);
      else if (stack.length > 0 && ch === '(') stack.push(')');
      else if (stack.length > 0 && ch === ')' && stack[stack.length - 1] === ')') {
        stack.pop();
        if (stack.length === 0) spans.push({ start, end: index + 1 });
      }
      continue;
    }
    if (ch === '"' || (ch === "'" && reading !== 'cmd')) {
      if (stack.length === 0) quote = ch;
      continue;
    }
    const prefix = index > 0 && /[$@<>]/.test(text[index - 1]) && !(reading === 'posix' && text[index - 1] === '>' && text[index - 2] === '>') ? index - 1 : index;
    if (ch === '(') {
      open(index, ')', prefix);
    } else if (ch === '{' && reading !== 'cmd' && (reading === 'powershell' || /\s/.test(text[index + 1] ?? ''))) {
      open(index, '}', prefix);
    } else if (stack.length > 0 && ch === stack[stack.length - 1]
      && (ch === ')' || reading === 'powershell' || /[\s;&]/.test(text[index - 1] ?? ''))) {
      stack.pop();
      if (stack.length === 0) spans.push({ start, end: index + 1 });
    }
  }
  return spans;
}

/**
 * Takes the redirections out of a stage: the files they write as written
 * (null devices left out), the heredoc and here-string bodies it reads, and
 * the rest.
 */
function takeRedirections(stage: string, reading: ShellReading, bodies: string[]): { command: string; redirected: string[]; inputs: string[] } {
  const bare = bareCharacters(stage, reading);
  const redirected: string[] = [];
  const inputs: string[] = [];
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
    let hereString = false;
    if (ch === '<') {
      while (stage[next] === '<') next++;
      hereString = next - index === 3;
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
    const target = stage.slice(next, end);
    const value = shellValue(target, reading);
    const heredoc = /^__ABU_HEREDOC_(\d+)__$/.exec(value);
    if (ch === '<' && heredoc) inputs.push(bodies[Number(heredoc[1])] ?? '');
    else if (ch === '<' && hereString) inputs.push(value);
    else if (ch === '>' && value && !/^(?:\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)|nul:?|\$null)$/i.test(value)) redirected.push(target);
    command += ' ';
    index = end - 1;
  }
  return { command: command.trim(), redirected, inputs };
}

/** A word or text as the shell passes it on: quotes taken away, escapes applied, nothing expanded. */
function shellValue(text: string, reading: ShellReading): string {
  const escape = ESCAPE_CHARACTER[reading];
  let value = '';
  let quote: string | null = null;
  for (let index = 0; index < text.length; index++) {
    const ch = text[index];
    if (quote === "'") {
      if (ch === "'" && reading === 'powershell' && text[index + 1] === "'") value += text[++index];
      else if (ch === "'") quote = null;
      else value += ch;
    } else if (ch === escape && (quote === null || reading === 'powershell' || (reading === 'posix' && /[$`"\\\n]/.test(text[index + 1] ?? ''))) && index + 1 < text.length) {
      value += text[++index];
    } else if (quote === '"') {
      if (ch === '"' && reading === 'powershell' && text[index + 1] === '"') value += text[++index];
      else if (ch === '"') quote = null;
      else value += ch;
    } else if (ch === '"' || (ch === "'" && reading !== 'cmd')) {
      quote = ch;
    } else {
      value += ch;
    }
  }
  return value;
}
