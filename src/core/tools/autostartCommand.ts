/**
 * Commands that make a program start when the user signs in.
 *
 * One rule in three tiers, judged over a whole command line:
 *
 * 1. Refused in every mode (`block`) when a statement, as parsed, writes into
 *    an autostart place or registers a start at sign-in: the target of a
 *    redirection (zsh's `>!` / `>>!` / `>>|` included), of a copy, move,
 *    link, `install`, `tee`, `dd of=`, `touch`, an archive, a download
 *    (`curl -fsSLo`, `wget -qO`, `-P`, `curl -O` / `wget` under the name in
 *    its address), a clone (into the folder named after the repository), a
 *    file an in-place editor rewrites (`sed -i`, sed's `w`, `perl -i`, `ed`,
 *    `vim` and `ex` not opened read-only and the files vim's `-W`, `-w`, `-i`,
 *    `-V<N>`, `--log` and `--startuptime` name, `yq -i`, `codesign -s`, `patch`,
 *    `plutil` with an editing verb, `PlistBuddy` with a command other than
 *    `Print`, `defaults write` on a file), the file of `sort -o`, `sdiff -o`,
 *    `uniq in out`, `find -fprint`, awk's `print > "file"`, what `git` writes
 *    into its work tree (`-C`, `--work-tree`, `GIT_WORK_TREE`); the path of
 *    the PowerShell writers (`Set-Content`, `Add-Content`, `Out-File`,
 *    `Copy-Item`, `New-Item`, `Expand-Archive`, `Start-BitsTransfer`, …),
 *    also piped from `Get-Item` / `Get-ChildItem`, and of the .NET file calls
 *    (`[IO.File]::WriteAllText|Copy|Move|Replace|…`, `FileInfo.Replace|CopyTo|
 *    MoveTo` on an item the text names, a `WScript.Shell` shortcut saved);
 *    a registry value that starts a program (`reg add`, `Set-ItemProperty`,
 *    `New-ItemProperty`, also relative to a `Set-Location HKCU:\…`);
 *    `launchctl load|bootstrap|enable|submit`, a login hook or login item, and
 *    a scheduled task or crontab whose text shows a sign-in or boot trigger
 *    (`/sc onlogon|onstart`, `-sc onlogon`, `-AtLogOn`, `-AtStartup`,
 *    `@reboot`). Run prefixes are unwrapped by base name (`/usr/bin/env`,
 *    `timeout 5`, `caffeinate`, `arch`, `noglob`, `command -p`,
 *    `launchctl asuser <uid>`, …; `xargs -I` / `-J` put what they read where
 *    their token is), `script` and `su -c` hand their command on, and brace
 *    forms are expanded before arguments are counted, in the shell's word
 *    order (`cp ~/.zshrc{.new,}`, `cp {/tmp/a,~/Library/LaunchAgents/}`).
 * 2. Asked (`warn`) when the line takes an entry away: an autostart place or
 *    a path inside one (`rm`, `Remove-Item`, moving it out, `launchctl
 *    unload|bootout`, `crontab -r`, `reg delete`, `schtasks /delete`); when
 *    it installs or changes a scheduled task or a crontab whose trigger the
 *    text does not show to be a sign-in or a boot (a daily task, `/xml`,
 *    `-Trigger $t`, a crontab file); when it writes files of names the text
 *    does not give into a folder that holds a place (the home folder,
 *    `~/Library`, `~/.config`), given as a path or relative to a known working
 *    folder (`rsync -a dotfiles/ ~/`, `tar x -C ~`, `cd ~ && unzip x.zip`,
 *    a folder copied whole as `~/Library` (`cp -r src/Library ~`), `patch -d ~`,
 *    `git pull` or `echo x > "$f"` in the home folder), with a reason of its
 *    own, as the line need not name a place; when a stage that is not a read
 *    (a write, a link, a removal, a program it does not model) is given a path
 *    that may be a place, a name only the shell knows, or that `find` or
 *    `xargs` fill in, right under a folder that holds one in a path the text
 *    roots (`~/Library/$X`, `"$HOME/$rc"`, `…\Start Menu\Programs\$x`, `find ~
 *    -delete`), with a reason that says so; and when it names an autostart
 *    place and something on it may write there that the analysis cannot read:
 *    a program it does not model given the place or a value only the shell
 *    knows (`python3 x.py <place>`, `cpio`, `certutil`, a prefix it does not
 *    unwrap), a target held in a variable or a substitution, an argument that
 *    may become several words (`"$@"`, an array, `$=x`, an unquoted variable,
 *    which bash splits, a PowerShell splat `@p`), shell code built at run time
 *    or a script whose text is not given (`bash <(curl …)`, `osascript
 *    file.scpt`, what `at` and `batch` read), code in another language that
 *    names the place, vim or `ex` running commands or a script (`-c` in any
 *    form, `--cmd`, `+cmd`, `-S`, `-e`; `view +42` and `vim -Rn` are reads) or
 *    given a word that may turn into an option (`$o`, `$(…)`, a PowerShell
 *    splat), which the rule does not read for writes (the line names a place
 *    when a command's text does; the files it opens are checked as files it
 *    may write: a computed name or one in a folder that holds a place asks
 *    even when the line names no place), a PowerShell method that may write (a
 *    `.Replace(…)` on anything it cannot tell from a string), a link to the
 *    place, a line it does not read whole: brace forms that make more than
 *    `MAX_BRACE_WORDS` words or nest past `MAX_BRACE_DEPTH`, commands nested
 *    past `MAX_NESTING`, a shell it does not model (or one not read yet). A
 *    removal whose target only holds a place or only may lie in a folder that
 *    holds one (`rm -rf ~/Library`, `trash "$f"` or `find . -delete` in the
 *    home folder) takes no entry away by its text: it keeps dev's verdict
 *    unless the line names a place.
 * 3. Anything else gets no verdict here, and `analyzeCommand` rates the
 *    command exactly as it would without this rule: a line that names no
 *    autostart place, and one whose every program is read and writes nothing
 *    there: a program that writes no file (`cat`, `grep`, `ls`, `tac`,
 *    `shellcheck`, `otool`, `codesign -dv`, `vim -R`, `vim -M`, `view +42`,
 *    `qlmanage -p`, `Get-*`, `Select-Object`, …), a modeled one whose targets
 *    all lie elsewhere (`cp <place> /tmp/`, `| tee /tmp/x`, `tar czf out.tgz
 *    <place>`), or text that only mentions the place (heredoc and here-string
 *    bodies fed to a program that does not run them, `git` / `gh` message
 *    text, the text an AppleScript dialog shows, a search pattern).
 *
 * The autostart places are the real ones (`autostartPlaces.json`, shared with
 * the file tools and the macOS sandbox): `~/Library/LaunchAgents`,
 * `~/Library/LaunchDaemons`, the login items store, `/Library/LaunchAgents`,
 * `/Library/LaunchDaemons`, the Windows Startup folders, the shell login and
 * profile scripts in the home folder, a PowerShell profile, the `Run` /
 * `RunOnce` keys and the other registry values `namesRunKey` lists. A project
 * folder that mirrors them (`~/proj/pkg/Library/LaunchAgents`) is not one. A
 * literal path is read after `.` and `..` are taken back and other names of
 * the same folder are taken to one (`/System/Volumes/Data/…`,
 * `/Volumes/Macintosh HD/…`, `/private/var`, `C:\Documents and Settings`,
 * the profile's `Start Menu` / `Application Data` junctions, `\\?\C:\`).
 *
 * A line is read the way the shell that runs it reads it: zsh / bash on macOS
 * and Linux (`$SHELL -lc`, `electron/commandHost.cjs`), PowerShell on Windows
 * (`powershell -Command`), with each one's comments, quotes (`$'…'`
 * included), line continuations, arithmetic, `case` patterns and `[[ … ]]`
 * tests, so none of them hides the rest of the line. `sh -c`, `bash -s` and
 * a heredoc, `bash <(echo …)`, `source /dev/stdin`, `cmd /c`,
 * `powershell -Command` / `-EncodedCommand`, `iex`, `Start-Process` (the
 * elements of its `-ArgumentList` joined into the program's command line,
 * which the program splits as Windows programs do), osascript's `do shell
 * script` hand their script to the reading of that shell, and command
 * substitutions, subshells, groups and script blocks are judged as commands of
 * their own. When `$SHELL` is another shell (fish, `pwsh`,
 * `getCommandShell()`), or is not read yet or could not be read, the line is
 * not read as that shell reads it: it asks whenever it names a place.
 * Expansion, nesting and the working folder are bounded (`MAX_BRACE_WORDS`,
 * `MAX_BRACE_DEPTH`, `MAX_NESTING`, `MAX_FOLDER_DEPTH`, `MAX_FOLDER_LENGTH`),
 * so the rule's own work grows linearly with the line's length and nothing
 * throws: a 200 KB line takes `analyzeCommand` under 1 s on every shape
 * measured, except those dev's own checks are as slow on.
 *
 * This is a static reading of the command's text: what it cannot read it asks
 * about, but it is no proof that a line cannot reach a place, and on macOS the
 * sandbox's write deny (below) is the backstop. A script file run by an
 * interpreter is not read (its arguments are, tier 2), nor the keys in a file
 * `reg import` reads, a program that writes where its own configuration says
 * (`brew services`, an installer, `~/.curlrc`), an 8.3 short name of the
 * Startup folder (`STARTM~1`), or a key or path built at run time when the
 * line names no place (other than a computed name right under a folder that
 * holds one, tier 2). On macOS the command sandbox (on by default, in every
 * mode) denies writes to every macOS place of `autostartPlaces.json` whatever
 * its other rules allow, so a change or a removal the user approves (tier 2)
 * fails there too ("Operation not permitted"); it is done with the sandbox
 * off. Seatbelt compares resolved paths: a login script that is a link
 * (`~/.zshrc -> ~/dotfiles/zshrc`) is written at its target, which the sandbox
 * allows when that target is in a writable folder.
 */

import { getI18n } from '../../i18n';
import { getCommandShell } from '../../utils/commandShell';
import { isWindows } from '../../utils/platform';
import { callsPowerShellMethodThatMayWrite, isReadingMethod } from './readOnlyDetector';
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
 * - `computed`: into one if a name only the shell knows, right under a folder
 *   that holds a place in a path the text roots, is that place (`~/$rc`,
 *   `~/Library/$X`, `"$HOME/Library/$X"`, `…\Start Menu\Programs\$x`): the
 *   text names no place, but every stage that is not a read asks about it;
 * - `holder`: a name only the shell knows, relative to a working folder that
 *   holds a place (`"$f"`, what `xargs` reads, with the home folder as the
 *   working folder);
 * - `opaque`: somewhere the text does not give (`"$f"`, `$(…)`, a relative
 *   path after `cd "$d"`);
 * - `none`: somewhere else.
 */
type Place = 'autostart' | 'maybe' | 'computed' | 'holder' | 'opaque' | 'none';

/**
 * The folder relative paths start from. Its path is canonical (`canonicalPath`:
 * `.` dropped, `..` taken back), so `cd a; cd ..` leaves it as it was, and it
 * is held to `MAX_FOLDER_DEPTH` segments and `MAX_FOLDER_LENGTH` characters
 * (`folderAt`): each word is located against it, so a folder that grew with
 * the line would make the rule's work grow with the square of its length.
 */
type WorkingFolder =
  /** Known (a canonical path, see `canonicalPath`). */
  | { kind: 'known'; path: string }
  /** Where the command starts, not given: it may be the home folder. `rel` is where `cd` led from there. */
  | { kind: 'start'; rel: string }
  /** A `cd` the text does not resolve, or a folder past the bounds. */
  | { kind: 'unknown' };

/** The `pushd` stack, the last folder first. A nested command shares it and never changes it in place. */
type FolderStack = { folder: WorkingFolder; below: FolderStack } | null;

/** What the line was found to do; one record for the line and every command nested in it. */
interface Findings {
  block: boolean;
  removes: boolean;
  /** A write or a run whose place the text does not give. */
  unclear: boolean;
  /** The line names an autostart place. */
  mentions: boolean;
  /** A stage that is not a read is given a path that may be an autostart place, part of which only the shell knows (`~/Library/$X`, a `computed` place). */
  mayBePlace: boolean;
  /** Files of names the text does not give are written into a folder that holds an autostart place (`cd ~ && unzip x.zip`, `echo x > "$f"` in the home folder). */
  writesInHolder: boolean;
  /** A scheduled task or a crontab is installed or changed. */
  schedules: boolean;
  /** The line builds a trigger that runs at sign-in or at boot (`New-ScheduledTaskTrigger -AtLogOn`). */
  signInTrigger: boolean;
  /** A `WScript.Shell` shortcut is made in an autostart place (`CreateShortcut`), and the line saves an object (`.Save()`). */
  shortcutInPlace: boolean;
  saves: boolean;
}

interface LineContext {
  reading: ShellReading;
  folder: WorkingFolder;
  /** Where `cd -` leads, and the `pushd` stack. */
  previousFolder: WorkingFolder;
  folderStack: FolderStack;
  depth: number;
  findings: Findings;
  /** Bodies of the heredocs and PowerShell here-strings taken out of the text, by placeholder number. */
  bodies: string[];
  /** What the line has left to spend; one record for the line and every command nested in it. */
  budget: { braceWords: number };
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
  /** The heredoc bodies among them that the shell expands (unquoted delimiter): their `$(…)` runs. */
  expandedInputs: string[];
  /** `NAME=value` words in front of the program (`GIT_WORK_TREE=~ git …`), as values. */
  assignments: string[];
  /** The program word is computed (`$cmd`, `$(…)`, `& $x`). */
  computedProgram: boolean;
  /** A PowerShell expression, not a command (`[IO.File]::Exists(…)`, `$r.Abu`, `(Get-Item x).Length`). */
  expression: boolean;
  /** Run by `xargs`, which appends what it reads. */
  viaXargs: boolean;
  /** A word after the program may expand to several words or to none (`"$@"`, `$=x`, `@p`), so the place of each argument is not known. */
  splits: boolean;
}

export interface AutostartCommandOptions {
  /** The folder the command runs in, when the caller knows it. */
  cwd?: string;
}

/** Shells whose reading of a line is the one modeled here (`preparePosix`, `scanText`). */
const MODELED_SHELLS = /^(?:zsh|bash|sh|dash|ksh)$/;
/** Commands nested deeper than this are not read; the line is unclear. */
const MAX_NESTING = 8;
/**
 * A working folder deeper than this many segments, or longer than this many
 * characters (macOS's `PATH_MAX`), is unknown: a relative target is then read
 * as after a `cd` the text does not resolve.
 */
const MAX_FOLDER_DEPTH = 64;
const MAX_FOLDER_LENGTH = 1024;
/** Marks the text that lies past `MAX_NESTING` (`nestedCommands`); `judgeLine` takes it for a line it cannot read. */
const TOO_DEEP = '\u0000too deep';

/** Stands for a part of a path only the shell knows (a variable, a substitution, what `xargs` reads). */
const COMPUTED = '\u0000';
const HOME = '<home>';
const PROGRAM_DATA = '<programdata>';
/**
 * A word `xargs` or `find -exec` fills in; a variable to every reading, so it
 * is a part only the shell knows. Braced, so no other name starts with it, and
 * short: it stands for every `{}` of a word.
 */
const FILLED_IN = '${__abu}';

export function autostartCommand(
  command: string,
  options: AutostartCommandOptions = {},
): { level: 'block' | 'warn'; reason: string } | null {
  const reading: ShellReading = isWindows() ? 'powershell' : 'posix';
  const findings: Findings = {
    block: false, removes: false, unclear: false, mentions: false, mayBePlace: false, writesInHolder: false, schedules: false, signInTrigger: false, shortcutInPlace: false, saves: false,
  };
  const folder: WorkingFolder = options.cwd && isAbsolutePath(options.cwd.replace(/\\/g, '/'))
    ? folderAt('known', canonicalPath(options.cwd.replace(/\\/g, '/')))
    : { kind: 'start', rel: '' };
  // A command that runs inside an autostart place names it.
  if (folder.kind === 'known' && inAutostartPlace(segmentsOf(folder.path))) findings.mentions = true;
  // The line is read as zsh / bash read it; another shell (fish, PowerShell as `$SHELL`) may read it otherwise,
  // and so may the shell of a `$SHELL` not read yet or not readable (`null`).
  if (reading === 'posix' && !MODELED_SHELLS.test(getCommandShell() ?? '')) findings.unclear = true;
  judgeLine(command, { reading, folder, previousFolder: { kind: 'unknown' }, folderStack: null, depth: 0, findings, bodies: [], budget: { braceWords: MAX_BRACE_WORDS } });
  for (const scanned of Object.values(SCANNED)) scanned.clear();
  const t = getI18n().toolResult.commandSafety;
  if (findings.block || (findings.schedules && findings.signInTrigger) || (findings.shortcutInPlace && findings.saves)) {
    return { level: 'block', reason: t.blockAutostart };
  }
  if (findings.removes) return { level: 'warn', reason: t.warnRemoveAutostart };
  if (findings.schedules) return { level: 'warn', reason: t.warnScheduledTask };
  if (findings.unclear && findings.mentions) return { level: 'warn', reason: t.warnAutostartUnclear };
  if (findings.mayBePlace) return { level: 'warn', reason: t.warnMayBeAutostart };
  if (findings.writesInHolder) return { level: 'warn', reason: t.warnWritesInAutostartHolder };
  return null;
}

function judgeLine(text: string, context: LineContext): void {
  if (context.depth > MAX_NESTING || text.startsWith(TOO_DEEP)) {
    // Not read: the line is unclear, and names a place when its text does.
    context.findings.unclear = true;
    if (textNamesAutostart(text.startsWith(TOO_DEEP) ? text.slice(TOO_DEEP.length) : text)) context.findings.mentions = true;
    return;
  }
  const source = prepareLine(text, context.reading, context.bodies);
  let caseDepth = 0;
  for (const raw of statements(source, context.reading)) {
    let text = raw;
    if (context.reading === 'posix') {
      // `case WORD in PATTERN) …;; PATTERN) …;; esac`: the patterns are words, not commands.
      const opened = /^case\s+(?:"[^"]*"|'[^']*'|\S+)\s+in(?:\s+|$)/.exec(text);
      if (opened) {
        caseDepth++;
        text = text.slice(opened[0].length);
      }
      if (caseDepth > 0) {
        if (/^esac\b/.test(text)) {
          caseDepth--;
          text = text.replace(/^esac\b\s*/, '');
        }
        text = text.replace(CASE_PATTERN, '');
      }
    }
    const statement = withoutMessageText(withoutKeywords(text));
    if (statement) judgeStatement(statement, context);
  }
}

/** A `case` pattern in front of its commands: `*)`, `(a|b)`, `"x")`. */
const CASE_PATTERN = /^\(?\s*(?:"[^"]*"|'[^']*'|[^\s()|;&"']+)(?:\s*\|\s*(?:"[^"]*"|'[^']*'|[^\s()|;&"']+))*\s*\)\s*/;

/** A nested command: same reading, its own working folder and stack (a subshell's `cd` stays inside). */
function nested(context: LineContext, reading: ShellReading = context.reading): LineContext {
  return { ...context, reading, depth: context.depth + 1 };
}

function judgeStatement(statement: string, context: LineContext): void {
  for (const body of nestedCommands(statement, context.reading)) judgeLine(body, nested(context));

  // `for NAME in …` / `select NAME in …`: a list of words, no program.
  const loop = /^(?:for|select)\s+[A-Za-z_]\w*\s+in\b([\s\S]*)$/.exec(statement);
  if (loop && context.reading === 'posix') {
    noteMentions(shellWords(loop[1], 'posix'), context);
    return;
  }
  if (context.reading === 'powershell') {
    // `${C:\path} = …` writes the file through the variable provider.
    const providerFile = /^\$\{([A-Za-z]:[\\/][^}]*)\}\s*[+]?=/.exec(statement);
    if (providerFile) writes(`'${providerFile[1].replace(/'/g, "''")}'`, context);
    // `$name = …` (or a property): the right side may be a command.
    const assignment = /^\$(?:\{[^}]*\}|[\w:]+)(?:\.[\w]+)*\s*[+\-*/]?=(?!=)\s*([\s\S]+)$/.exec(statement);
    if (assignment) {
      judgeStatement(assignment[1], context);
      return;
    }
  }
  // `[[ … ]]` tests: its `<` and `>` compare.
  if (context.reading === 'posix' && /^\[\[\s/.test(statement)) {
    noteMentions(shellWords(statement, 'posix'), context);
    return;
  }

  const stages = pipelineStages(statement, context.reading).map((text) => parseStage(text, context));
  if (stages.length === 1 && changesFolder(stages[0], context)) return;
  stages.forEach((stage, index) => {
    noteMentions(stage.allWords, context);
    for (const input of stage.inputs) {
      if (textNamesAutostart(input)) context.findings.mentions = true;
    }
    for (const input of stage.expandedInputs) {
      for (const body of nestedCommands(input, 'posix')) judgeLine(body, nested(context));
    }
    judgeStage(stage, index, stages, context);
  });
}

// ─── Places ─────────────────────────────────────────────────────────────────

function isAbsolutePath(path: string): boolean {
  return /^(?:\/|~|[A-Za-z]:\/|<home>|<programdata>)/.test(path) || isRegistryPath(path);
}

/** A PowerShell registry location (`HKCU:\…`, `Registry::HKEY_CURRENT_USER\…`), with `\` or `/`. */
function isRegistryPath(path: string): boolean {
  return /^(?:Registry::)?(?:HK(?:LM|CU|CR|U|CC):|HKEY_[A-Z_]+)(?:[\\/]|$)/i.test(path);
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
const VARIABLE_REFERENCE = /\$(?:\{[^}]*\}|env:\w+|[=~^]*[A-Za-z_]\w*|[@*#?$!0-9])|%\w+%/g;
const HAS_VARIABLE_REFERENCE = new RegExp(VARIABLE_REFERENCE.source);

/**
 * Other names of the same folders, taken back to one: the macOS data volume
 * (`/System/Volumes/Data/Users/…`), the boot volume's link to `/` under its
 * default name (`/Volumes/Macintosh HD/…`), `/private/var` / `/private/tmp`,
 * and Windows' `C:\Documents and Settings` and `C:\Users\All Users`
 * junctions. Applied to a literal absolute path before its root is read.
 */
const FOLDER_ALIASES: Array<[RegExp, string]> = [
  [/^\/System\/Volumes\/Data(?=\/|$)/i, ''],
  [/^\/Volumes\/Macintosh HD(?=\/|$)/i, ''],
  [/^\/private\/(var|tmp|etc)(?=\/|$)/i, '/$1'],
  [/^([A-Za-z]:)\/Documents and Settings(?=\/|$)/i, '$1/Users'],
  [/^([A-Za-z]:)\/Users\/All Users(?=\/|$)/i, '$1/ProgramData'],
];

/** The compatibility junctions inside a Windows profile and in ProgramData, after the root is read. */
const PROFILE_JUNCTIONS: Array<[RegExp, string]> = [
  [/^<home>\/Start Menu(?=\/|$)/i, `${HOME}/AppData/Roaming/Microsoft/Windows/Start Menu`],
  [/^<home>\/Application Data(?=\/|$)/i, `${HOME}/AppData/Roaming`],
  [/^<home>\/Local Settings\/Application Data(?=\/|$)/i, `${HOME}/AppData/Local`],
  [/^<home>\/Local Settings(?=\/|$)/i, `${HOME}/AppData/Local`],
  [/^<programdata>\/Start Menu(?=\/|$)/i, `${PROGRAM_DATA}/Microsoft/Windows/Start Menu`],
  [/^<programdata>\/Application Data(?=\/|$)/i, PROGRAM_DATA],
];

/** A literal absolute path with `.` and `..` taken back; above the root is the root. */
function collapseDots(path: string): string {
  const drive = /^[A-Za-z]:(?=\/|$)/.exec(path)?.[0];
  const parts: string[] = [];
  for (const part of path.slice(drive ? drive.length : 0).split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `${drive ?? ''}/${parts.join('/')}`;
}

/**
 * A path with its root spelled one way (`<home>/…`, `<programdata>/…`, `/…`,
 * `c:/…`), `.` segments dropped and `..` taken back where the text allows.
 * A literal absolute path is collapsed before its root is read, so
 * `/Users/./alice` and `/Users/../Users/alice` are alice's home; Windows'
 * `\\?\` and `\\.\` prefixes and `\\localhost\C$` name the drive.
 * `path` uses `/` and is a value (quotes gone).
 */
function canonicalPath(path: string): string {
  if (!path) return '';
  // A name with no separator, root, drive or variable, other than `.` and `..`, is already canonical (most words).
  if (!/[/\\~$%:<]/.test(path) && path !== '.' && path !== '..') return path;
  let value = path
    .replace(/^\/\/[?.]\/(?:UNC\/(?:localhost|127\.0\.0\.1)\/([A-Za-z])\$|([A-Za-z]:))(?=\/|$)/i, (_m, share: string | undefined, drive: string | undefined) => (share ? `${share}:` : drive ?? ''))
    .replace(/^\/\/(?:localhost|127\.0\.0\.1)\/([A-Za-z])\$(?=\/|$)/i, '$1:')
    .replace(/\/{2,}/g, '/');
  if (/^(?:\/|[A-Za-z]:(?:\/|$))/.test(value) && !HAS_VARIABLE_REFERENCE.test(value)) {
    value = collapseDots(value);
    for (let changed = true; changed;) {
      changed = false;
      for (const [pattern, replacement] of FOLDER_ALIASES) {
        const next = value.replace(pattern, replacement) || '/';
        if (next !== value) {
          value = next;
          changed = true;
        }
      }
    }
  }
  for (const [pattern, root] of ROOTS) {
    if (pattern.test(value)) {
      value = value.replace(pattern, root);
      break;
    }
  }
  for (const [pattern, replacement] of PROFILE_JUNCTIONS) value = value.replace(pattern, replacement);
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

/** Home-relative places, and the system-wide ones, as segment lists. */
const AUTOSTART_PLACES: string[][] = [
  ...[...AUTOSTART_PATHS_MAC, ...AUTOSTART_PATHS_WIN, ...LOGIN_SCRIPT_PATHS].map((place) => [HOME, ...place.split('/')]),
  ...SYSTEM_AUTOSTART_PATHS.map((place) => segmentsOf(canonicalPath(place))),
];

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

/**
 * Whether the segments after a part only the shell knows can lead into an
 * autostart place: they are the rest of one from some folder on
 * (`$D/LaunchAgents/x.plist`, `$D/Library/LaunchAgents`, `$D/.zshrc`,
 * `$D/Startup`), whatever the computed part holds.
 */
function mayReachAutostartPlace(tail: string[]): boolean {
  if (inAutostartPlace([HOME, ...tail])) return true;
  return AUTOSTART_PLACES.some((place) => {
    for (let from = 1; from < place.length; from++) {
      const rest = place.slice(from);
      if (rest.length <= tail.length && rest.every((part, index) => segmentMayBe(tail[index], part))) return true;
    }
    return false;
  });
}

/**
 * Whether a folder holds an autostart place: home, `~/Library`, `/Library`, `~/.config`, a drive root, and
 * a `WindowsPowerShell` or `PowerShell` folder, which holds a profile wherever it is (`isPowerShellProfile`).
 */
function holdsAutostartPlace(segments: string[]): boolean {
  if (segments.length === 1 && (segments[0] === HOME || segments[0] === '/' || /^[A-Za-z]:$/.test(segments[0]))) return true;
  const last = segments[segments.length - 1] ?? '';
  if (segmentMayBe(last, 'WindowsPowerShell') || segmentMayBe(last, 'PowerShell')) return true;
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
  // zsh's glob qualifier (`~/Library/LaunchAgents(/)`) only filters what the pattern matches.
  const qualifier = reading === 'posix' ? nestedSpans(word, reading).find(({ end, kind }) => kind === 'word' && end === word.length) : undefined;
  const path = qualifier ? word.slice(0, qualifier.start) : word;
  let value = shellValue(withoutNested(path, reading, COMPUTED), reading);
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
    const { folder } = context;
    // The folder the computed part starts from, when the text gives it. A word that starts with
    // the computed part may hold an absolute path, so the working folder is only a guess for it.
    const absolute = isAbsolutePath(value);
    const from = absolute ? known
      : folder.kind === 'known' ? [...segmentsOf(folder.path), ...known]
        : folder.kind === 'start' && known.length > 0 ? [HOME, ...segmentsOf(folder.rel), ...known] : null;
    const certain = absolute || (folder.kind === 'known' && known.length > 0);
    if (from && from.length > 0 && inAutostartPlace(from)) return { place: certain ? 'autostart' : 'maybe', segments: null };
    // A part only the shell knows right under a folder that holds a place may be that place: `computed` in a path
    // the text roots (`~/$x`, `~/Library/$X/`), `holder` relative to the working folder (`"$f"` in the home folder).
    if (from && from.length > 0 && holdsAutostartPlace(from)) return { place: absolute ? 'computed' : 'holder', segments: null };
    let last = segments.length - 1;
    while (!segments[last].includes(COMPUTED)) last--;
    const tail = segments.slice(last + 1);
    return { place: tail.length > 0 && mayReachAutostartPlace(tail) ? 'maybe' : 'opaque', segments: null };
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

/** A registry key as reg.exe (`HKCU\…`) or PowerShell (`HKCU:\…`, `Registry::…`) writes it. */
const REGISTRY_KEY = /^(?:Registry::)?(?:HK(?:LM|CU|CR|U|CC)|HKEY_[A-Z_]+)(?::|\\|\/|$)/i;

/** Keys where only some values start a program: Winlogon, `Windows NT\CurrentVersion\Windows`, the shell folders. */
const KEY_WITH_STARTING_VALUES = /[\\/](?:Winlogon|Windows NT[\\/]CurrentVersion[\\/]Windows|Explorer[\\/](?:User )?Shell Folders)$/i;

/**
 * Where a registry key (and the value written in it, when the command names
 * one) lies: a Run key, maybe one (spelled under a root the text does not
 * give, or a value whose name is not given), a key held in a variable (`$k`),
 * or another key. A file path is no key.
 */
function registryPlace(word: string, context: LineContext, valueName?: string): Place {
  const { reading, folder } = context;
  let key = literalConcatenation(word, reading) ?? shellValue(withoutNested(word, reading, COMPUTED), reading);
  if (reading === 'powershell' && !REGISTRY_KEY.test(key) && !/^(?:[A-Za-z]:|[\\/~$%])/.test(key) && !key.startsWith(COMPUTED)) {
    // A key relative to the current location, which `Set-Location HKCU:\…` may have made a key.
    if (folder.kind === 'unknown') return 'opaque';
    if (folder.kind === 'known' && isRegistryPath(folder.path)) key = collapseDots(`/${folder.path}/${key.replace(/\\/g, '/')}`).slice(1);
  }
  const name = valueName === undefined ? undefined : shellValue(withoutNested(valueName, reading, COMPUTED), reading);
  const isKey = REGISTRY_KEY.test(key);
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
  // A `:` after a name of two characters or more also ends a path (`~/Library/LaunchAgents:/x`, a `PATH` list),
  // and so do the braces of a brace group (`{/tmp/a,~/.zshrc}`), not those of a `${name}`. Each lookbehind
  // follows its brace, so it is tried at a brace only and the split stays linear in the text's length.
  return text.split(/[\s'"`(),;|&<>=]+|\{(?<!\$\{)|\}(?<!\$\{[^{}]*\})|(?<=[^:\s]{2}):/).some((token) => {
    if (!token) return false;
    const value = canonicalPath(token.replace(/\\/g, '/'));
    return isAbsolutePath(value) && !value.includes(COMPUTED) && inAutostartPlace(segmentsOf(value));
  });
}

/** Marks the line as naming an autostart place when one of the words does, as a path or within its text. */
function noteMentions(words: string[], context: LineContext): void {
  if (context.findings.mentions) return;
  for (const word of words) {
    const body = /__ABU_(?:HEREDOCX?|HERESTRING)_(\d+)__/.exec(word);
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
    if (place === 'computed') context.findings.mayBePlace = true;
    if (place === 'holder') context.findings.writesInHolder = true;
    if (place === 'opaque') context.findings.unclear = true;
  }
}

/**
 * Files of names the text does not give, written into a folder (an archive
 * unpacked, a folder's contents copied, a download named after its address,
 * files of a git work tree). A folder that holds a place is asked about,
 * given as a path or relative to a known working folder (`cd ~ && unzip x`),
 * with its own reason: the line need not name a place.
 */
function writesInto(word: string, context: LineContext, onSelf?: string[]): void {
  for (const value of expanded(word, context)) {
    const { place, segments } = locate(value, context);
    // `cp -r ~/Library .` in the home folder copies the folder onto itself, which `cp` refuses.
    if (onSelf?.some((source) => sameFile(value, source, context))) continue;
    if (place === 'autostart') context.findings.block = true;
    else if (place === 'maybe') {
      context.findings.unclear = true;
      context.findings.mentions = true;
    } else if (place === 'computed') {
      context.findings.mayBePlace = true;
    } else if (place === 'holder' || (place === 'none' && segments && holdsAutostartPlace(segments))) {
      context.findings.writesInHolder = true;
    } else if (place === 'opaque') context.findings.unclear = true;
  }
}

/**
 * A file or folder the stage takes away. Only an autostart place or a path
 * inside one is the removal of an entry. A path that may be one asks with the
 * reason that says what the text lacks: a `maybe` path names a place, a
 * `computed` one has a part only the shell knows (`rm ~/Library/$X/x.plist`,
 * `find ~ -delete`). A name only the shell knows relative to a working folder
 * that holds a place (`trash "$f"`, `… | xargs rm`, `find . -delete` in the
 * home folder), a folder that holds one (`rm -rf ~/Library`) and a target the
 * text does not give are unclear: the removal asks only when the line names a
 * place, where a write into such a folder asks by itself (`writesInHolder`).
 */
function removes(word: string, context: LineContext): void {
  for (const value of expanded(word, context)) {
    const { place, segments } = locate(value, context);
    if (place === 'autostart') {
      context.findings.removes = true;
    } else if (place === 'maybe') {
      context.findings.unclear = true;
      context.findings.mentions = true;
    } else if (place === 'computed') {
      context.findings.mayBePlace = true;
    } else if (place === 'holder' || place === 'opaque' || (segments && holdsAutostartPlace(segments))) {
      context.findings.unclear = true;
    }
  }
}

/**
 * The source of a link: a link to an autostart place, or to a path that may be
 * one, is a second name for it, through which later writes are not seen.
 */
function links(word: string, context: LineContext): void {
  for (const value of expanded(word, context)) {
    const { place } = locate(value, context);
    if (place === 'autostart' || place === 'maybe') {
      context.findings.unclear = true;
      context.findings.mentions = true;
    }
    if (place === 'computed') context.findings.mayBePlace = true;
  }
}

/**
 * A file a program may write through what the rule does not read (the
 * commands of a read-only vim): a place, or a path that may be one, asks and
 * is never refused; a name in a folder that holds a place asks with the
 * holder reason, as a write there does.
 */
function mayWrite(word: string, context: LineContext): void {
  for (const value of expanded(word, context)) {
    const { place } = locate(value, context);
    if (place === 'autostart' || place === 'maybe') {
      context.findings.unclear = true;
      context.findings.mentions = true;
    }
    if (place === 'computed') context.findings.mayBePlace = true;
    if (place === 'holder') context.findings.writesInHolder = true;
    if (place === 'opaque') context.findings.unclear = true;
  }
}

function writesKey(word: string, context: LineContext, valueName?: string): void {
  const place = registryPlace(word, context, valueName);
  if (place === 'autostart') context.findings.block = true;
  if (place === 'maybe' || place === 'opaque') context.findings.unclear = true;
  if (place === 'maybe') context.findings.mentions = true;
}

function removesKey(word: string, context: LineContext, valueName?: string): void {
  const place = registryPlace(word, context, valueName);
  if (place === 'autostart' || place === 'maybe') context.findings.removes = true;
  if (place === 'opaque') context.findings.unclear = true;
}

/** The values of a word, braces expanded (`~/Library/{LaunchAgents,x}` is two paths). */
function expanded(word: string, context: LineContext): string[] {
  const words = context.reading === 'posix' ? expandBraces(word, context) : [word];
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

/**
 * A brace sequence (`1..3`, `a..e`, `1..9..2`): its first value, step and
 * number of words, without making them; `null` when `inner` is no sequence.
 */
function braceSequence(inner: string): { numeric: boolean; from: number; step: number; count: number } | null {
  const match = /^(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])(?:\.\.(-?\d+))?$/.exec(inner);
  if (!match || /\d/.test(match[1]) !== /\d/.test(match[2])) return null;
  const numeric = /\d/.test(match[1]);
  const from = numeric ? Number(match[1]) : match[1].charCodeAt(0);
  const to = numeric ? Number(match[2]) : match[2].charCodeAt(0);
  const size = Math.max(1, Math.abs(Number(match[3] ?? 1)));
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || !Number.isSafeInteger(size)) return null;
  return { numeric, from, step: size * (to < from ? -1 : 1), count: Math.floor(Math.abs(to - from) / size) + 1 };
}

/** A word cut at its brace groups: literal text, a `{a,b}` group of alternatives, a `{1..3}` sequence. */
type BracePart =
  | string
  | { kind: 'alternatives'; alternatives: BracePart[][] }
  | { kind: 'sequence'; numeric: boolean; from: number; step: number; count: number };

/** Words brace expansion makes on one line, at most; a word that would go past it is not expanded and the line is unclear. */
const MAX_BRACE_WORDS = 256;
/** Groups nested deeper than this inside one word are not read; the line is unclear. */
const MAX_BRACE_DEPTH = 16;

/**
 * The parts of `word` between `from` and `to`: a bare `{` with its bare `}`
 * is a group when a bare `,` stands at its own level or its inside is a
 * sequence; any other `{` and `}` are text, as in bash and zsh. `null` when
 * groups are nested deeper than `MAX_BRACE_DEPTH`.
 */
function braceParts(word: string, from: number, to: number, closes: Map<number, number>, commas: Map<number, number[]>, depth: number): BracePart[] | null {
  if (depth > MAX_BRACE_DEPTH) return null;
  const parts: BracePart[] = [];
  let text = '';
  for (let index = from; index < to; index++) {
    const close = closes.get(index);
    if (close === undefined || close >= to) {
      text += word[index];
      continue;
    }
    const inner = commas.get(index) ?? [];
    const sequence = inner.length === 0 ? braceSequence(word.slice(index + 1, close)) : null;
    if (inner.length === 0 && !sequence) {
      // `{x}` is text; groups inside it are still groups (`{a{b,c}}` is `{ab} {ac}`).
      text += word[index];
      continue;
    }
    if (text) parts.push(text);
    text = '';
    if (sequence) {
      parts.push({ kind: 'sequence', ...sequence });
    } else {
      const alternatives: BracePart[][] = [];
      let start = index + 1;
      for (const comma of [...inner, close]) {
        const alternative = braceParts(word, start, comma, closes, commas, depth + 1);
        if (alternative === null) return null;
        alternatives.push(alternative);
        start = comma + 1;
      }
      parts.push({ kind: 'alternatives', alternatives });
    }
    index = close;
  }
  if (text) parts.push(text);
  return parts;
}

/** How many words `parts` expand to, counted without making them, and at most `limit + 1`. */
function braceCount(parts: BracePart[], limit: number): number {
  let count = 1;
  for (const part of parts) {
    const options = typeof part === 'string' ? 1
      : part.kind === 'sequence' ? part.count
        : part.alternatives.reduce((sum, alternative) => Math.min(limit + 1, sum + braceCount(alternative, limit)), 0);
    count = Math.min(limit + 1, count * options);
  }
  return count;
}

/** The words `parts` expand to, in the shell's order (the first group changes slowest). */
function braceWords(parts: BracePart[]): string[] {
  let words = [''];
  for (const part of parts) {
    let options: string[];
    if (typeof part === 'string') {
      options = [part];
    } else if (part.kind === 'sequence') {
      options = Array.from({ length: part.count }, (_, at) => {
        const value = part.from + at * part.step;
        return part.numeric ? String(value) : String.fromCharCode(value);
      });
    } else {
      options = part.alternatives.flatMap((alternative) => braceWords(alternative));
    }
    words = words.flatMap((start) => options.map((option) => start + option));
  }
  return words;
}

/**
 * zsh / bash brace expansion of the unquoted `{a,b}` and `{1..3}` forms of a
 * word, in the shell's word order, so the last word stays the last
 * (`cp {/tmp/a,~/Library/LaunchAgents/}` copies into the folder). The words
 * are counted before any is made: past what the line has left of
 * `MAX_BRACE_WORDS`, or nested past `MAX_BRACE_DEPTH`, the word stays as it
 * is and the line is unclear (it asks when it names a place). The work is
 * linear in the word's length and in the words made.
 */
function expandBraces(word: string, context: LineContext): string[] {
  if (!word.includes('{')) return [word];
  const bare = bareCharacters(word, 'posix');
  const closes = new Map<number, number>();
  const commas = new Map<number, number[]>();
  const open: number[] = [];
  for (let index = 0; index < word.length; index++) {
    if (!bare[index]) continue;
    const ch = word[index];
    if (ch === '{') {
      open.push(index);
    } else if (ch === ',' && open.length > 0) {
      const at = open[open.length - 1];
      const list = commas.get(at);
      if (list) list.push(index);
      else commas.set(at, [index]);
    } else if (ch === '}' && open.length > 0) {
      closes.set(open.pop() as number, index);
    }
  }
  if (closes.size === 0) return [word];
  const parts = braceParts(word, 0, word.length, closes, commas, 0);
  if (parts === null) {
    context.findings.unclear = true;
    return [word];
  }
  if (parts.every((part) => typeof part === 'string')) return [word];
  const count = braceCount(parts, context.budget.braceWords);
  if (count > context.budget.braceWords) {
    context.budget.braceWords = 0;
    context.findings.unclear = true;
    return [word];
  }
  context.budget.braceWords -= count;
  return braceWords(parts);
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
    const top = context.folderStack;
    context.folderStack = top?.below ?? null;
    moveTo(top?.folder ?? { kind: 'unknown' });
    return true;
  }
  if (/^(?:pushd|push-location)$/.test(stage.program)) context.folderStack = { folder: context.folder, below: context.folderStack };
  const args = stage.words.slice(1);
  // cmd's `cd /d <dir>` (also `/d<dir>`) moves to the folder and its drive (ReactOS `internal.c`).
  if (context.reading === 'cmd' && stage.program === 'set-location' && /^\/d/i.test(args[0] ?? '')) {
    if (args[0].length > 2) args[0] = args[0].slice(2);
    else args.shift();
  }
  const pathOption = args.findIndex((word) => /^-(?:Literal)?Path$/i.test(word));
  const target = pathOption >= 0 ? args[pathOption + 1] : args.find((word) => !word.startsWith('-') || word === '-');
  if (target === undefined) {
    moveTo({ kind: 'known', path: HOME });
    return true;
  }
  const value = pathValue(target, context.reading);
  moveTo(value === '-' ? context.previousFolder : folderFor(value, context.folder));
  return true;
}

/** The folder a folder word leads to from `folder` (`cd <dir>`, `start /d <dir>`, `Start-Process -WorkingDirectory <dir>`). */
function folderFor(value: string, folder: WorkingFolder): WorkingFolder {
  if (value.includes(COMPUTED)) return { kind: 'unknown' };
  if (isAbsolutePath(value)) return folderAt('known', value);
  if (folder.kind === 'known') return folderAt('known', canonicalPath(`${folder.path}/${value}`));
  if (folder.kind === 'start') return folderAt('start', canonicalPath(folder.rel ? `${folder.rel}/${value}` : value));
  return { kind: 'unknown' };
}

/** The context of a program started in another folder: the folder of its `start /d` or `-WorkingDirectory` word, read as `cd` reads it. */
function startedIn(context: LineContext, folderWord: string | undefined, reading: ShellReading): LineContext {
  if (folderWord === undefined) return context;
  return { ...context, previousFolder: context.folder, folder: folderFor(pathValue(folderWord, reading), context.folder) };
}

/** The working folder at a canonical path; unknown past `MAX_FOLDER_DEPTH` segments or `MAX_FOLDER_LENGTH` characters. */
function folderAt(kind: 'known' | 'start', path: string): WorkingFolder {
  if (path.length > MAX_FOLDER_LENGTH || segmentsOf(path).length > MAX_FOLDER_DEPTH) return { kind: 'unknown' };
  return kind === 'known' ? { kind, path } : { kind, rel: path };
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

/**
 * Words that only say how a program is run, looked up by base name
 * (`/usr/bin/env` is `env`): their options that take a value, and how many
 * plain words they take before the program (`timeout 5 cp …`). zsh's
 * `noglob` / `nocorrect` and bash's `coproc` are such words too.
 * `launchctl asuser|bsexec <id>`, `su -c`, `script` and the shells are read
 * in `parseStage` and `judgeHandedScript`.
 */
const RUN_PREFIXES = new Map<string, { valued: string[]; before?: number }>([
  ['sudo', { valued: ['-u', '-g', '-U', '-C', '-h', '-p', '-r', '-t', '-D', '-R', '-T', '--user', '--group', '--other-user', '--close-from', '--host', '--prompt', '--role', '--type', '--chdir', '--chroot', '--command-timeout'] }],
  ['doas', { valued: ['-u', '-C'] }],
  ['env', { valued: ['-u', '-C', '-P', '--unset', '--chdir'] }],
  ['xargs', { valued: ['-n', '-I', '-L', '-P', '-s', '-d', '-E', '-a', '-J', '-R', '-S', '--max-args', '--max-lines', '--max-procs', '--max-chars', '--delimiter', '--eof', '--arg-file', '--process-slot-var'] }],
  ['nice', { valued: ['-n', '--adjustment'] }],
  ['nohup', { valued: [] }],
  ['time', { valued: ['-f', '-o', '--format', '--output'] }],
  ['command', { valued: [] }],
  ['builtin', { valued: [] }],
  ['exec', { valued: ['-a'] }],
  ['busybox', { valued: [] }],
  ['timeout', { valued: ['-s', '-k', '--signal', '--kill-after'], before: 1 }],
  ['caffeinate', { valued: ['-t', '-w'] }],
  ['arch', { valued: ['-arch', '-e', '-d'] }],
  ['noglob', { valued: [] }],
  ['nocorrect', { valued: [] }],
  ['coproc', { valued: [] }],
  ['stdbuf', { valued: ['-i', '-o', '-e', '--input', '--output', '--error'] }],
  ['unbuffer', { valued: [] }],
  ['sandbox-exec', { valued: ['-f', '-n', '-p', '-D'] }],
]);
/** GNU tools as Homebrew installs them on macOS (`gcp`, `gsed`, `gtimeout`). */
const GNU_PREFIXED = /^g(cp|mv|ln|install|tee|dd|touch|truncate|tar|sed|awk|rm|rmdir|unlink|timeout|env|nice|stdbuf|xargs|sort|uniq|base64|split|find)$/;

/** PowerShell's built-in aliases of the commands this rule reads. */
const POWERSHELL_ALIASES: Record<string, string> = {
  cp: 'copy-item', copy: 'copy-item', cpi: 'copy-item',
  mv: 'move-item', move: 'move-item', mi: 'move-item',
  rm: 'remove-item', del: 'remove-item', erase: 'remove-item', rd: 'remove-item', rmdir: 'remove-item', ri: 'remove-item',
  ni: 'new-item', sc: 'set-content', ac: 'add-content', clc: 'clear-content', si: 'set-item',
  sp: 'set-itemproperty', rp: 'remove-itemproperty', clp: 'clear-itemproperty',
  rni: 'rename-item', ren: 'rename-item', rnp: 'rename-itemproperty', cpp: 'copy-itemproperty', mp: 'move-itemproperty',
  tee: 'tee-object', start: 'start-process', saps: 'start-process', iwr: 'invoke-webrequest', irm: 'invoke-restmethod', iex: 'invoke-expression', epcsv: 'export-csv',
  cd: 'set-location', chdir: 'set-location', sl: 'set-location', pushd: 'push-location', popd: 'pop-location',
  ls: 'get-childitem', dir: 'get-childitem', gci: 'get-childitem', gi: 'get-item', gp: 'get-itemproperty', gpv: 'get-itempropertyvalue',
  cat: 'get-content', type: 'get-content', gc: 'get-content', sls: 'select-string', select: 'select-object', where: 'where-object',
  '?': 'where-object', '%': 'foreach-object', foreach: 'foreach-object', sort: 'sort-object', group: 'group-object',
  measure: 'measure-object', ft: 'format-table', fl: 'format-list', fw: 'format-wide', gm: 'get-member', echo: 'write-output',
  write: 'write-output', pwd: 'get-location', gl: 'get-location', compare: 'compare-object', diff: 'compare-object',
  sleep: 'start-sleep', ii: 'invoke-item', rvpa: 'resolve-path', cvpa: 'convert-path', oh: 'out-host', gcm: 'get-command',
  ps: 'get-process', gps: 'get-process', gsv: 'get-service', gv: 'get-variable', gal: 'get-alias', help: 'get-help', man: 'get-help',
  cls: 'clear-host', clear: 'clear-host',
};
/** cmd's own commands, as the PowerShell cmdlets that do the same. */
const CMD_COMMANDS: Record<string, string> = {
  copy: 'copy', xcopy: 'copy', move: 'move-item', del: 'remove-item', erase: 'remove-item',
  rd: 'remove-item', rmdir: 'remove-item', ren: 'rename-item', rename: 'rename-item', mklink: 'mklink',
  cd: 'set-location', chdir: 'set-location', pushd: 'push-location', popd: 'pop-location', start: 'start-process',
};

/** A word with its brace forms expanded, in zsh / bash: `~/.zshrc{.new,}` is two words. */
function expandWords(words: string[], context: LineContext): string[] {
  return context.reading === 'posix' ? words.flatMap((word) => expandBraces(word, context)) : words;
}

/**
 * Whether a word may become several words, or none, when the shell expands
 * it, so the place of the words after it is not known: `"$@"`, `$*`, an array
 * (`"${a[@]}"`), zsh's `$=x` / `${=x}`, a brace sequence (`{1..3}`) and, in
 * zsh / bash, any unquoted variable or substitution (bash splits it at
 * blanks); a PowerShell splat (`@p`); cmd's `%*`. The word `xargs` or
 * `find -exec` fills in stands for one path.
 */
function mayExpandToSeveralWords(word: string, reading: ShellReading): boolean {
  if (word.includes(FILLED_IN)) return false;
  if (reading === 'powershell') return /^@[A-Za-z_]\w*$/.test(word);
  if (reading === 'cmd') return word.includes('%*');
  if (/\$(?:[@*=^~]|\{[@*=(^~]|\{[^}]*\[[@*]\]\})/.test(word)) return true;
  let quote: string | null = null;
  for (let index = 0; index < word.length; index++) {
    const ch = word[index];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === "$'") {
      if (ch === '\\') index++;
      else if (ch === "'") quote = null;
    } else if (ch === '\\') {
      index++;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
    } else if (ch === '$' && word[index + 1] === "'") {
      quote = "$'";
      index++;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if ((ch === '$' && /[A-Za-z_{(@*#?!0-9]/.test(word[index + 1] ?? '')) || ch === '`') {
      return true;
    } else if (ch === '{' && /^\{[^{},\s]*\.\.[^{},\s]*\}/.test(word.slice(index))) {
      return true;
    }
  }
  return false;
}

function parseStage(text: string, context: LineContext): Stage {
  const { reading } = context;
  const { command, redirected, inputs, expanded } = takeRedirections(text, reading, context.bodies);
  const allWords = expandWords(shellWords(command, reading), context);
  let words = allWords;
  let index = 0;
  let viaXargs = false;
  let replace: string | null = null;
  const assignments: string[] = [];
  while (reading === 'posix' && index < words.length) {
    const word = shellValue(words[index], reading);
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { // `NAME=value program`
      assignments.push(word);
      index++;
      continue;
    }
    const base = (word.split('/').pop() ?? word).replace(GNU_PREFIXED, '$1');
    if (base === 'launchctl' && /^(?:asuser|bsexec)$/.test(shellValue(words[index + 1] ?? '', reading))) {
      // `launchctl asuser <uid> <command…>` runs the command as that user.
      index += 3;
      continue;
    }
    const prefix = RUN_PREFIXES.get(base);
    // A prefix with nothing after it is the program itself (`env`, `arch`, `exec 3>x`).
    if (!prefix || index + 1 >= words.length) break;
    // `command -v x` / `-V` looks a name up; it runs nothing.
    if (base === 'command' && /^-[a-zA-Z]*[vV]/.test(shellValue(words[index + 1], reading))) break;
    if (base === 'xargs') viaXargs = true;
    index++;
    while (index < words.length && /^-./.test(shellValue(words[index], reading))) {
      const option = shellValue(words[index], reading);
      index++;
      if (option === '--') break;
      // `-I <token>` (and BSD `-J <token>`, macOS's own xargs) puts what xargs reads where the token is.
      if (base === 'xargs' && /^-[IJ]./.test(option)) replace = option.slice(2);
      if (base === 'xargs' && /^(?:-i|--replace)(?:=(.*))?$/.test(option)) replace = option.replace(/^(?:-i|--replace)=?/, '') || '{}';
      const split = base === 'env' ? /^(?:-S|--split-string=?)([\s\S]*)$/.exec(option) : null;
      if (split) {
        // `env -S 'cp a b'` splits its value into the program and its arguments.
        const value = split[1] || shellValue(words[index] ?? '', reading);
        words = [...words.slice(0, index), ...expandWords(shellWords(value, reading), context), ...words.slice(split[1] ? index : index + 1)];
        break;
      }
      if (prefix.valued.includes(option)) {
        if (base === 'xargs' && (option === '-I' || option === '-J')) replace = shellValue(words[index] ?? '', reading);
        index++;
      }
    }
    index += prefix.before ?? 0;
  }
  words = words.slice(index);
  if (viaXargs) {
    // `-I <token>` / `-J <token>` puts what xargs reads where the token is; without them, after the words.
    words = replace
      ? words.map((word) => (word.includes(replace as string) ? word.split(replace as string).join(FILLED_IN) : word))
      : [...words, FILLED_IN];
  }
  let computedProgram = false;
  let called = false;
  if (reading === 'powershell' && (words[0] === '&' || words[0] === '.')) {
    const callee = words[1] ?? '';
    computedProgram = callee.startsWith('(') || pathValue(callee, reading).includes(COMPUTED);
    words = words.slice(1);
    called = true;
  }
  const first = words[0] ?? '';
  // In PowerShell a stage that starts with a value, a variable, a type or a parenthesis is an expression.
  const expression = reading === 'powershell' && !called && /^(?:[$(['"@!\d]|-(?:not|bnot)\b)/i.test(first);
  if (reading !== 'powershell' && (/^["']?\$/.test(first) || first.includes('`') || /^%\w+%/.test(first))) computedProgram = true;
  // `$(which crontab) file`: the program is computed, and its text names one that registers a start.
  if (computedProgram && /\b(?:crontab|launchctl|schtasks|osascript)\b/i.test(first)) context.findings.mentions = true;
  let program = expression ? '' : shellValue(first, reading).replace(/\\/g, '/').split('/').pop()?.toLowerCase().replace(/\.exe$/, '') ?? '';
  program = program.replace(GNU_PREFIXED, '$1');
  // An alias stands for its cmdlet only as a bare name: `sort.exe` is the program sort.exe.
  if (reading === 'powershell' && !/[\\/.]/.test(shellValue(first, reading))) program = POWERSHELL_ALIASES[program] ?? program;
  if (reading === 'cmd') program = CMD_COMMANDS[program] ?? program;
  const splits = words.slice(1).some((word) => mayExpandToSeveralWords(word, reading));
  return { words, allWords, program, redirected, inputs, expandedInputs: expanded, assignments, computedProgram, expression, viaXargs, splits };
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

/** curl's and wget's short options that take a value (a bundle of flags ends at one: `-XPOST` holds no `-O`). */
const CURL_VALUED = 'AbcCdDeEFHKmoPQrtTuUwxXyYz';
const WGET_VALUED = 'aABDeiIloOPQRtTUwX';

/** A word holding `text` as its value. */
function quoteWord(text: string, reading: ShellReading): string {
  if (reading === 'posix') return `'${text.replace(/'/g, `'\\''`)}'`;
  return `'${text.replace(/'/g, "''")}'`;
}

/**
 * The values given to the named options, as written: `-o x`, `--output x`,
 * `--output=x`, and a short option glued to its value (`-ox`) or ending a
 * bundle of flags (`-fsSLo x`). In a bundle, a letter of `valuedShort` that
 * is not one of the names takes the rest of the word, so the bundle ends
 * there.
 */
function optionValues(words: string[], names: string[], reading: ShellReading, valuedShort = ''): string[] {
  const short = names.filter((name) => /^-[A-Za-z0-9]$/.test(name)).map((name) => name[1]);
  const long = names.filter((name) => !/^-[A-Za-z0-9]$/.test(name));
  const result: string[] = [];
  /** The rest of word `index` after `prefix` characters of its value, as written when the word starts plainly. */
  const rest = (index: number, value: string, prefix: number) => (words[index].startsWith(value.slice(0, prefix))
    ? words[index].slice(prefix) : quoteWord(value.slice(prefix), reading));
  for (let index = 0; index < words.length; index++) {
    const value = shellValue(words[index], reading);
    if (value === '--') break;
    const equals = value.indexOf('=');
    if (long.includes(value)) {
      if (words[index + 1] !== undefined) result.push(words[++index]);
    } else if (equals > 0 && long.includes(value.slice(0, equals))) {
      result.push(rest(index, value, equals + 1));
    } else if (/^-[A-Za-z0-9]/.test(value)) {
      for (let at = 1; at < value.length; at++) {
        const letter = value[at];
        if (short.includes(letter)) {
          if (at + 1 < value.length) result.push(rest(index, value, at + 1));
          else if (words[index + 1] !== undefined) result.push(words[++index]);
          break;
        }
        if (valuedShort.includes(letter)) {
          if (at + 1 === value.length) index++;
          break;
        }
      }
    }
  }
  return result;
}

/** Whether a short flag is given, alone or in a bundle (`-sLO`), before any option in the bundle that takes a value. */
function hasShortFlag(words: string[], letter: string, valuedShort: string, reading: ShellReading): boolean {
  for (let index = 0; index < words.length; index++) {
    const value = shellValue(words[index], reading);
    if (value === '--') return false;
    if (!/^-[A-Za-z0-9]/.test(value)) continue;
    for (let at = 1; at < value.length; at++) {
      if (value[at] === letter) return true;
      if (valuedShort.includes(value[at])) {
        if (at + 1 === value.length) index++;
        break;
      }
    }
  }
  return false;
}

/** PowerShell parameters that take no value. */
const POWERSHELL_SWITCHES = new Set([
  'force', 'recurse', 'append', 'passthru', 'whatif', 'confirm', 'nonewline', 'noclobber', 'container',
  'notypeinformation', 'includetypeinformation', 'usebasicparsing', 'wait', 'asjob', 'verbose', 'debug', 'resume',
  'usedefaultcredentials', 'skipcertificatecheck', 'disablekeepalive', 'raw', 'literal', 'asplaintext',
]);

interface PowerShellArgs { named: Array<{ name: string; value: string | null }>; positional: string[] }

/** Copy-Item's and Move-Item's parameters that take no value, the common ones included. */
const ITEM_SWITCHES = ['recurse', 'force', 'passthru', 'container', 'whatif', 'confirm', 'verbose', 'debug'];
/** Their parameters that take a value, the common ones included. */
const ITEM_VALUED = [
  'path', 'literalpath', 'destination', 'filter', 'include', 'exclude', 'credential', 'fromsession', 'tosession',
  'erroraction', 'warningaction', 'informationaction', 'progressaction', 'errorvariable', 'warningvariable',
  'informationvariable', 'outvariable', 'outbuffer', 'pipelinevariable',
];
const ITEM_ALIASES: Record<string, string> = { vb: 'verbose', db: 'debug', wi: 'whatif', cf: 'confirm' };

/**
 * The Copy-Item or Move-Item parameter a name stands for, as PowerShell resolves it: the whole name, an
 * alias (`-vb`), or a prefix only one parameter has (`-fo` is `-Force`, `-r` `-Recurse`). Null when the
 * prefix is ambiguous (`-f`), which PowerShell refuses, or the name is none of them.
 */
function itemParameter(name: string): string | null {
  if (ITEM_ALIASES[name]) return ITEM_ALIASES[name];
  const all = [...ITEM_SWITCHES, ...ITEM_VALUED];
  if (all.includes(name)) return name;
  const matches = all.filter((parameter) => parameter.startsWith(name));
  return matches.length === 1 ? matches[0] : null;
}

/** Start-Process's parameters by their aliases (`-Args`), and those that take no value. */
const START_PROCESS_PARAMETERS = [
  'filepath', 'argumentlist', 'workingdirectory', 'credential', 'verb', 'windowstyle', 'environment',
  'redirectstandardinput', 'redirectstandardoutput', 'redirectstandarderror', 'wait', 'nonewwindow', 'passthru',
  'loaduserprofile', 'usenewenvironment',
];
const START_PROCESS_ALIASES: Record<string, string> = {
  path: 'filepath', pspath: 'filepath', args: 'argumentlist', rsi: 'redirectstandardinput', rso: 'redirectstandardoutput',
  rse: 'redirectstandarderror', nnw: 'nonewwindow', lup: 'loaduserprofile',
};
const START_PROCESS_SWITCHES = new Set(['wait', 'nonewwindow', 'passthru', 'loaduserprofile', 'usenewenvironment']);

/** The Start-Process parameter a name binds to, as PowerShell binds it: an alias, or the one parameter it begins; `null` for none or several. */
function startProcessParameter(name: string): string | null {
  const lower = name.toLowerCase();
  if (START_PROCESS_ALIASES[lower]) return START_PROCESS_ALIASES[lower];
  if (START_PROCESS_PARAMETERS.includes(lower)) return lower;
  const matches = START_PROCESS_PARAMETERS.filter((parameter) => parameter.startsWith(lower));
  return matches.length === 1 ? matches[0] : null;
}

/**
 * A cmdlet's words as named parameters and positional words. A parameter in
 * `POWERSHELL_SWITCHES`, or one `isSwitch` names (a cmdlet's own switch under
 * any prefix of its name), takes no value.
 */
function powerShellArgs(words: string[], isSwitch: (name: string) => boolean = () => false): PowerShellArgs {
  const result: PowerShellArgs = { named: [], positional: [] };
  for (let index = 0; index < words.length; index++) {
    const match = /^-([A-Za-z][\w-]*)(?::([\s\S]*))?$/.exec(words[index]);
    if (!match) {
      result.positional.push(words[index]);
    } else if (match[2] !== undefined) {
      result.named.push({ name: match[1].toLowerCase(), value: match[2] });
    } else if (POWERSHELL_SWITCHES.has(match[1].toLowerCase()) || isSwitch(match[1].toLowerCase()) || index + 1 >= words.length) {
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

/** Interpreters whose inline code (`-c`, `-e`) is code in another language, not read here. */
const INTERPRETERS = new Map<string, RegExp>([
  ['python', /^-c$/], ['python3', /^-c$/], ['python2', /^-c$/], ['node', /^(?:-e|--eval|-p|--print)$/],
  ['ruby', /^-e$/], ['perl', /^-[a-zA-Z]*[eE]$/], ['php', /^-r$/], ['lua', /^-e$/],
  ['deno', /^eval$/], ['bun', /^(?:-e|--eval)$/], ['rscript', /^-e$/], ['swift', /^-e$/],
]);
const SHELLS = /^(?:sh|bash|zsh|dash|ksh|fish)$/;

/**
 * Programs that write no file whatever they are given (redirections apart):
 * they print, search, compare, look things up, or open a file for the user.
 * `mkdir` makes an empty folder, which starts nothing. A program that writes
 * through an option or an extra argument (`sort -o`, `uniq in out`, `xxd in
 * out`, `find -fprint`, `sed w`, `awk print >`, `tree -o`) is not here: it is
 * read in `judgeStage`.
 */
const NON_WRITERS_POSIX = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'file', 'stat', 'du', 'df', 'md5', 'md5sum', 'shasum', 'sha1sum', 'sha224sum',
  'sha256sum', 'sha384sum', 'sha512sum', 'cksum', 'sum', 'hexdump', 'od', 'strings', 'readlink', 'realpath', 'basename',
  'dirname', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'which', 'whereis', 'where', 'type', 'echo', 'printf', 'print',
  'pwd', 'date', 'whoami', 'id', 'groups', 'uname', 'hostname', 'uptime', 'sw_vers', 'sysctl', 'printenv', 'locale', 'ps',
  'pgrep', 'lsof', 'cut', 'tr', 'paste', 'comm', 'diff', 'cmp', 'column', 'fold', 'fmt', 'nl', 'rev', 'jq', 'bat',
  'mdls', 'mdfind', 'xattr', 'test', '[', 'true', 'false', ':', 'mkdir', 'man', 'read', 'set', 'export', 'unset',
  'local', 'declare', 'typeset', 'readonly', 'shift', 'return', 'exit', 'break', 'continue', 'wait', 'sleep', 'pbcopy',
  'pbpaste', 'exec', 'alias', 'unalias', 'jobs', 'ulimit', 'umask', 'getconf', 'system_profiler', 'seq', 'yes', 'expr',
  'tput', 'clear', 'nproc', 'command', 'builtin', 'env', 'arch', 'time', 'code',
  // Printers and inspectors of files: what they read goes to the output only.
  'tac', 'shellcheck', 'eza', 'exa', 'lsd', 'otool', 'nm', 'look', 'join', 'pr', 'unexpand', 'colordiff', 'getfileinfo',
  'zcat', 'gzcat', 'bzcat', 'xzcat',
  // A function definition: its body is judged as a nested command.
  'function',
]);
/** POSIX names that are other programs on Windows (`expand.exe` unpacks cabinet files), read only in zsh / bash. */
const NON_WRITERS_POSIX_ONLY = new Set(['expand']);
const NON_WRITERS_WINDOWS = new Set([
  'write-output', 'write-host', 'write-verbose', 'write-warning', 'write-error', 'write-debug', 'write-information',
  'write-progress', 'read-host', 'where-object', 'foreach-object', 'sort-object', 'group-object', 'measure-object',
  'compare-object', 'select-object', 'select-string', 'select-xml', 'out-host', 'out-null', 'out-string', 'out-default',
  'out-gridview', 'join-path', 'split-path', 'resolve-path', 'convert-path', 'test-path', 'test-connection', 'start-sleep',
  'invoke-item', 'export-scheduledtask', 'new-scheduledtaskaction', 'new-scheduledtasksettingsset',
  'new-scheduledtaskprincipal', 'new-timespan', 'new-guid', 'clear-host', 'set-location', 'push-location', 'pop-location',
  'explorer', 'notepad', 'ipconfig', 'whoami', 'hostname', 'findstr', 'find', 'where', 'tasklist', 'systeminfo', 'more',
  'fc', 'ver', 'echo', 'type', 'dir', 'set', 'title', 'cls', 'color', 'pause', 'timeout', 'comp', 'tree', 'vol', 'chcp',
  'rem', 'exit', 'goto', 'ping', 'path', 'cd',
  // PowerShell's statements: their blocks and conditions are judged as nested commands.
  'if', 'elseif', 'else', 'switch', 'while', 'do', 'until', 'for', 'try', 'catch', 'finally', 'trap', 'function',
  'filter', 'param', 'begin', 'process', 'end', 'return', 'throw', 'break', 'continue',
]);
/** Properties of the items PowerShell lists (files, keys, processes) that `ForEach-Object <name>` reads. */
const ITEM_PROPERTIES = /^(?:Name|FullName|BaseName|Extension|Length|Mode|Attributes|Directory|DirectoryName|Parent|Root|Exists|LinkType|Target|LastWriteTime|LastWriteTimeUtc|LastAccessTime|CreationTime|CreationTimeUtc|VersionInfo|PSPath|PSParentPath|PSChildName|PSDrive|PSProvider|Property|Value|Count|Id|ProcessName|Path|Status|State|TaskName|TaskPath|Definition|Source|Version)$/i;

/**
 * vim and its other names (`vi`, `nvim`, `ex`, `gvim`, `mvim`, `rvim`, `evim`,
 * `nvim-qt`); `view`, `rview`, `nview` and `gview` open their files
 * read-only, `vimdiff` and `gvimdiff` are `vim -d`.
 */
const VIM = /^(?:vim|vi|nvim|view|rview|nview|gview|ex|gvim|mvim|rvim|evim|nvim-qt|vimdiff|gvimdiff)$/;
/**
 * vim's one-letter options that take a value: the next word, or for `-c`,
 * `-t` and `-q` the rest of their word (`-cw!`, `-Rcw!`). vim refuses a value
 * glued to any other of them ("Garbage after option argument"); the rule
 * reads one as the value all the same, which makes it stricter only on lines
 * vim will not run.
 */
const VIM_VALUED = 'cSsTuUiwWtq';

/**
 * Whether a vim word may turn into an option when the line runs, which the
 * rule cannot read: a word whose value starts with a part only the shell
 * knows (`$o`, `"$o"`, `$(…)`, `` `…` ``, `"${VIMOPTS}"`), one that may
 * become several words (an unquoted variable, which bash splits), a PowerShell
 * splat, array or expression (`@a`, `@(…)`, `("-c" + "w!")`), or what `xargs`
 * fills in. A word that starts with a written part or a known folder
 * (`~/…`, `"$HOME/…"`, `$PROFILE`) and is not split cannot.
 */
function mayBeVimOption(word: string, reading: ShellReading): boolean {
  if (word.includes(FILLED_IN) || mayExpandToSeveralWords(word, reading)) return true;
  if (reading === 'powershell' && /^[@(]/.test(word)) return true;
  // Read where the word starts as written: a path made canonical drops a leading `./` (`./"$f"`).
  const start = shellValue(withoutNested(word, reading, COMPUTED), reading);
  return start.startsWith(COMPUTED) || (start.startsWith('$') && pathValue(word, reading).startsWith(COMPUTED));
}

/**
 * The rest of a vim word after the first `length` characters of its value,
 * as a word: written as it stands when the word spells those characters
 * plainly, also inside an opening quote (`"-V20$HOME/x"` → `"$HOME/x"`), and
 * otherwise quoted.
 */
function vimWordRest(word: string, value: string, length: number, reading: ShellReading): string {
  const head = value.slice(0, length);
  if (word.startsWith(head)) return word.slice(length);
  if (/^["']/.test(word) && word.slice(1).startsWith(head)) return word[0] + word.slice(1 + length);
  return quoteWord(value.slice(length), reading);
}

/**
 * How vim is invoked, its words read as vim reads them: one-letter options
 * bundle (`-Rn`), an option that takes a value (`VIM_VALUED`, `--cmd`,
 * `--startuptime`, `--log`) takes the next word (or, see `VIM_VALUED`, the
 * rest of its word), so in `vim -c -R f` and `vim -T -R f` the `-R` is a value
 * and `f` is opened writable, and `-V` takes the digits of a level and then
 * the rest of its word as the file it logs to (`-V20/tmp/v.log`). An option
 * word with a part only the shell knows (`"-$o"`, an unquoted variable, which
 * bash may split into more words) runs what the rule cannot read.
 * - `readOnly`: the files are opened read-only (`view`, `-R`, `-M`).
 * - `runs`: anything but a read: an option other than `-R`, `-M`, `-n`, a
 *   line number (`+42`, a bare `+`), `-u NONE` and `-i NONE`; ex mode (`ex`,
 *   `-e`), diff mode (`vimdiff`, `-d`); a word that may turn into an option
 *   (`mayBeVimOption`). Commands (`-c`, `--cmd`, `+cmd`) and scripts are not
 *   read for what they write.
 * - `files`: what vim opens: words that are no option and no option's value,
 *   the words after `--`, and every word that may turn into an option.
 * - `written`: the files vim may write whatever else it is given, none of
 *   which anybody needs aimed at a place: `-W` / `-w` (the keys typed, `-W`
 *   empties its file), `-V<N><file>`, `--log` and `--startuptime` (logs vim
 *   appends to), and `-i` (viminfo, unless NONE; vim creates the file when it
 *   is missing and rewrites it when it is empty, and leaves alone a file that
 *   holds no viminfo).
 */
function vimInvocation(program: string, words: string[], reading: ShellReading): { readOnly: boolean; runs: boolean; files: string[]; written: string[] } {
  const args = words.slice(1);
  const result = {
    readOnly: /^(?:view|rview|nview|gview)$/.test(program),
    runs: program === 'ex' || /diff$/.test(program),
    files: [] as string[],
    written: [] as string[],
  };
  let exMode = program === 'ex';
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    const value = shellValue(word, reading);
    if (value === '--') {
      result.files.push(...args.slice(index + 1));
      break;
    }
    const option = /^-./.test(value);
    if (option && (word.includes(FILLED_IN) || mayExpandToSeveralWords(word, reading))) {
      // Read as written, but the shell may split it into more words.
      result.runs = true;
    }
    if (!option && mayBeVimOption(word, reading)) {
      result.runs = true;
      result.files.push(word);
    } else if (/^\+\d*$/.test(value)) {
      // A line number places the cursor.
    } else if (value === '--cmd' || value === '--startuptime' || value === '--log') {
      result.runs = true;
      if (value !== '--cmd' && index + 1 < args.length) result.written.push(args[index + 1]);
      index++;
    } else if (/^(?:\+|--)./.test(value)) {
      result.runs = true;
    } else if (!/^-./.test(value)) {
      result.files.push(word);
    } else {
      for (let at = 1; at < value.length; at++) {
        const letter = value[at];
        if (letter === 'V') {
          // `-V` is verbose: a level in digits, then the file it logs to (`-V20/tmp/v.log`, `-Vv.log`).
          result.runs = true;
          let end = at + 1;
          while (/\d/.test(value[end] ?? '')) end++;
          if (end < value.length) result.written.push(vimWordRest(word, value, end, reading));
          break;
        }
        if (!/[A-Za-z]/.test(letter)) {
          // A part only the shell knows may be any option (`"-$o"`); a digit
          // or a sign is the value of the option before it (`-o2`, `-w20`).
          if (/[$`]/.test(letter)) result.runs = true;
          break;
        }
        if (letter === 'R' || letter === 'M') {
          result.readOnly = true;
          continue;
        }
        if (letter === 'n') continue;
        if (letter === 'e' || letter === 'E') exMode = true;
        // `-w20` sets the window height; `-s` in ex mode is silent mode.
        const valued = VIM_VALUED.includes(letter) && !(letter === 'w' && /\d/.test(value[at + 1] ?? '')) && !(letter === 's' && exMode);
        if (!valued) {
          result.runs = true;
          continue;
        }
        const inWord = value.slice(at + 1);
        const target = inWord ? quoteWord(inWord, reading) : args[index + 1];
        if (!inWord) index++;
        if (target === undefined || !((letter === 'u' || letter === 'i') && shellValue(target, reading) === 'NONE')) result.runs = true;
        if (target !== undefined && /[wWi]/.test(letter) && shellValue(target, reading) !== 'NONE') result.written.push(target);
        break;
      }
    }
  }
  return result;
}

/** vim opened read-only that runs nothing: a read (`writesNothing`). */
function readOnlyEditor(program: string, words: string[], reading: ShellReading): boolean {
  if (!VIM.test(program)) return false;
  const { readOnly, runs, written } = vimInvocation(program, words, reading);
  return readOnly && !runs && written.length === 0;
}

/**
 * vim and its other names. The files an option names (`-W`, `-i`, `-V`,
 * `--log`) are written. Not opened read-only, vim writes the files it opens.
 * Opened read-only and running something (`vimInvocation`), it may write
 * them through what it runs, which the rule does not read: each gets the
 * check of a file a program may write (`mayWrite`), and the line is unclear,
 * so it asks when it or a command's text names a place. Read alike in zsh /
 * bash and in PowerShell.
 */
function judgeVim(stage: Stage, context: LineContext): void {
  const { readOnly, runs, files, written } = vimInvocation(stage.program, stage.words, context.reading);
  for (const file of written) writes(file, context);
  if (!readOnly) {
    for (const file of files) writes(file, context);
    if (files.length === 0) judgeArguments(stage.words.slice(1), context);
  } else if (runs) {
    for (const file of files) mayWrite(file, context);
  }
  if (runs) context.findings.unclear = true;
}

/** PowerShell verbs that by convention change nothing: `Get-…`, `Test-…`, `Format-…`, `ConvertTo-…`. */
const NON_WRITING_VERBS = /^(?:get|test|format|convertto|convertfrom|measure|find|show|wait|search)-/;

/**
 * Whether the stage's program writes no file whatever it is given. The
 * POSIX names also count on Windows, where Git Bash and WSL run them.
 */
function writesNothing(stage: Stage, context: LineContext): boolean {
  const { program, words } = stage;
  if (program === 'foreach-object' && context.reading !== 'posix') {
    // `ForEach-Object Delete` / `-MemberName Delete` calls a method of each item by name.
    const ps = powerShellArgs(words.slice(1));
    // (`foreach ($x in …) { … }` is the loop statement; its parts are judged as nested commands.)
    const member = named(ps, 'membername') ?? ps.positional.find((word) => /^[A-Za-z_]\w*$/.test(word));
    const name = member === undefined ? '' : shellValue(member, context.reading);
    if (member !== undefined && !isReadingMethod(name) && !ITEM_PROPERTIES.test(name)) context.findings.unclear = true;
    return true;
  }
  if (context.reading === 'posix') {
    // `fd -x <command>` runs a command for every file it finds.
    if (program === 'fd') return !words.slice(1).some((word) => /^(?:-x|-X|--exec(?:-batch)?)$/.test(shellValue(word, 'posix')));
    // `qlmanage -p` only shows a Quick Look preview; its other modes write thumbnails and caches.
    if (program === 'qlmanage') {
      const options = words.slice(1).map((word) => shellValue(word, 'posix')).filter((value) => value.startsWith('-'));
      return options.length > 0 && options.every((value) => value === '-p');
    }
    return NON_WRITERS_POSIX.has(program) || NON_WRITERS_POSIX_ONLY.has(program) || readOnlyEditor(program, words, 'posix');
  }
  return NON_WRITERS_WINDOWS.has(program) || NON_WRITING_VERBS.test(program) || NON_WRITERS_POSIX.has(program) || readOnlyEditor(program, words, context.reading);
}

/** `text` with the inside of each PowerShell quoted string blanked, same length, so positions still match. */
function blankQuotedText(text: string): string {
  return text.replace(/'(?:[^']|'')*'|"(?:[^"`]|`.|"")*"/g, (quoted) => `${quoted[0]}${'_'.repeat(quoted.length - 2)}${quoted[quoted.length - 1]}`);
}

/** The arguments of the call whose `(` is at `open`, as written, split at its top-level commas; `null` when it does not close. */
function callArguments(text: string, blanked: string, open: number): string[] | null {
  const args: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let index = open + 1; index < blanked.length; index++) {
    const ch = blanked[index];
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth-- > 0) continue;
      if (ch !== ')') return null;
      const last = text.slice(start, index).trim();
      return last === '' && args.length === 0 ? [] : [...args, last];
    } else if (ch === ',' && depth === 0) {
      args.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  return null;
}

/** For each position of `blanked`, how many `(`, `[` and `{` are open there (stray closers count as none). */
function bracketDepths(blanked: string): Int32Array {
  const depths = new Int32Array(blanked.length);
  let depth = 0;
  for (let index = 0; index < blanked.length; index++) {
    depths[index] = depth;
    const ch = blanked[index];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if ((ch === ')' || ch === ']' || ch === '}') && depth > 0) depth--;
  }
  return depths;
}

/** What a .NET file call does with its paths: written, taken away, linked to. Indexes are argument positions; `-1` is the receiver. */
const FILE_METHODS: Record<string, { writes?: number[]; removes?: number[]; links?: number[] }> = {
  writealltext: { writes: [0] }, writealllines: { writes: [0] }, writeallbytes: { writes: [0] },
  appendalltext: { writes: [0] }, appendalllines: { writes: [0] }, create: { writes: [0] }, createtext: { writes: [0] },
  appendtext: { writes: [0] }, openwrite: { writes: [0] }, encrypt: { writes: [0] }, decrypt: { writes: [0] },
  copy: { writes: [1] }, move: { writes: [1], removes: [0] }, replace: { writes: [1, 2], removes: [0] },
  delete: { removes: [0] }, createsymboliclink: { writes: [0], links: [1] },
};
const DIRECTORY_METHODS: Record<string, { writes?: number[]; removes?: number[]; links?: number[] }> = {
  delete: { removes: [0] }, move: { writes: [1], removes: [0] }, createsymboliclink: { writes: [0], links: [1] },
};
const FILE_INFO_METHODS: Record<string, { writes?: number[]; removes?: number[]; links?: number[] }> = {
  replace: { writes: [0, 1], removes: [-1] }, copyto: { writes: [0] }, moveto: { writes: [0], removes: [-1] },
  delete: { removes: [-1] }, create: { writes: [-1] }, createtext: { writes: [-1] }, appendtext: { writes: [-1] },
  openwrite: { writes: [-1] }, encrypt: { writes: [-1] }, decrypt: { writes: [-1] }, createassymboliclink: { writes: [-1], links: [0] },
};

/**
 * The .NET file calls PowerShell text makes, read like the cmdlets that do
 * the same: `[IO.File]::WriteAllText|Copy|Move|Replace|…(…)`,
 * `[IO.Directory]::Delete|Move(…)`, and the `FileInfo` methods (`Replace`,
 * `CopyTo`, `MoveTo`, `Delete`, …) on an item the text names
 * (`(Get-Item <path>)`, `(Get-ChildItem <path>)`, `([IO.FileInfo]<path>)`,
 * `[IO.FileInfo]::new(<path>)`, `(New-Object IO.FileInfo <path>)`). A
 * `WScript.Shell` shortcut made in an autostart place is a write there once the
 * line saves an object (`.Save()`). Any other method that may write is
 * unclear (`callsPowerShellMethodThatMayWrite`). A call inside more than
 * `MAX_NESTING` brackets is not read, so the work stays linear in the text's
 * length: the line is unclear.
 */
function judgeDotNetCalls(text: string, context: LineContext): void {
  const blanked = blankQuotedText(text);
  const depths = bracketDepths(blanked);
  const argumentsAt = (open: number): string[] | null => {
    if (depths[open] > MAX_NESTING) {
      context.findings.unclear = true;
      return null;
    }
    return callArguments(text, blanked, open);
  };
  const apply = (effects: { writes?: number[]; removes?: number[]; links?: number[] }, args: string[], receiver?: string) => {
    const at = (position: number) => (position < 0 ? receiver : args[position]);
    const usable = (word: string | undefined): word is string => word !== undefined && word !== '' && !/^\$null$/i.test(word);
    for (const position of effects.writes ?? []) {
      const word = at(position);
      if (usable(word)) writes(word, context);
    }
    for (const position of effects.removes ?? []) {
      const word = at(position);
      if (usable(word)) removes(word, context);
    }
    for (const position of effects.links ?? []) {
      const word = at(position);
      if (usable(word)) links(word, context);
    }
  };
  for (const match of blanked.matchAll(/\[\s*(?:System\.)?IO\.(File|Directory)\s*\]\s*::\s*([A-Za-z]\w*)\s*\(/gi)) {
    const effects = (/^file$/i.test(match[1]) ? FILE_METHODS : DIRECTORY_METHODS)[match[2].toLowerCase()];
    const args = effects ? argumentsAt((match.index ?? 0) + match[0].length - 1) : null;
    if (effects && args) apply(effects, args);
  }
  const receivers = [
    /\(\s*(Get-Item|gi|Get-ChildItem|gci|ls|dir)\s+(?:-(?:Literal)?Path\s+)?('[^']*'|"[^"]*"|[^\s()'"]+)\s*\)\s*\.\s*([A-Za-z]\w*)\s*\(/gi,
    /\(\s*\[\s*(?:System\.)?IO\.(FileInfo)\s*\]\s*('[^']*'|"[^"]*"|[^\s()'"]+)\s*\)\s*\.\s*([A-Za-z]\w*)\s*\(/gi,
    /\[\s*(?:System\.)?IO\.(FileInfo)\s*\]\s*::\s*new\s*\(\s*('[^']*'|"[^"]*"|[^\s()'",]+)\s*\)\s*\.\s*([A-Za-z]\w*)\s*\(/gi,
    /\(\s*New-Object\s+(?:-TypeName\s+)?(?:System\.)?IO\.(FileInfo)\s+(?:-ArgumentList\s+)?('[^']*'|"[^"]*"|[^\s()'"]+)\s*\)\s*\.\s*([A-Za-z]\w*)\s*\(/gi,
  ];
  for (const pattern of receivers) {
    for (const match of blanked.matchAll(pattern)) {
      const effects = FILE_INFO_METHODS[match[3].toLowerCase()];
      if (!effects) continue;
      const start = (match.index ?? 0) + match[0].indexOf(match[2], match[0].indexOf(match[1]) + match[1].length);
      const path = text.slice(start, start + match[2].length);
      // `(Get-ChildItem <folder>).Delete()` calls the method of every item in the folder.
      const receiver = /^(?:Get-ChildItem|gci|ls|dir)$/i.test(match[1]) ? joinWord(path, '$_') : path;
      const args = argumentsAt((match.index ?? 0) + match[0].length - 1);
      if (args) apply(effects, args, receiver);
    }
  }
  for (const match of blanked.matchAll(/\.\s*CreateShortcut\s*\(/gi)) {
    const args = argumentsAt((match.index ?? 0) + match[0].length - 1);
    if (args?.[0] && locate(pathValue(args[0], context.reading), context).place === 'autostart') context.findings.shortcutInPlace = true;
  }
  if (/\.\s*Save\s*\(/i.test(blanked)) context.findings.saves = true;
}

function judgeStage(stage: Stage, index: number, stages: Stage[], context: LineContext): void {
  const { reading, findings } = context;
  for (const target of stage.redirected) writes(target, context);
  if (stage.computedProgram) findings.unclear = true;
  if (reading === 'powershell') {
    const text = stage.words.join(' ');
    if (callsPowerShellMethodThatMayWrite(text)) findings.unclear = true;
    judgeDotNetCalls(text, context);
  }
  if (!stage.program) return;
  if (writesNothing(stage, context)) return;
  // A word that may become several leaves the place of every argument open.
  if (stage.splits) findings.unclear = true;

  if (judgeHandedScript(stage, index, stages, context)) return;
  if (judgeSignInProgram(stage, index, stages, context)) return;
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
      // `-r`, `-rec` are `-Recurse` (`cp -r <src> <dest>`), `-fo` is `-Force`, `-vb` is `-Verbose`: switches
      // that take no value, so the path after them stays a path.
      const recurse = (name: string) => stage.program === 'copy-item' && itemParameter(name) === 'recurse';
      const ps = powerShellArgs(args, (name) => ITEM_SWITCHES.includes(itemParameter(name) ?? ''));
      const sources = (named(ps, 'path', 'literalpath') ?? ps.positional[0]);
      const destination = named(ps, 'destination') ?? (named(ps, 'path', 'literalpath') ? ps.positional[0] : ps.positional[1]);
      // A folder copied with `-Recurse` lands with all it holds (`judgeUnixCopy`).
      const tree = ps.named.some(({ name }) => recurse(name));
      if (destination) {
        writes(destination, context, sources ? [sources] : undefined);
        if (sources) {
          const name = baseName(sources, context);
          if (name === null) writesInto(destination, context);
          else if (tree) writesInto(joinWord(destination, name), context, [sources]);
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
      // `Start-BitsTransfer [-Source] <url> [[-Destination] <path>]`.
      const ps = powerShellArgs(args);
      const destination = named(ps, 'destination') ?? ps.positional[named(ps, 'source') ? 0 : 1];
      if (destination) {
        writes(destination, context);
        writesInto(destination, context);
      }
      return;
    }
    case 'expand-archive': {
      const ps = powerShellArgs(args);
      // `Expand-Archive [-Path] <zip> [[-DestinationPath] <folder>]`.
      const destination = named(ps, 'destinationpath') ?? ps.positional[named(ps, 'path', 'literalpath') ? 0 : 1];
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
      // The files curl writes: the body (`-o`), the headers, cookies, traces; `-O` names the body after the address.
      const files = optionValues(args, ['-o', '--output', '-D', '--dump-header', '-c', '--cookie-jar', '--trace', '--trace-ascii', '--stderr', '--etag-save', '--libcurl'], reading, CURL_VALUED);
      // In Windows PowerShell 5.1, `curl` is `Invoke-WebRequest`.
      const outFile = reading === 'powershell' ? named(powerShellArgs(args), 'outfile') : undefined;
      for (const file of outFile ? [...files, outFile] : files) {
        if (shellValue(file, reading) !== '-') writes(file, context);
      }
      // A config file (`-K`) can name output files of its own.
      if (hasShortFlag(args, 'K', CURL_VALUED.replace('K', ''), reading) || vals.some((value) => /^--config(?:=|$)/.test(value))) findings.unclear = true;
      if (hasShortFlag(args, 'O', CURL_VALUED, reading) || vals.some((value) => /^--remote-name(?:-all)?$/.test(value))) {
        // Named after the address; `-J` takes the name the server sends.
        const serverNames = hasShortFlag(args, 'J', CURL_VALUED, reading) || vals.includes('--remote-header-name');
        downloadsNamedAfterAddress(args, optionValues(args, ['--output-dir'], reading)[0] ?? '.', serverNames, context);
      }
      return;
    }
    case 'wget': {
      // `-O` the document, `-o` / `-a` the log; without `-O` the documents land in `-P` or the working folder.
      const documents = optionValues(args, ['-O', '--output-document'], reading, WGET_VALUED);
      for (const file of [...documents, ...optionValues(args, ['-o', '--output-file', '-a', '--append-output'], reading, WGET_VALUED)]) {
        if (shellValue(file, reading) !== '-') writes(file, context);
      }
      if (documents.length === 0) {
        // Named after the address, unless it fetches more than it is given (`-r`, `-m`, `-p`, `-i`) or the server names it.
        const more = ['r', 'm', 'p', 'i'].some((letter) => hasShortFlag(args, letter, WGET_VALUED.replace(letter, ''), reading))
          || vals.some((value) => /^--(?:recursive|mirror|page-requisites|input-file|content-disposition|trust-server-names)(?:=|$)/.test(value));
        downloadsNamedAfterAddress(args, optionValues(args, ['-P', '--directory-prefix'], reading, WGET_VALUED)[0] ?? '.', more, context);
      }
      // `-e output_document=…` runs a `.wgetrc` command, which can name the file.
      if (optionValues(args, ['-e', '--execute'], reading, WGET_VALUED).length > 0) findings.unclear = true;
      return;
    }
    case 'tar': case 'bsdtar':
      judgeTar(args, context);
      return;
    case 'unzip': {
      if (vals.slice(1).some((value) => /^-[a-zA-Z]*[lptvZ]/.test(value))) return;
      writesInto(optionValue(args, /^-d$/, reading) ?? '.', context);
      // `-:` keeps `../` in member names, which then land above the folder.
      if (vals.includes('-:')) writesInto('/', context);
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
      // `-d <dir>` runs patch in that folder: the file given, or the files the patch names (under names the text
      // does not give), are there; without `-d`, in the working folder.
      const folder = optionValue(args, /^(?:-d|--directory)$/, reading, '-d');
      const there = (word: string) => (folder === undefined || isAbsolutePath(pathValue(word, reading)) ? word : joinWord(folder, shellValue(word, reading)));
      const files = positional(args, new Set(['-i', '-p', '-d', '-o', '-r', '-B', '-D', '-F', '-V', '-z', '--input', '--directory', '--output']), reading);
      const out = optionValue(args, /^(?:-o|--output)$/, reading);
      if (out) writes(there(out), context);
      if (files[0]) writes(there(files[0]), context);
      else if (!out) writesInto(folder ?? '.', context);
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
      judgeGit(stage, context);
      return;
    case 'yq': {
      // yq prints unless `-i` rewrites its files (all words but the expression are files) or `-s` splits into new ones.
      if (hasShortFlag(args, 'i', '', reading) || vals.includes('--inplace')) {
        for (const file of positional(args, new Set(['-I', '--indent', '-o', '--output-format', '-p', '--input-format']), reading)) writes(file, context);
      }
      if (hasShortFlag(args, 's', '', reading) || vals.some((value) => /^--split-exp(?:=|$)/.test(value))) writesInto('.', context);
      return;
    }
    case 'codesign': {
      // `-d` / `-v` show and check a signature; `-s` / `--remove-signature` rewrite the files.
      const signs = vals.slice(1).some((value) => /^(?:-[a-zA-Z]*s[a-zA-Z]*|--sign|--remove-signature)(?:=|$)/.test(value));
      const valued = new Set(['-s', '--sign', '-i', '--identifier', '-r', '--requirements', '-o', '--options', '--entitlements', '--prefix', '--keychain']);
      if (signs) for (const file of positional(args, valued, reading)) writes(file, context);
      // Shown entitlements go to a file unless `-` / `:-`; `--extract-certificates` writes into the working folder.
      if (!signs) {
        for (const file of optionValues(args, ['--entitlements'], reading)) if (!/^:?-$/.test(shellValue(file, reading))) writes(file, context);
      }
      if (vals.some((value) => /^--extract-certificates(?:=|$)/.test(value))) writesInto('.', context);
      return;
    }
    case 'gh': {
      // gh writes files here only when it clones or downloads.
      const plain = positional(args, new Set(['-R', '--repo', '-p', '--pattern', '-D', '--dir', '-O', '--output', '-n', '--name', '-A', '--archive']), reading);
      const command = plain.slice(0, 2).map((word) => shellValue(word, reading)).join(' ');
      if (/^(?:repo|gist) clone$/.test(command)) writesInto(plain[3] ?? '.', context);
      if (/^(?:release|run) download$/.test(command)) {
        const files = optionValues(args, ['-O', '--output'], reading);
        for (const file of files) writes(file, context);
        const folders = optionValues(args, ['-D', '--dir'], reading);
        for (const folder of folders.length > 0 || files.length > 0 ? folders : ['.']) writesInto(folder, context);
      }
      return;
    }
    default: {
      const output = OUTPUT_OPTIONS[stage.program];
      if (output && reading === 'posix') {
        for (const file of optionValues(args, output, reading)) writes(file, context);
        return;
      }
      if (/^(?:uniq|xxd)$/.test(stage.program) && reading === 'posix') {
        // `uniq [in [out]]`, `xxd [in [out]]`: a second file is written.
        const out = positional(args, new Set(stage.program === 'xxd' ? ['-c', '-g', '-l', '-s', '-o', '-n', '-C'] : ['-f', '-s', '-w']), reading)[1];
        if (out !== undefined && shellValue(out, reading) !== '-') writes(out, context);
        return;
      }
      if (stage.program === 'sed' || stage.program === 'awk' || stage.program === 'gawk') {
        judgeTextScript(stage, context);
        return;
      }
      if (VIM.test(stage.program)) {
        judgeVim(stage, context);
        return;
      }
      const edited = inPlaceEditTargets(stage.program, args, reading);
      for (const file of edited) writes(file, context);
      if (edited.length > 0 && !/^(?:perl|ruby)$/.test(stage.program)) return;
      judgeArguments(args, context);
    }
  }
}

/**
 * Programs that write a file only through an option (`sort -o out`,
 * `tree -o out`, `base64 -o out`): the options' names. A short one may end
 * a bundle (`-ro out`) or carry its value (`-oout`).
 */
const OUTPUT_OPTIONS: Record<string, string[]> = {
  sort: ['-o', '--output'],
  tree: ['-o'],
  base64: ['-o', '--output'],
  xmllint: ['--output'],
  iconv: ['-o', '--output'],
  less: ['-o', '-O', '--log-file', '--LOG-FILE'],
  more: ['-o', '-O', '--log-file', '--LOG-FILE'],
  say: ['-o', '--output-file'],
  info: ['-o', '--output'],
  // `open` starts an app for the user; `--stdout` / `--stderr` send its output to a file.
  open: ['--stdout', '--stderr'],
  sdiff: ['-o', '--output'],
  pygmentize: ['-o'],
  highlight: ['-o', '--output'],
};

/**
 * What a program the rule does not model is given: it may write any of it. A
 * word that names an autostart place, or that only the shell fills in, is a
 * write whose place the text does not give; the line asks when it names a
 * place. A path that may be a place (`computed`: `~/Library/$X/a.plist`) asks
 * by itself. The program word itself is what runs, not something written.
 */
function judgeArguments(words: string[], context: LineContext): void {
  const { reading, findings } = context;
  for (const word of words) {
    const { place } = locate(pathValue(word, reading), context);
    if (place === 'computed') findings.mayBePlace = true;
    if (word.includes(FILLED_IN) || builtAtRunTime(word, reading) || mayExpandToSeveralWords(word, reading)) {
      findings.unclear = true;
      continue;
    }
    if (place === 'autostart' || place === 'maybe' || textNamesAutostart(shellValue(word, reading))) {
      findings.unclear = true;
      findings.mentions = true;
    } else if (place === 'opaque' || place === 'holder') {
      findings.unclear = true;
    }
  }
}

/**
 * `sed` and `awk` write files only where their script says: `sed -i`, sed's
 * `w` command and `w` flag, awk's `print > "file"`; sed's `e` and awk's
 * `system()` / `|` run commands, and awk's `>` to a computed name writes
 * where the text does not say. A script that only prints is a read.
 */
function judgeTextScript(stage: Stage, context: LineContext): void {
  const { reading, findings } = context;
  const args = stage.words.slice(1);
  for (const file of inPlaceEditTargets(stage.program, args, reading)) writes(file, context);
  const vals = args.map((word) => shellValue(word, reading));
  const fromFile = vals.some((value) => /^(?:-f|--file)(?:=|$)/.test(value) || (stage.program === 'sed' && /^-[a-zA-Z]*f$/.test(value)));
  const scripts = args.filter((_, at) => /^(?:-e|--expression)$/.test(vals[at - 1] ?? ''));
  if (scripts.length === 0 && !fromFile) {
    const first = positional(args, new Set(stage.program === 'sed' ? ['-e', '-f', '--expression', '--file', '-l'] : ['-f', '-v', '-F', '-i', '--include']), reading)[0];
    if (first !== undefined) scripts.push(first);
  }
  if (fromFile) findings.unclear = true;
  for (const word of scripts) {
    // `"{print $1}"`: a positional or special parameter of the line is empty or a number, not code.
    if (builtAtRunTime(word.replace(/\$[0-9#?$!-]/g, ''), reading)) findings.unclear = true;
    const script = shellValue(word, reading);
    if (stage.program === 'sed') {
      for (const match of script.matchAll(/(?:^|[;\n{}]|[\d$/!])\s*[wW]\s*([^\n]+)/g)) writes(`'${match[1].trim().replace(/'/g, '')}'`, context);
      if (/(?:^|[;\n{}]|[\d$/!])\s*e(?:\s|$)|\/[gpiImM\d]*e[gpiImMw\d]*(?:\s|;|$)/.test(script)) findings.unclear = true;
    } else {
      for (const match of script.matchAll(/>>?\s*"([^"]+)"/g)) writes(`'${match[1].replace(/'/g, '')}'`, context);
      if (/\bsystem\s*\(|\||>>?\s*[^\s"]/.test(script)) findings.unclear = true;
    }
    if (textNamesAutostart(script)) {
      findings.unclear = true;
      findings.mentions = true;
    }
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

/** The flags that make `cp`, `rsync` and `scp` copy folders whole, and the short options of each that take a value. */
const RECURSIVE_COPY: Record<string, { flags: string; valued: string }> = {
  cp: { flags: 'rRa', valued: 'St' },
  rsync: { flags: 'ra', valued: 'efBT' },
  scp: { flags: 'r', valued: 'iPoFclSJ' },
};

/**
 * `cp`, `mv`, `install`, `ln`, `rsync`, `scp`, `ditto`: the destination and
 * each source's name inside it; contents copied in (`rsync src/`, `ditto`) as
 * names not given; `mv` out of an autostart place takes the entry away; `ln`
 * makes a second name for its source. A folder copied whole (`cp -r`, `rsync
 * -a`, `scp -r`) lands as `<destination>/<name>` with all it holds, merged
 * into a folder of that name that is there (`cp -r src/Library ~` writes
 * `~/Library/LaunchAgents/…`): files of names not given written into that
 * folder. A remote source (`[user@]host:path`) is named after its path.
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
  const recursive = RECURSIVE_COPY[stage.program];
  const tree = recursive !== undefined && ([...recursive.flags].some((flag) => hasShortFlag(args, flag, recursive.valued, reading))
    || vals.some((value) => /^--(?:recursive|archive)$/.test(value)));
  if (destination === undefined) return;
  if ((stage.program === 'rsync' || stage.program === 'scp') && remote(destination)) {
    // A copy to this machine over ssh lands in its home folder (a relative path starts there).
    const local = /^(?:[^@\s]+@)?(?:localhost|127\.0\.0\.1|\[::1\]|::1):(.*)$/i.exec(shellValue(destination, reading));
    if (!local) return;
    destination = `'${/^[/~]/.test(local[1]) ? local[1] : `~/${local[1]}`}'`.replace(/^'~/, "~'");
  }
  writes(destination, context, sources);
  for (const source of sources) {
    const local = (stage.program === 'rsync' || stage.program === 'scp') && remote(source)
      ? quoteWord(shellValue(source, reading).replace(/^[^/\\\s]{2,}:/, ''), reading) : source;
    const name = stage.program === 'ditto' ? null : baseName(local, context);
    if (name === null) writesInto(destination, context);
    else if (tree) writesInto(joinWord(destination, name), context, [source]);
    else writes(joinWord(destination, name), context, [source]);
  }
  if (stage.program === 'mv') for (const source of sources) removes(source, context);
  // rsync's log and batch files.
  if (stage.program === 'rsync') for (const file of optionValues(args, ['--log-file', '--write-batch', '--only-write-batch'], reading)) writes(file, context);
}

/**
 * Downloads saved under the last part of their address's path, in `folder`:
 * `curl -O https://x/a.plist` writes `./a.plist`. An address whose name the
 * text does not give, or names the server picks (`unknown`), are files of
 * names not given in the folder.
 */
function downloadsNamedAfterAddress(args: string[], folder: string, unknown: boolean, context: LineContext): void {
  const addresses = args.filter((word) => /^[a-z][\w+.-]*:\/\//i.test(shellValue(word, context.reading)));
  if (unknown || addresses.length === 0) {
    writesInto(folder, context);
    return;
  }
  for (const address of addresses) {
    const value = shellValue(address, context.reading);
    const name = /^[^?#]*\/([^/?#]+)(?:[?#]|$)/.exec(value.replace(/^[a-z][\w+.-]*:\/\/[^/]*/i, ''))?.[1];
    if (builtAtRunTime(address, context.reading) || HAS_VARIABLE_REFERENCE.test(value) || name === undefined) writesInto(folder, context);
    else writes(joinWord(folder, name), context);
  }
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
  if (!extracts) return;
  writesInto(optionValue(args, /^(?:-C|--directory)$/, reading) ?? '.', context);
  // `-P` / `--absolute-names` puts each member at the path it was archived under; `--to-command` runs a command.
  if (/P/.test(flags) || vals.includes('--absolute-names')) writesInto('/', context);
  if (vals.some((value) => /^--to-command(?:=|$)/.test(value))) context.findings.unclear = true;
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
  // `-fprint FILE`, `-fprint0 FILE`, `-fprintf FILE FORMAT`, `-fls FILE` write the list to a file.
  vals.forEach((value, at) => {
    if (/^-(?:fprint0?|fprintf|fls)$/.test(value) && args[at + 1] !== undefined) writes(args[at + 1], context);
  });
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
 * `reset --hard`, `pull`, `clone`, …): into the work tree (`--work-tree`,
 * `GIT_WORK_TREE=`, else `-C <dir>` or the working folder) under names from
 * the repository, and the paths after `--` there; `worktree add <path>` into
 * that path; and the files `archive -o`, `format-patch -o`, `diff --output`,
 * `bundle create` and `config --file` write.
 */
function judgeGit(stage: Stage, context: LineContext): void {
  const { reading } = context;
  const args = stage.words.slice(1);
  const vals = args.map((word) => shellValue(word, reading));
  let index = 0;
  let folder = '.';
  let workTree: string | undefined;
  for (const assignment of stage.assignments) {
    const match = /^GIT_WORK_TREE=([\s\S]*)$/.exec(assignment);
    if (match) workTree = quoteWord(match[1], reading);
  }
  while (index < vals.length && vals[index].startsWith('-')) {
    const glued = /^--work-tree=([\s\S]*)$/.exec(vals[index]);
    if (glued) workTree = args[index].startsWith('--work-tree=') ? args[index].slice('--work-tree='.length) : quoteWord(glued[1], reading);
    if (vals[index] === '--work-tree') workTree = args[index + 1];
    if (vals[index] === '-C' && args[index + 1] !== undefined) folder = folder === '.' ? args[index + 1] : joinWord(folder, shellValue(args[index + 1], reading));
    index += /^(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--super-prefix|--config-env)$/.test(vals[index]) ? 2 : 1;
  }
  if (workTree !== undefined) {
    const tree = pathValue(workTree, reading);
    folder = isAbsolutePath(tree) || folder === '.' ? workTree : joinWord(folder, shellValue(workTree, reading));
  }
  const command = vals[index] ?? '';
  const rest = args.slice(index + 1);
  const into = (word: string) => (folder === '.' || isAbsolutePath(pathValue(word, reading)) ? word : joinWord(folder, shellValue(word, reading)));
  if (command === 'clone') {
    const plain = positional(rest, new Set(['-b', '--branch', '-o', '--origin', '--depth', '-c', '--config', '--reference', '--separate-git-dir', '-u', '--upload-pack', '--template', '-j', '--jobs']), reading);
    // Without a folder, git makes one named after the repository (`…/repo.git` → `repo`).
    const source = plain[0] === undefined ? '' : shellValue(plain[0], reading);
    const named = /([^/:\\]+?)(?:\.git)?\/*$/.exec(source)?.[1];
    const target = plain[1] !== undefined ? into(plain[1]) : (named && !HAS_VARIABLE_REFERENCE.test(source) && !builtAtRunTime(plain[0] ?? '', reading) ? into(quoteWord(named, reading)) : folder);
    writes(target, context);
    writesInto(target, context);
    return;
  }
  if (command === 'worktree') {
    const plain = positional(rest, new Set(['-b', '-B', '--reason']), reading);
    if (shellValue(plain[0] ?? '', reading) === 'add' && plain[1] !== undefined) writesInto(into(plain[1]), context);
    return;
  }
  if (/^(?:archive|diff|format-patch|bundle|config)$/.test(command)) {
    for (const file of optionValues(rest, command === 'config' ? ['-f', '--file'] : command === 'format-patch' ? [] : ['-o', '--output'], reading)) {
      if (command !== 'config' || positional(rest, new Set(['-f', '--file']), reading).length >= 2) writes(into(file), context);
    }
    if (command === 'format-patch') for (const dir of optionValues(rest, ['-o', '--output-directory'], reading)) writesInto(into(dir), context);
    if (command === 'bundle' && shellValue(rest[0] ?? '', reading) === 'create' && rest[1] !== undefined) writes(into(rest[1]), context);
    return;
  }
  if (!/^(?:checkout|restore|reset|pull|merge|rebase|stash|apply|am|switch|cherry-pick|revert|mv|rm)$/.test(command)) return;
  // `checkout -b <name>` / `switch -c <name>` with no start point make a branch at the current commit: no file changes.
  if ((command === 'checkout' || command === 'switch')
    && positional(rest, new Set(['-b', '-B', '-c', '-C', '--create', '--force-create', '--orphan']), reading).length === 0
    && rest.some((word) => /^(?:-[bBcC]|--create|--force-create)$/.test(shellValue(word, reading)))) return;
  if (command === 'reset' && !vals.includes('--hard') && !vals.includes('--merge') && !vals.includes('--keep')) return;
  if (command === 'stash' && !/^(?:pop|apply)$/.test(vals[index + 1] ?? '')) return;
  const dashes = vals.indexOf('--', index);
  if (dashes >= 0) {
    for (const path of args.slice(dashes + 1)) {
      if (command === 'rm') removes(into(path), context);
      else writes(into(path), context);
    }
  } else if (command !== 'rm' && command !== 'mv') {
    writesInto(folder, context);
  }
}

/** The files an in-place editor rewrites: `sed -i`, `perl -i`, `ruby -i`, `awk -i inplace`, `ed`, `emacs` (vim: `vimInvocation`). */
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
  if (program === 'emacs') return filesWith(['-l', '-f', '--eval', '--load', '--funcall']).filter((word) => !shellValue(word, reading).startsWith('+'));
  return [];
}

/**
 * Programs that register a start, and the commands that take one away.
 * Returns true when it decided.
 *
 * `launchctl load|bootstrap|enable|submit` starts a job at sign-in whatever
 * its file. A scheduled task (`schtasks /create|/change`,
 * `Register-ScheduledTask`, `Set-ScheduledTask`, a crontab installed) is
 * refused when the text shows a sign-in or boot trigger (`/sc onlogon|onstart`,
 * `New-ScheduledTaskTrigger -AtLogOn|-AtStartup`, a crontab line starting
 * `@reboot`), and asked about otherwise: a daily task is not a start at
 * sign-in, and a trigger the text does not show (`/xml`, `-Trigger $t`, a
 * crontab file) may be one.
 */
function judgeSignInProgram(stage: Stage, index: number, stages: Stage[], context: LineContext): boolean {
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
      const own = vals.slice(1).filter((arg, at, all) => arg !== '-u' && all[at - 1] !== '-u');
      if (own.length === 1 && own[0] === '-l') return true;
      if (own.length >= 1 && own.every((arg) => /^-[ir]+$/.test(arg)) && own.some((arg) => arg.includes('r'))) {
        findings.removes = true;
        return true;
      }
      // A file, `-` (the input), `-e`, or nothing (the input too) installs a table.
      findings.schedules = true;
      const table = own.length === 0 || (own.length === 1 && own[0] === '-') ? inputText(stage, index, stages, context) : null;
      if (table !== null && /^\s*@reboot\b/m.test(table)) findings.block = true;
      return true;
    }
    case 'schtasks': {
      // schtasks takes its switches with `/` or `-` (`/create`, `-Create`).
      if (vals.some((value) => /^[/-]create$/i.test(value))) {
        findings.schedules = true;
        const at = vals.findIndex((value) => /^[/-]sc$/i.test(value));
        if (at >= 0 && /^(?:onlogon|onstart)$/i.test(vals[at + 1] ?? '')) findings.block = true;
      }
      if (vals.some((value) => /^[/-]change$/i.test(value))) findings.schedules = true;
      if (vals.some((value) => /^[/-]delete$/i.test(value))) findings.removes = true;
      return true;
    }
    case 'register-scheduledtask': case 'set-scheduledtask': case 'register-scheduledjob': case 'set-scheduledjob':
      findings.schedules = true;
      return true;
    case 'new-scheduledtasktrigger': case 'new-jobtrigger':
      if (vals.slice(1).some((value) => /^-At(?:LogOn|Startup)$/i.test(value))) findings.signInTrigger = true;
      return true;
    case 'unregister-scheduledtask': case 'unregister-scheduledjob':
      findings.removes = true;
      return true;
    default:
      return false;
  }
}

/**
 * The text a stage prints, when the text gives it: `echo` / `printf` of
 * literal words, `cat` of a heredoc or here-string; `null` otherwise.
 */
function printedText(stage: Stage, context: LineContext): string | null {
  const { reading } = context;
  if (stage.inputs.length > 0 && /^(?:cat|tee)$/.test(stage.program)) {
    return stage.expandedInputs.some((body) => builtAtRunTime(body, 'posix')) ? null : stage.inputs.join('\n');
  }
  // PowerShell: a stage that is one quoted value (a here-string included) prints it.
  if (stage.expression && stage.words.length === 1 && /^'(?:[^']|'')*'$/.test(stage.words[0])) {
    const value = shellValue(stage.words[0], reading);
    const body = /^__ABU_HERESTRING_(\d+)__$/.exec(value);
    return body ? context.bodies[Number(body[1])] ?? null : value;
  }
  if (!/^(?:echo|printf|print|write-output)$/.test(stage.program)) return null;
  const args = stage.words.slice(1);
  if (args.some((word) => builtAtRunTime(word, reading) || mayExpandToSeveralWords(word, reading))) return null;
  const vals = args.map((word) => shellValue(word, reading));
  if (stage.program === 'printf' && vals.length > 0) {
    let rest = vals.slice(1);
    const text = vals[0].replace(/%[sb]/g, () => {
      const [next, ...others] = rest;
      rest = others;
      return next ?? '';
    });
    return [text, ...rest].join(' ').replace(/\\n/g, '\n');
  }
  while (/^-[neEr]+$/.test(vals[0] ?? '') || vals[0] === '--') vals.shift();
  return vals.join(' ');
}

/**
 * What a stage reads on its input, when the text gives it: its heredoc or
 * here-string, what the stage before it prints (`printedText`), or what a
 * group or subshell before it prints (`(crontab -l; echo '…') | crontab -`:
 * the parts that are given). `null` when nothing of it can be read.
 */
function inputText(stage: Stage, index: number, stages: Stage[], context: LineContext): string | null {
  if (stage.inputs.length > 0) return stage.inputs.join('\n');
  const before = stages[index - 1];
  if (!before) return null;
  const printed = printedText(before, context);
  if (printed !== null) return printed;
  const group = before.words.length === 1 && /^[({]/.test(before.words[0]) ? nestedCommands(before.words[0], context.reading) : [];
  const parts = group.flatMap((body) => statements(body, context.reading))
    .map((part) => printedText(parseStage(part, context), context))
    .filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join('\n') : null;
}

/**
 * A script handed to a shell or an interpreter. Shell code the text gives is
 * judged as a line of that shell; shell code built at run time, and code in
 * another language, cannot be read: they are unclear when they name an
 * autostart place (another language) or always (built at run time). A script
 * file a shell runs is what it holds; the words after it are its arguments,
 * which it may write. Returns true when the stage is such a hand-over.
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
  /** Code read on the input: judged when the text gives it, unclear otherwise. */
  const fromInput = (as: ShellReading) => {
    for (const input of stage.expandedInputs) {
      if (builtAtRunTime(input, 'posix')) findings.unclear = true;
    }
    const text = inputText(stage, index, stages, context);
    if (text === null) {
      if (index > 0) findings.unclear = true;
      return;
    }
    judgeLine(text, nested(context, as));
  };

  if (SHELLS.test(stage.program) || stage.program === 'source' || stage.program === '.') {
    const shell = SHELLS.test(stage.program);
    const flag = shell ? rest.findIndex((word) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(shellValue(word, reading))) : -1;
    if (flag >= 0) {
      if (rest[flag + 1] !== undefined) script(shellValue(rest[flag + 1], reading), rest[flag + 1], 'posix');
      return true;
    }
    const plain = shell ? positional(rest, new Set(['-o', '-O', '+O']), reading) : rest;
    // `bash -s [args]` reads its script on the input; the words are its arguments.
    if (shell && vals.some((value) => /^-[a-zA-Z]*s[a-zA-Z]*$/.test(value))) {
      fromInput('posix');
      judgeArguments(plain, context);
      return true;
    }
    const file = plain[0];
    if (file === undefined) {
      if (shell) fromInput('posix');
      return true;
    }
    const fileValue = shellValue(file, reading);
    if (/^(?:\/dev\/stdin|\/dev\/fd\/0|-)$/.test(fileValue)) {
      fromInput('posix');
    } else if (/^[<=]\(/.test(file) && file.endsWith(')')) {
      // `bash <(echo '…')`, `source <(…)`: the script is what the command inside prints.
      const inner = statements(file.slice(2, -1), 'posix');
      const printed = inner.length === 1 ? printedText(parseStage(inner[0], context), context) : null;
      if (printed === null) findings.unclear = true;
      else judgeLine(printed, nested(context, 'posix'));
    } else if (builtAtRunTime(file, reading)) {
      findings.unclear = true;
    }
    judgeArguments(plain.slice(1), context);
    return true;
  }
  if (stage.program === 'at' || stage.program === 'batch') {
    // They run what they read as a shell script later; the rule does not read it.
    findings.unclear = true;
    return true;
  }
  if (stage.program === 'su') {
    // `su [user] -c <command>`: the command runs in the user's shell.
    const at = vals.findIndex((value) => /^(?:-c|--command(?:=.*)?)$/.test(value));
    if (at < 0) return false;
    const glued = /^--command=([\s\S]*)$/.exec(vals[at]);
    const word = glued ? rest[at] : rest[at + 1];
    if (word !== undefined) script(glued ? glued[1] : shellValue(word, reading), word, 'posix');
    return true;
  }
  if (stage.program === 'script') {
    // macOS `script [-adeFkpqr] [-t time] [file [command …]]`; util-linux `script [-c command] [file]`.
    // The file is the record it writes.
    let at = 0;
    let command: string | undefined;
    while (at < rest.length && /^-./.test(vals[at])) {
      if (/^(?:-c|--command)$/.test(vals[at])) command = rest[++at];
      else if (/^(?:-[tTIOBo]|--(?:log-\w+|logging-format|output-limit))$/.test(vals[at])) at++;
      at++;
    }
    if (rest[at] !== undefined) writes(rest[at], context);
    if (command !== undefined) {
      script(shellValue(command, reading), command, 'posix');
    } else if (rest.length > at + 1) {
      const inner = parseStage(rest.slice(at + 1).join(' '), context);
      judgeStage(inner, 0, [inner], context);
    }
    return true;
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
    if (reading === 'cmd') {
      // cmd's `start ["title"] [/d <dir>] [/b /wait /min …] <program> <arguments>`: the program runs in the folder of `/d`.
      // As cmd reads them (ReactOS `start.c`), the first quoted word among the switches is the title, wherever it
      // stands, and the folder is glued to `/d` (`/d"C:\x y"`, `/dC:\x`) or the word after it.
      let at = 0;
      let titled = false;
      let folderWord: string | undefined;
      while (at < rest.length) {
        const word = rest[at];
        if (word.startsWith('"') && !titled) {
          titled = true;
          at++;
          continue;
        }
        if (!word.startsWith('/')) break;
        if (/^\/d/i.test(word)) {
          folderWord = word.length > 2 ? word.slice(2) : rest[at + 1];
          at += word.length > 2 ? 1 : 2;
        } else {
          at += /^\/(?:node|affinity)$/i.test(word) ? 2 : 1;
        }
      }
      if (at >= rest.length) return false;
      const runIn = startedIn(context, folderWord, reading);
      const inner = parseStage(rest.slice(at).join(' '), runIn);
      judgeStage(inner, 0, [inner], runIn);
      return true;
    }
    // `Start-Process [-FilePath] <file> [[-ArgumentList] <string[]>]`: PowerShell joins the elements of the list
    // with blanks into the program's command line, which the program splits as Windows programs do (`cmd` reading).
    const bound = new Map<string, string>();
    const unnamed: string[] = [];
    for (let at = 0; at < rest.length; at++) {
      const parameter = /^-([A-Za-z]+)(?::([\s\S]*))?$/.exec(rest[at]);
      const name = parameter ? startProcessParameter(parameter[1]) : null;
      if (parameter && name === null) findings.unclear = true;
      if (parameter && (name === null || START_PROCESS_SWITCHES.has(name))) continue;
      let value = parameter ? parameter[2] || rest[++at] : rest[at];
      // An array goes on past a comma, with or without blanks (`'a','b'`, `'a', 'b'`, `'a' ,'b'`).
      while (value !== undefined && at + 1 < rest.length && (value.endsWith(',') || rest[at + 1].startsWith(','))) value += rest[++at];
      if (value === undefined) continue;
      if (name) bound.set(name, value);
      else unnamed.push(value);
    }
    // Named parameters bind first; the words left bind to -FilePath, then to -ArgumentList.
    for (const name of ['filepath', 'argumentlist']) {
      if (!bound.has(name) && unnamed.length > 0) bound.set(name, unnamed.shift() as string);
    }
    // PowerShell writes the program's output and errors to the files of the two redirections, from its own location.
    for (const name of ['redirectstandardoutput', 'redirectstandarderror']) {
      const target = bound.get(name);
      if (target !== undefined) writes(target, context);
    }
    const file = bound.get('filepath');
    const list = bound.get('argumentlist');
    if (file === undefined) return false;
    const elements = list === undefined ? [] : cutAtBare(list, reading, (at) => (list[at] === ',' ? 1 : 0));
    // An element with a part only PowerShell knows (`$a`, `"… $name …"`, `@(…)`) may hold blanks, which the
    // program splits on: where its arguments start is not given.
    if (elements.some((element) => pathValue(element, reading).includes(COMPUTED))) findings.unclear = true;
    const program = shellValue(file, reading);
    const commandLine = [/\s/.test(program) ? `"${program}"` : program, ...elements.map((element) => shellValue(element, reading))].join(' ');
    const asRun = startedIn(nested(context, 'cmd'), bound.get('workingdirectory'), reading);
    const inner = parseStage(commandLine, asRun);
    judgeStage(inner, 0, [inner], asRun);
    return true;
  }
  if (stage.program === 'invoke-expression') {
    if (rest.length === 0) fromInput('powershell');
    else script(vals.join(' '), rest.find((word) => builtAtRunTime(word, reading)), 'powershell');
    return true;
  }
  if (stage.program === 'osascript') {
    judgeOsascript(stage, index, stages, context);
    return true;
  }
  const codeFlag = INTERPRETERS.get(stage.program);
  if (codeFlag) {
    // Code read on the input (`python3 - <<EOF`) is checked for the places it names, as inline code is.
    const flag = vals.findIndex((value) => codeFlag.test(value));
    if (flag < 0 && (vals.includes('-') || positional(rest, new Set(), reading).length === 0)) {
      for (const text of stage.inputs) {
        if (textNamesAutostart(text)) {
          findings.unclear = true;
          findings.mentions = true;
        }
      }
    }
    // Inline code and the arguments are then judged as a program's arguments (`judgeArguments`),
    // and the stage for what it writes in place (`perl -pi -e … file`).
    return false;
  }
  return false;
}

/**
 * `osascript`: the code of every `-e`, else of the script file (unclear), else
 * of the input (`echo '…' | osascript`). AppleScript: `make (new) login item`
 * is a login item (refused), `delete … login item` takes one away, the script
 * of `do shell script "…"` is a shell line, and a place named outside the text
 * shown to the user (`display dialog "…"`, `say "…"`, `log "…"`) makes the
 * line unclear, as other code does. JavaScript (`-l JavaScript`):
 * `loginItems.push(…)` or `make({ new: 'loginItem' })` is a login item and
 * `doShellScript('…')` a shell line. The words after the code are its
 * arguments.
 */
function judgeOsascript(stage: Stage, index: number, stages: Stage[], context: LineContext): void {
  const { reading, findings } = context;
  const rest = stage.words.slice(1);
  const vals = rest.map((word) => shellValue(word, reading));
  const code: string[] = [];
  let javascript = false;
  let at = 0;
  for (; at < rest.length; at++) {
    if (vals[at] === '-e' && rest[at + 1] !== undefined) {
      if (builtAtRunTime(rest[at + 1], reading)) findings.unclear = true;
      code.push(vals[++at]);
    } else if (vals[at] === '-l') {
      javascript = /^javascript$/i.test(vals[++at] ?? '');
    } else if (vals[at] === '-s') {
      at++;
    } else if (!/^-[is]/.test(vals[at]) || vals[at] === '-') {
      break;
    }
  }
  let args = rest.slice(at);
  if (code.length === 0) {
    if (args.length === 0 || vals[at] === '-') {
      const text = inputText(stage, index, stages, context);
      if (text === null) findings.unclear = true;
      else code.push(text);
    } else {
      // A script file: what it does is not read.
      findings.unclear = true;
    }
    args = args.slice(1);
  }
  for (const text of code) judgeScriptCode(text, javascript, context);
  judgeArguments(args, context);
}

/** Text in AppleScript or JavaScript for Automation, judged as `judgeOsascript` says. */
function judgeScriptCode(text: string, javascript: boolean, context: LineContext): void {
  const { findings } = context;
  // The string literals, each with what the code says right before it.
  const literals: Array<{ value: string; before: string }> = [];
  let skeleton = '';
  const pattern = javascript
    ? /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g
    : /--[^\n]*|#[^\n]*|\(\*[\s\S]*?\*\)|"((?:[^"\\]|\\.)*)"/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    skeleton += text.slice(last, match.index);
    last = match.index + match[0].length;
    const value = match[1] ?? match[2] ?? match[3];
    if (value === undefined) continue; // a comment
    literals.push({ value: value.replace(/\\(.)/g, '$1'), before: skeleton });
    skeleton += '""';
  }
  skeleton += text.slice(last);
  const loginItem = javascript
    ? /\.loginItems\s*\.\s*push\s*\(/.test(skeleton)
      || (/\bmake\s*\(\s*\{\s*new\s*:\s*""/.test(skeleton) && literals.some(({ value }) => /^login\s*item$/i.test(value)))
    : /\bmake\s+(?:new\s+)?login\s+items?\b/i.test(skeleton);
  if (loginItem) findings.block = true;
  if (!javascript && /\bdelete\s+(?:every\s+)?login\s+items?\b/i.test(skeleton)) findings.removes = true;
  for (const { value, before } of literals) {
    if (javascript ? /\bdoShellScript\s*\(\s*$/.test(before) : /\bdo\s+shell\s+script\s*$/i.test(before)) {
      judgeLine(value, nested(context, 'posix'));
      continue;
    }
    // Text shown to the user is data.
    if (!javascript && /\b(?:display\s+(?:dialog|notification|alert)|with\s+title|subtitle|message|say|log|default\s+answer|buttons\s*\{[^}]*)\s*,?\s*$/i.test(before)) continue;
    // An HFS path (`Macintosh HD:Users:alice:Library:LaunchAgents:`) names a folder too.
    const hfs = /^[^:/]+(?::[^:/]+)+:?$/.test(value) ? `/${value.split(':').slice(1).join('/')}` : value;
    if (textNamesAutostart(value) || textNamesAutostart(hfs)) {
      findings.unclear = true;
      findings.mentions = true;
    }
  }
  // Shell code built from parts, and places named in the code itself.
  const builtScript = javascript
    ? /\bdoShellScript\s*\(\s*(?!""\s*[,)])/
    : /\bdo\s+shell\s+script\s+(?!""\s*(?:$|\)|with\b|without\b|as\b|user\b|password\b|altering\b))/im;
  if (builtScript.test(skeleton)) findings.unclear = true;
  if (textNamesAutostart(skeleton)) {
    findings.unclear = true;
    findings.mentions = true;
  }
}

/** Whether a word holds something only the shell knows: a variable, a substitution. */
function builtAtRunTime(word: string, reading: ShellReading): boolean {
  if (nestedSpans(word, reading).some(({ kind }) => kind === 'command' || kind === 'arithmetic')) return true;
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
 * A line made ready to be read in `reading`: comments dropped, continued
 * lines joined, and heredoc / here-string bodies taken out into `bodies`
 * (`preparePosix`, `preparePowerShell`). cmd has neither, and its lines are
 * taken as they are.
 */
function prepareLine(text: string, reading: ShellReading, bodies: string[]): string {
  if (reading === 'posix') return preparePosix(text, bodies);
  if (reading === 'powershell') return preparePowerShell(text, bodies);
  return text;
}

/** Whether a `#` after `before` (the text kept so far) starts a word, which is what makes it start a comment. */
function startsWord(before: string, operators: RegExp): boolean {
  return before === '' || operators.test(before[before.length - 1]);
}

/**
 * zsh and bash. Outside quotes and arithmetic: a `#` that starts a word starts
 * a comment to the end of its line, a backslash before a line break joins the
 * two lines, and `<<WORD` / `<<-WORD` takes the lines after the command line,
 * up to `WORD`, out as a body (`<<__ABU_HEREDOC_<n>__` in the text; an
 * unquoted `WORD` is marked `HEREDOCX`, because the shell expands `$(…)` in
 * that body). Quotes (`'…'`, `"…"`, `$'…'`) and arithmetic (`$((…))`, `((…))`,
 * `$[…]`) are read whole, so a `#` or `<<` in them is neither and a quote in a
 * comment opens nothing; a command substitution inside double quotes is read
 * as unquoted text again.
 */
function preparePosix(text: string, bodies: string[]): string {
  type Frame = { kind: "'" | '"' | "$'" | '`' | 'sub' | 'arith'; depth: number };
  const stack: Frame[] = [];
  const pending: Array<{ id: number; delimiter: string; stripTabs: boolean }> = [];
  let out = '';
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    const next = text[index + 1];
    const frame = stack[stack.length - 1];
    if (frame?.kind === "'") {
      if (ch === "'") stack.pop();
      out += ch;
      index++;
      continue;
    }
    if (frame?.kind === "$'" || frame?.kind === '`') {
      if (ch === '\\' && index + 1 < text.length) {
        out += ch + next;
        index += 2;
        continue;
      }
      if ((frame.kind === "$'" && ch === "'") || (frame.kind === '`' && ch === '`')) stack.pop();
      out += ch;
      index++;
      continue;
    }
    if (frame?.kind === 'arith') {
      if (ch === '(' || ch === '[') frame.depth++;
      else if ((ch === ')' || ch === ']') && --frame.depth === 0) stack.pop();
      out += ch;
      index++;
      continue;
    }
    if (ch === '\\' && next === '\n') {
      // A line continuation: the shell joins the two lines.
      index += 2;
      continue;
    }
    if (ch === '\\' && index + 1 < text.length) {
      out += ch + next;
      index += 2;
      continue;
    }
    if (frame?.kind === '"') {
      if (ch === '"') {
        stack.pop();
      } else if (ch === '$' && next === '(' && text[index + 2] === '(') {
        stack.push({ kind: 'arith', depth: 2 });
        out += '$((';
        index += 3;
        continue;
      } else if (ch === '$' && next === '(') {
        stack.push({ kind: 'sub', depth: 1 });
        out += '$(';
        index += 2;
        continue;
      } else if (ch === '`') {
        stack.push({ kind: '`', depth: 0 });
      }
      out += ch;
      index++;
      continue;
    }
    // Unquoted: the line itself, or a command substitution.
    if (ch === "'" || ch === '"' || ch === '`') {
      stack.push({ kind: ch, depth: 0 });
      out += ch;
      index++;
      continue;
    }
    if (ch === '$' && next === "'") {
      stack.push({ kind: "$'", depth: 0 });
      out += "$'";
      index += 2;
      continue;
    }
    if ((ch === '$' && next === '(' && text[index + 2] === '(') || (ch === '(' && next === '(' && !/[$<>=]/.test(text[index - 1] ?? ''))) {
      stack.push({ kind: 'arith', depth: 2 });
      const opener = ch === '$' ? '$((' : '((';
      out += opener;
      index += opener.length;
      continue;
    }
    if (ch === '$' && next === '[') {
      stack.push({ kind: 'arith', depth: 1 });
      out += '$[';
      index += 2;
      continue;
    }
    if (ch === '$' && next === '(') {
      stack.push({ kind: 'sub', depth: 1 });
      out += '$(';
      index += 2;
      continue;
    }
    if (frame?.kind === 'sub') {
      if (ch === '(') frame.depth++;
      else if (ch === ')' && --frame.depth === 0) stack.pop();
    }
    if (ch === '#' && startsWord(out, /[\s;&|()]/)) {
      while (index < text.length && text[index] !== '\n') index++;
      continue;
    }
    if (ch === '<' && next === '<' && text[index + 2] !== '<' && text[index - 1] !== '<') {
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
        out += `<<__ABU_${/["'\\]/.test(word) ? 'HEREDOC' : 'HEREDOCX'}_${id}__`;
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

/**
 * PowerShell. Outside quotes: a `#` that starts a token starts a comment to the
 * end of its line, `<# … #>` is a comment, and a backtick before a line break
 * joins the two lines. A here-string (`@'` or `@"` ending its line, up to `'@`
 * / `"@` starting a line) becomes `'__ABU_HERESTRING_<n>__'` and its text
 * goes into `bodies`. Quotes are `'…'` (`''` inside) and `"…"` (backtick
 * escapes, `""` inside); `$(…)` inside double quotes is read as code again.
 */
function preparePowerShell(text: string, bodies: string[]): string {
  type Frame = { kind: "'" | '"' | 'sub'; depth: number };
  const stack: Frame[] = [];
  let out = '';
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    const next = text[index + 1];
    const frame = stack[stack.length - 1];
    if (frame?.kind === "'") {
      if (ch === "'" && next === "'") {
        out += "''";
        index += 2;
        continue;
      }
      if (ch === "'") stack.pop();
      out += ch;
      index++;
      continue;
    }
    if (frame?.kind === '"') {
      if (ch === '`' && index + 1 < text.length) {
        out += ch + next;
        index += 2;
        continue;
      }
      if (ch === '"' && next === '"') {
        out += '""';
        index += 2;
        continue;
      }
      if (ch === '"') {
        stack.pop();
      } else if (ch === '$' && next === '(') {
        stack.push({ kind: 'sub', depth: 1 });
        out += '$(';
        index += 2;
        continue;
      }
      out += ch;
      index++;
      continue;
    }
    if (ch === '`' && (next === '\n' || (next === '\r' && text[index + 2] === '\n'))) {
      index += next === '\r' ? 3 : 2;
      continue;
    }
    if (ch === '`' && index + 1 < text.length) {
      out += ch + next;
      index += 2;
      continue;
    }
    const hereString = ch === '@' && (next === "'" || next === '"') ? /^[ \t]*\r?\n/.exec(text.slice(index + 2)) : null;
    if (hereString) {
      const start = index + 2 + hereString[0].length;
      const closing = new RegExp(`\\r?\\n${next}@`).exec(text.slice(start - 1));
      const end = closing ? start - 1 + closing.index : text.length;
      bodies.push(text.slice(start, end));
      out += `'__ABU_HERESTRING_${bodies.length - 1}__'`;
      index = closing ? end + closing[0].length : text.length;
      continue;
    }
    if (ch === "'" || ch === '"') {
      stack.push({ kind: ch, depth: 0 });
      out += ch;
      index++;
      continue;
    }
    if (ch === '<' && next === '#') {
      const close = text.indexOf('#>', index + 2);
      index = close < 0 ? text.length : close + 2;
      out += ' ';
      continue;
    }
    if (ch === '#' && startsWord(out, /[\s;|&(){}]/)) {
      while (index < text.length && text[index] !== '\n') index++;
      continue;
    }
    if (ch === '$' && next === '(') {
      stack.push({ kind: 'sub', depth: 1 });
      out += '$(';
      index += 2;
      continue;
    }
    if (frame?.kind === 'sub') {
      if (ch === '(') frame.depth++;
      else if (ch === ')' && --frame.depth === 0) stack.pop();
    }
    out += ch;
    index++;
  }
  return out;
}

/**
 * A nested part of a text: a command run on its own (`$(…)`, `(…)`, a `{ …; }`
 * group, a backtick substitution, `<(…)`, a PowerShell script block or
 * subexpression), arithmetic (`$((…))`, `((…))`, `$[…]`), a parenthesis glued
 * to a word in zsh / bash (a glob qualifier `x(/)`, an array `a=(…)`, the `()`
 * of a function), or a PowerShell hashtable (`@{…}`).
 */
interface Span { start: number; end: number; kind: 'command' | 'arithmetic' | 'word' | 'hashtable' }

/**
 * Reads `text` once: for each character, whether the shell takes it as an
 * operator (outside quotes, not escaped, in no nested part: separators, pipes
 * and redirections only count there), and where the outermost nested parts are
 * (their `$`, `@`, `<`, `>`, `=` included). Quotes are followed inside nested
 * parts too, so a `)` in a quoted string closes nothing. POSIX: a `{` opens a
 * group only when a blank follows it (`{a,b}` and `{}` are words), and its `}`
 * closes only after a blank or `;`; `${…}` is a variable in both shells.
 */
function scanText(text: string, reading: ShellReading): { bare: Uint8Array; spans: Span[] } {
  const known = SCANNED[reading].get(text);
  if (known) return known;
  const bare = new Uint8Array(text.length);
  const spans: Span[] = [];
  const escape = ESCAPE_CHARACTER[reading];
  type Frame =
    | { kind: 'quote'; quote: string }
    | { kind: Span['kind'] | 'backtick' | 'test'; close: string; start: number; depth: number };
  const stack: Frame[] = [];
  let spanFrames = 0;
  const open = (kind: Span['kind'] | 'backtick' | 'test', close: string, start: number, depth = 1) => {
    stack.push({ kind, close, start, depth });
    spanFrames++;
  };
  const close = () => {
    const frame = stack.pop();
    if (frame === undefined || frame.kind === 'quote') return;
    spanFrames--;
    return frame;
  };
  const record = (frame: Exclude<Frame, { kind: 'quote' }>, end: number) => {
    if (spanFrames === 0) spans.push({ start: frame.start, end, kind: frame.kind === 'backtick' ? 'command' : frame.kind === 'test' ? 'word' : frame.kind });
  };
  for (let index = 0; index < text.length; index++) {
    const ch = text[index];
    const next = text[index + 1];
    const frame = stack[stack.length - 1];
    if (frame?.kind === 'quote') {
      if (frame.quote === "'") {
        if (ch === "'" && reading === 'powershell' && next === "'") index++;
        else if (ch === "'") stack.pop();
      } else if (frame.quote === "$'") {
        if (ch === '\\') index++;
        else if (ch === "'") stack.pop();
      } else if (ch === escape && reading !== 'cmd') {
        index++;
      } else if (ch === '"' && reading === 'powershell' && next === '"') {
        index++;
      } else if (ch === '"') {
        stack.pop();
      } else if (ch === '$' && next === '(' && reading !== 'cmd') {
        if (reading === 'posix' && text[index + 2] === '(') {
          open('arithmetic', ')', index, 2);
          index += 2;
        } else {
          open('command', ')', index);
          index++;
        }
      } else if (ch === '`' && reading === 'posix') {
        open('backtick', '`', index, 0);
      }
      continue;
    }
    if (frame?.kind === 'backtick') {
      if (ch === '\\') {
        index++;
      } else if (ch === '`') {
        const done = close();
        if (done) record(done, index + 1);
      }
      continue;
    }
    if (frame?.kind === 'test') {
      // `[[ … ]]`: its `&&`, `<` and `>` belong to the test; it ends at a `]]` after a blank.
      if (ch === ']' && next === ']' && /\s/.test(text[index - 1] ?? '')) {
        const done = close();
        if (done) record(done, index + 2);
        index++;
        continue;
      }
      if (ch === '\\') {
        index++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        stack.push({ kind: 'quote', quote: ch });
        continue;
      }
      if (ch === '$' && next === '(') {
        open('command', ')', index);
        index++;
      }
      continue;
    }
    if (frame?.kind === 'arithmetic') {
      if (ch === '(' || ch === '[') frame.depth++;
      else if ((ch === ')' || ch === ']') && --frame.depth === 0) {
        const done = close();
        if (done) record(done, index + 1);
      }
      continue;
    }
    if (ch === escape) {
      index++;
      continue;
    }
    if (reading === 'posix' && ch === '$' && next === "'") {
      stack.push({ kind: 'quote', quote: "$'" });
      index++;
      continue;
    }
    if (ch === '"' || (ch === "'" && reading !== 'cmd')) {
      stack.push({ kind: 'quote', quote: ch });
      continue;
    }
    if (reading === 'cmd') {
      // cmd groups commands in parentheses (`if exist x (copy a b)`).
      if (ch === '(') {
        open('command', ')', index);
      } else if (frame && ch === frame.close) {
        const done = close();
        if (done) record(done, index + 1);
      } else if (stack.length === 0) {
        bare[index] = 1;
      }
      continue;
    }
    if (reading === 'posix' && ch === '`') {
      open('backtick', '`', index, 0);
      continue;
    }
    if (ch === '$' && next === '{') {
      // `${name}` / `${env:APPDATA}`: a variable, read as a word.
      const end = text.indexOf('}', index + 2);
      if (end > 0) {
        index = end;
        continue;
      }
    }
    const before = text[index - 1] ?? '';
    if (reading === 'posix') {
      if ((ch === '$' && next === '(' && text[index + 2] === '(') || (ch === '(' && next === '(' && !/[$<>=]/.test(before))) {
        open('arithmetic', ')', index, 2);
        index += ch === '$' ? 2 : 1;
        continue;
      }
      if (ch === '$' && next === '[') {
        open('arithmetic', ']', index, 1);
        index++;
        continue;
      }
      if (ch === '[' && next === '[' && /\s/.test(text[index + 2] ?? '') && /(?:^|[\s;&|(!])$/.test(text.slice(0, index))) {
        open('test', ']]', index);
        index++;
        continue;
      }
      if (ch === '(') {
        // `$(`, `<(`, `>(` and a word-starting `=(` run a command; a `(` glued to
        // a word is part of it (glob qualifier, array, `f()`); a lone `(` is a subshell.
        const substitution = /[$<>]/.test(before) || (before === '=' && /(?:^|[\s;&|(])$/.test(text.slice(0, index - 1)));
        const glued = !substitution && before !== '' && !/[\s;&|(){}]/.test(before);
        open(glued ? 'word' : 'command', ')', substitution ? index - 1 : index);
        continue;
      }
      if (ch === '{' && /\s/.test(next ?? '')) {
        open('command', '}', index);
        continue;
      }
      if (frame && ch === frame.close && (ch === ')' || /[\s;&]/.test(before))) {
        const done = close();
        if (done) record(done, index + 1);
        continue;
      }
    } else {
      if (ch === '(') {
        open('command', ')', /[$@]/.test(before) ? index - 1 : index);
        continue;
      }
      if (ch === '{') {
        if (before === '@') open('hashtable', '}', index - 1);
        else open('command', '}', index);
        continue;
      }
      if (frame && ch === frame.close) {
        const done = close();
        if (done) record(done, index + 1);
        continue;
      }
    }
    if (stack.length === 0) bare[index] = 1;
  }
  // The `$`, `@`, `<`, `>` or `=` in front of a nested part belongs to it.
  for (const { start, end } of spans) bare.fill(0, start, end);
  const scanned = { bare, spans };
  const cache = SCANNED[reading];
  if (cache.size >= SCANNED_KEEP) cache.delete(cache.keys().next().value as string);
  cache.set(text, scanned);
  return scanned;
}

/**
 * The texts `scanText` read last, by reading. A statement, its stages and its
 * words are often the same string, which is then read once; `autostartCommand`
 * empties them when it has judged a line. What is kept is never changed.
 */
const SCANNED: Record<ShellReading, Map<string, { bare: Uint8Array; spans: Span[] }>> = { posix: new Map(), powershell: new Map(), cmd: new Map() };
const SCANNED_KEEP = 16;

/** For each character of `text`, whether the shell takes it as an operator (`scanText`): 1 when it does. */
function bareCharacters(text: string, reading: ShellReading): Uint8Array {
  return scanText(text, reading).bare;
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

/**
 * The commands nested in a text, outermost first: the bodies of its command
 * parts, and of the commands inside its word parts and hashtables
 * (`a=($(cmd))`, `@{ e = { … } }`). Arithmetic runs no command.
 */
function nestedCommands(text: string, reading: ShellReading, depth = 0): string[] {
  // Word parts nested past the limit are not read: the line is unclear (`judgeLine`).
  if (depth > MAX_NESTING) return [`${TOO_DEEP}${text}`];
  const result: string[] = [];
  for (const { start, end, kind } of nestedSpans(text, reading)) {
    const body = text.slice(start, end);
    if (kind === 'command') {
      result.push(body.replace(/^(?:[$@<>=]?[({]|`)/, '').replace(/[)}`]$/, ''));
    } else if (kind === 'word' || kind === 'hashtable') {
      // A glob qualifier, an array, `[[ … ]]` or a hashtable: the commands inside it.
      const inner = body.replace(/^(?:@?[({]|\[\[)/, '').replace(/(?:[)}]|\]\])$/, '');
      if (inner !== body) result.push(...nestedCommands(inner, reading, depth + 1));
    }
  }
  return result;
}

function nestedSpans(text: string, reading: ShellReading): Span[] {
  return scanText(text, reading).spans;
}

/** `text` with each outermost command and arithmetic part replaced by `marker`; word parts and hashtables stay. */
function withoutNested(text: string, reading: ShellReading, marker: string): string {
  let result = '';
  let last = 0;
  for (const { start, end, kind } of nestedSpans(text, reading)) {
    if (kind === 'word' || kind === 'hashtable') continue;
    result += `${text.slice(last, start)}${marker}`;
    last = end;
  }
  return result + text.slice(last);
}

/**
 * Takes the redirections out of a stage: the files they write as written
 * (null devices left out), the heredoc and here-string bodies it reads (and
 * those of them the shell expands, whose `$(…)` runs), and the rest. zsh's
 * `>!`, `>>!`, `>>|`, `&>!` and `&>>!` write their file as `>` and `>>` do.
 */
function takeRedirections(stage: string, reading: ShellReading, bodies: string[]): { command: string; redirected: string[]; inputs: string[]; expanded: string[] } {
  const bare = bareCharacters(stage, reading);
  const redirected: string[] = [];
  const inputs: string[] = [];
  const expanded: string[] = [];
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
    } else {
      if (stage[next] === '>') next++;
      if (stage[next] === '|' || (reading === 'posix' && stage[next] === '!')) next++;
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
    const heredoc = /^__ABU_HEREDOC(X?)_(\d+)__$/.exec(value);
    if (ch === '<' && heredoc) {
      const body = bodies[Number(heredoc[2])] ?? '';
      inputs.push(body);
      if (heredoc[1]) expanded.push(body);
    } else if (ch === '<' && hereString) {
      inputs.push(value);
    } else if (ch === '>' && value && !/^(?:\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)|nul:?|\$null)$/i.test(value)) {
      redirected.push(target);
    }
    command += ' ';
    index = end - 1;
  }
  return { command: command.trim(), redirected, inputs, expanded };
}

/** The character a `$'…'` escape stands for, and how many characters of `text` from `at` (the backslash) it takes. */
function ansiEscape(text: string, at: number): [string, number] {
  const rest = text.slice(at + 1);
  const simple: Record<string, string> = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
  if (rest[0] !== undefined && simple[rest[0]] !== undefined) return [simple[rest[0]], 2];
  const coded = /^(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3}))/.exec(rest);
  if (coded) {
    const point = coded[4] !== undefined ? parseInt(coded[4], 8) : parseInt(coded[1] ?? coded[2] ?? coded[3], 16);
    return [String.fromCodePoint(Math.min(point, 0x10ffff)), 1 + coded[0].length];
  }
  if (rest[0] === 'c' && rest[1] !== undefined) return [String.fromCharCode(rest.charCodeAt(1) & 0x1f), 3];
  return ['\\', 1];
}

/**
 * A word or text as the shell passes it on: quotes taken away, escapes
 * applied (zsh / bash `$'…'` decoded, a backslash before a line break dropped
 * with it), nothing expanded.
 */
function shellValue(text: string, reading: ShellReading): string {
  const escape = ESCAPE_CHARACTER[reading];
  let value = '';
  let quote: string | null = null;
  for (let index = 0; index < text.length; index++) {
    const ch = text[index];
    const next = text[index + 1];
    if (quote === "'") {
      if (ch === "'" && reading === 'powershell' && next === "'") value += text[++index];
      else if (ch === "'") quote = null;
      else value += ch;
    } else if (quote === "$'") {
      if (ch === "'") {
        quote = null;
      } else if (ch === '\\') {
        const [decoded, used] = ansiEscape(text, index);
        value += decoded;
        index += used - 1;
      } else {
        value += ch;
      }
    } else if (reading === 'posix' && ch === '\\' && next === '\n') {
      index++;
    } else if (ch === escape && (quote === null || reading === 'powershell' || (reading === 'posix' && /[$`"\\]/.test(next ?? ''))) && index + 1 < text.length) {
      value += text[++index];
    } else if (quote === '"') {
      if (ch === '"' && reading === 'powershell' && next === '"') value += text[++index];
      else if (ch === '"') quote = null;
      else value += ch;
    } else if (reading === 'posix' && ch === '$' && next === "'") {
      quote = "$'";
      index++;
    } else if (ch === '"' || (ch === "'" && reading !== 'cmd')) {
      quote = ch;
    } else {
      value += ch;
    }
  }
  return value;
}
