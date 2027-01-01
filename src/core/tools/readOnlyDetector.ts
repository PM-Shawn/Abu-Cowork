/**
 * Read-Only Command Detector
 *
 * Identifies shell commands that only read data and have no side effects.
 * Used for:
 * - Concurrency safety: read-only commands can run in parallel
 * - UI hints: show "safe command" badge in confirmation dialogs
 *
 * IMPORTANT: This module is purely informational — it does NOT bypass the
 * existing confirmation flow. Even if a command is classified as read-only,
 * the user's permission mode determines whether confirmation is shown.
 */

import { isWindows } from '../../utils/platform';

/**
 * Unix/macOS commands that only read data.
 * Each regex matches the command at the START of a pipeline segment.
 */
const UNIX_READ_ONLY: RegExp[] = [
  // File/directory inspection
  /^ls\b/, /^cat\b/, /^head\b/, /^tail\b/, /^wc\b/, /^file\b/,
  /^stat\b/, /^du\b/, /^df\b/, /^md5\b/, /^shasum\b/, /^sha256sum\b/,
  /^xxd\b/, /^hexdump\b/, /^strings\b/, /^readlink\b/,

  // Search
  /^grep\b/, /^egrep\b/, /^fgrep\b/, /^rg\b/, /^ag\b/, /^fd\b/,
  /^find\b(?!.*-delete)(?!.*-exec\s+rm)/,

  // System info. `where`, `set` and `export` end with `(?![\w-])`, not `\b`:
  // PowerShell names a cmdlet `Verb-Noun`, and on dev `\b` let `set` match
  // `Set-ItemProperty`, `Set-ExecutionPolicy` and `Set-Acl` (the `i` pattern
  // below), and `export` a lower-case `export-csv`. `Set-Content` and
  // `Export-Csv` were never read-only: a write indicator and the case.
  /^which\b/, /^where(?![\w-])/, /^type\b/, /^echo\b/, /^printf\b/, /^pwd\b/,
  /^date\b/, /^whoami\b/, /^id\b/, /^uname\b/, /^hostname\b/, /^uptime\b/,
  /^sw_vers\b/, /^arch\b/, /^sysctl\b/,

  // Environment
  /^env\b/, /^printenv\b/, /^set(?![\w-])/, /^export(?![\w-])/,
  /^locale\b/, /^ulimit\b/,

  // Process inspection
  /^ps\b/, /^top\s+-l\s+1\b/, /^pgrep\b/, /^lsof\b/,

  // Network inspection (read-only)
  /^dig\b/, /^nslookup\b/, /^host\b/, /^ping\s+-c\b/, /^traceroute\b/,
  /^ifconfig\b/, /^ip\s+(addr|route|link)\b/, /^netstat\b/, /^ss\b/,

  // Version checks
  /^node\s+(-v|--version)\b/, /^npm\s+(-v|--version)\b/,
  /^python3?\s+(-V|--version)\b/, /^java\s+(-version|--version)\b/,
  /^go\s+version\b/, /^rustc\s+--version\b/, /^cargo\s+--version\b/,
  /^ruby\s+(-v|--version)\b/, /^php\s+(-v|--version)\b/,
  /^git\s+--version\b/, /^gcc\s+--version\b/,

  // Git read-only
  /^git\s+(status|log|diff|show|branch|tag|remote|rev-parse|describe|shortlog|blame|ls-files|ls-tree|cat-file|rev-list|name-rev)\b/,

  // npm/yarn read-only
  /^npm\s+(list|ls|outdated|view|info|search|pack\s+--dry-run|audit|config\s+(list|get)|why|explain)\b/,
  /^yarn\s+(list|outdated|info|why)\b/,

  // Text processing (pure functions, no side effects)
  /^sort\b/, /^uniq\b/, /^cut\b/, /^tr\b/, /^awk\b/, /^sed\s+-n\b/,
  /^column\b/, /^paste\b/, /^comm\b/, /^diff\b/, /^cmp\b/,
  /^jq\b/, /^yq\b/, /^xmllint\b/,

  // Pager/viewer
  /^less\b/, /^more\b/, /^bat\b/,

  // Tree view
  /^tree\b/, /^exa\b/, /^eza\b/,

  // Disk/system info
  /^diskutil\s+(list|info)\b/, /^system_profiler\b/,
  /^defaults\s+read\b/,
];

/**
 * Windows/PowerShell commands that only read data.
 */
const WIN_READ_ONLY: RegExp[] = [
  /^dir\b/i, /^type\b/i, /^where(?![\w-])/i, /^echo\b/i,
  /^hostname\b/i, /^ipconfig\b/i, /^whoami\b/i,
  /^systeminfo\b/i, /^findstr\b/i, /^tree\b/i,
  /^more\b/i, /^fc\b/i, /^ver\b/i, /^path\b/i,
  /^tasklist\b/i, /^set(?![\w-])/i, /^cls\b/i,
  // `Set-Location` and `Where-Object` were read-only through `set` / `where`
  // above and stay so; a script block in them is judged by `powerShellCodeReadOnly`.
  /^Set-Location\b/i, /^Where-Object\b/i,
  /^Get-Content\b/i, /^Get-ChildItem\b/i, /^Get-Item\b/i,
  /^Get-Process\b/i, /^Get-Service\b/i, /^Get-Date\b/i,
  /^Get-Location\b/i, /^Get-Command\b/i, /^Get-Help\b/i,
  /^Get-Module\b/i, /^Get-Package\b/i,
  /^Select-String\b/i, /^Measure-Object\b/i,
  /^Test-Path\b/i, /^Test-Connection\b/i,
  /^Format-List\b/i, /^Format-Table\b/i,
];

/**
 * Patterns that indicate write/side-effect operations within a command segment.
 * If ANY of these match, the segment is NOT read-only.
 */
const WRITE_INDICATORS: RegExp[] = [
  // Output redirection (but not stderr-to-stdout 2>&1)
  /(?<![2&])>\s*[^&]/, // > file (but not 2>&1)
  />>/,                 // >> file (append)

  // Destructive commands embedded
  /\brm\s/, /\brmdir\s/, /\bdel\s/i, /\bmkdir\s/, /\btouch\s/,
  /\bmv\s/, /\bcp\s/, /\bchmod\s/, /\bchown\s/,
  /\bsudo\s/, /\bkill\s/, /\bpkill\s/, /\bkillall\s/,
  /\btee\s/, // tee writes to file
  /\b(?:Set|Add|Clear)-Content\b/i,
  /\b(?:New|Remove|Copy|Move)-Item\b/i,
  /\bOut-File\b/i,

  // Package management (write operations)
  /\bnpm\s+install\b/, /\bnpm\s+uninstall\b/, /\bnpm\s+update\b/,
  /\bpip\s+install\b/, /\bpip\s+uninstall\b/,
  /\bbrew\s+install\b/, /\bbrew\s+uninstall\b/,

  // Git write operations
  /\bgit\s+(push|commit|merge|rebase|reset|checkout|stash|cherry-pick|revert|pull|fetch|clone|init|add)\b/,
];

/**
 * Split a compound command into individual segments.
 * Handles: &&, ||, ;, | (pipe), and a single shell background separator `&`.
 *
 * Note: Pipes are tricky — `grep foo | sort` is read-only, but
 * `grep foo | tee output.txt` is not. We check each segment individually.
 */
function splitCommandSegments(command: string): string[] {
  // A single `&` is a command boundary too. Do not split fd redirects such as
  // `2>&1`, `<&3`, or `&>file`; those are handled by the redirect checks.
  // This is not a full parser, but covers common cases
  return command
    .split(/\s*(?:&&|\|\||;|\||(?<![&<>])&(?![&>]))\s*/)
    .map(s => s.trim())
    .filter(s => s.length > 0);
}

/**
 * .NET methods that only read or compute: the `Get…`, `Read…`, `To…`, `Is…`
 * and `Has…` families, string and path methods, `Exists`, date arithmetic
 * (`AddDays`, …), `ExpandEnvironmentVariables`, `ChangeExtension`, and
 * `CreateShortcut`, which only loads a shortcut until `.Save()` writes it.
 * `OpenSubKey` with one argument opens a registry key for reading (a second
 * argument `$true` opens it for writing). `Replace` is not here: it is a read
 * on a string and a write on a file (`[IO.File]::Replace`, `FileInfo.Replace`),
 * see `replacesText`.
 */
const READING_METHODS = /^(?:(?:Get|Read|To|Is|Has)\w*|Contains|StartsWith|EndsWith|Equals|CompareTo|Combine|Join|Split|Trim(?:Start|End)?|Substring|(?:Last)?IndexOf(?:Any)?|Pad(?:Left|Right)|Format|(?:Try)?Parse(?:Exact)?|Where|ForEach|Normalize|Match(?:es)?|Exists|ExpandEnvironmentVariables|ChangeExtension|OpenRead|CreateShortcut|Add(?:Ticks|Milliseconds|Seconds|Minutes|Hours|Days|Months|Years))$/i;

/** Members that hold or return a string, so a `.Replace(…)` on them replaces text. */
const STRING_PROPERTIES = /\.(?:Name|FullName|BaseName|Extension|DirectoryName|PSChildName|PSPath|PSParentPath|Path|Line|Value|Filename|ProcessName|Definition|Source)\s*$/i;
const STRING_METHODS = /^(?:ToString|Trim(?:Start|End)?|To(?:Lower|Upper)(?:Invariant)?|Substring|Replace|Pad(?:Left|Right)|Normalize|Format|Join|Combine|Get(?:FileName(?:WithoutExtension)?|Extension|DirectoryName|FullPath|TempPath|FolderPath|EnvironmentVariable)|ChangeExtension|ReadAllText|ExpandEnvironmentVariables)$/i;
/** Commands whose output is text: a `( … )` of one of them is a string (or strings). */
const STRING_COMMANDS = /^(?:Get-Content|gc|cat|type|Join-Path|Split-Path|Convert-Path)\b/i;

/**
 * Whether the `Replace` call that follows `before` replaces text: a static
 * `[regex]::Replace`, or an instance call on a string (a quoted literal,
 * `$env:X`, `$HOME`, `$PROFILE`, a member that holds a string such as
 * `$_.Name` or `.FullName`, a string method's result such as `.Trim()`, or a
 * `( … )` of literals or of `Get-Content` / `Join-Path` / `Split-Path`). Any
 * other receiver may be a file (`[IO.File]::Replace`, `(Get-Item x).Replace`,
 * `$_.Replace` after `Get-ChildItem`). `before` has its quoted text blanked.
 */
function replacesText(before: string, separator: string, depth = 0): boolean {
  const text = before.trimEnd();
  if (separator === '::') return /\[\s*(?:System\.)?(?:Text\.RegularExpressions\.)?Regex\s*\]\s*$/i.test(text);
  if (/(?:""|'')$/.test(text) || /\$(?:env:\w+|HOME|PROFILE|PSScriptRoot|PSCommandPath)$/i.test(text) || STRING_PROPERTIES.test(text)) return true;
  if (!text.endsWith(')') || depth > 8) return false;
  let open = text.length - 1;
  for (let level = 0; open >= 0; open--) {
    if (text[open] === ')') level++;
    else if (text[open] === '(' && --level === 0) break;
  }
  if (open < 0) return false;
  const head = text.slice(0, open);
  const call = /(\.|::)\s*([A-Za-z_]\w*)\s*$/.exec(head);
  if (call) {
    if (!STRING_METHODS.test(call[2])) return false;
    // A string method returns a string; `Replace` only when it replaced text itself.
    return !/^Replace$/i.test(call[2]) || replacesText(head.slice(0, call.index), call[1], depth + 1);
  }
  const inner = text.slice(open + 1, -1).trim();
  return /^(?:(?:""|'')(?:\s*\+\s*(?:""|''))*|\[string\][\s\S]*)$/i.test(inner) || STRING_COMMANDS.test(inner);
}

/** Whether a .NET method of that name only reads or computes (`READING_METHODS`). */
export function isReadingMethod(name: string): boolean {
  return READING_METHODS.test(name);
}

/**
 * Whether PowerShell text calls a .NET method that may change something
 * (`$k.SetValue(…)`, `[IO.File]::WriteAllText(…)`, `$s.Save()`): any method
 * outside `READING_METHODS`, `OpenSubKey` with more than one argument, and
 * `Replace` on anything but text (`replacesText`). Quoted text is not code.
 * The one rule for a method call, read by `isReadOnlyCommand` and by the
 * autostart rule (`autostartCommand.ts`).
 */
export function callsPowerShellMethodThatMayWrite(command: string): boolean {
  const text = command.replace(/'[^']*'|"(?:[^"`]|`.)*"/g, '""');
  for (const match of text.matchAll(/(\.|::)([A-Za-z_]\w*)\s*\(/g)) {
    const name = match[2];
    if (/^Replace$/i.test(name)) {
      // The receiver is read from the text right before the call (a longer one is not read: it may be a file).
      if (replacesText(text.slice(Math.max(0, match.index - 4096), match.index), match[1])) continue;
      return true;
    }
    if (READING_METHODS.test(name)) continue;
    if (/^OpenSubKey$/i.test(name)) {
      // One argument: no comma at the top level of the call.
      let depth = 0;
      let comma = false;
      for (let index = match.index + match[0].length; index < text.length; index++) {
        const ch = text[index];
        if (ch === '(') depth++;
        else if (ch === ')' && depth-- === 0) break;
        else if (ch === ',' && depth === 0) comma = true;
      }
      if (!comma) continue;
    }
    return true;
  }
  return false;
}

/** Script blocks and subexpressions nested deeper than this make a command not read-only (`powerShellCodeReadOnly`). */
const MAX_CODE_DEPTH = 16;

/** Cmdlets that only compute a path; they are read-only inside a subexpression, as a whole command they are not on the list. */
const PATH_CMDLETS = /^(?:Join|Split|Resolve|Convert)-Path\b/i;

/**
 * PowerShell code inside a command line: a method call that may change
 * something (`callsPowerShellMethodThatMayWrite`) can do anything, so a
 * command with one is not read-only. A script block or subexpression
 * (`{ … }`, `( … )`) counts as read-only only when it assigns nothing (`$x =
 * …`, a hashtable's `key = …`) and every command in it is read-only itself or
 * computes a path: `{ $_.Name -like '*.txt' }`, `{ $_.Name.EndsWith('.log') }`,
 * `(Get-Date).AddDays(-30)`, `(Join-Path $env:USERPROFILE x)` and
 * `(Get-ChildItem)` are, `{ Stop-Computer }` is not.
 */
function powerShellCodeReadOnly(command: string, nesting: number): boolean {
  // Blocks nested past this are not read, so the command does not count as read-only.
  if (nesting > MAX_CODE_DEPTH) return false;
  const text = command.replace(/'[^']*'|"(?:[^"`]|`.)*"/g, '""');
  if (callsPowerShellMethodThatMayWrite(text)) return false;
  let depth = 0;
  let start = -1;
  for (let index = 0; index < text.length; index++) {
    const ch = text[index];
    if (ch === '{' || ch === '(') {
      if (depth === 0) start = index + 1;
      depth++;
    } else if ((ch === '}' || ch === ')') && depth > 0 && --depth === 0) {
      const body = text.slice(start, index);
      if (/(?<![=!<>-])=(?!=)/.test(body)) return false;
      for (const statement of body.split(/[;|\n]/)) {
        const first = statement.trim();
        // An expression (`$_.Name -gt 1`, `'text'`, `42`) runs no command of its own.
        if (first === '' || /^[$'"\d([@!-]/.test(first)) {
          if (!powerShellCodeReadOnly(first, nesting + 1)) return false;
        } else if (!readOnlyAt(first, nesting + 1) && !(PATH_CMDLETS.test(first) && powerShellCodeReadOnly(first, nesting + 1))) {
          return false;
        }
      }
    }
  }
  return true;
}

/**
 * Check if a command string is read-only (no side effects).
 *
 * Analyzes the full command including pipes, chains, and subshells.
 * Returns true only if ALL segments are recognized read-only commands
 * and no write indicators are present.
 */
export function isReadOnlyCommand(command: string): boolean {
  return readOnlyAt(command, 0);
}

/** `isReadOnlyCommand` for a command found `depth` blocks deep in another. */
function readOnlyAt(command: string, depth: number): boolean {
  if (!command || !command.trim()) return true; // empty command is "safe"

  const trimmed = command.trim();

  if (isWindows() && !powerShellCodeReadOnly(trimmed, depth)) return false;

  // Quick check: if the entire command has write indicators, bail immediately
  for (const indicator of WRITE_INDICATORS) {
    if (indicator.test(trimmed)) return false;
  }

  // Check for subshell / command substitution — be conservative
  if (/\$\(/.test(trimmed) || /`[^`]+`/.test(trimmed)) {
    return false;
  }

  // Split into segments and check each one
  const segments = splitCommandSegments(trimmed);
  if (segments.length === 0) return true;

  const readOnlyPatterns = isWindows()
    ? [...UNIX_READ_ONLY, ...WIN_READ_ONLY]
    : UNIX_READ_ONLY;

  for (const segment of segments) {
    // Check if this segment matches a known read-only pattern
    const isKnownReadOnly = readOnlyPatterns.some(p => p.test(segment));
    if (!isKnownReadOnly) return false;
  }

  return true;
}
