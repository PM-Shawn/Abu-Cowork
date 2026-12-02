/**
 * Electron main-side command-execution host — port of the Tauri
 * `run_shell_command` / `run_argv_command` / `get_env_vars` commands
 * (src-tauri/src/lib.rs) PLUS the macOS Seatbelt (sandbox-exec) integration
 * that wraps every sandboxed invocation (src-tauri/src/sandbox.rs).
 *
 * These three commands are the agent's core command-execution path — used by
 * ~15 frontend call sites (commandTools.ts, fileTools.ts, toolHelpers.ts,
 * skill/preprocessor.ts, mcp/client.ts, computerTools.ts). The Tauri version
 * wraps EVERY command in a macOS seatbelt sandbox via `sandbox-exec` (a macOS
 * SYSTEM binary — no native dep needed) unless the caller explicitly passes
 * `sandboxEnabled: false`. A naive child_process port would silently run
 * agent commands UNCONFINED — this file exists specifically to not do that.
 *
 * Argument-name contract (verified against actual frontend call sites, not
 * the Rust parameter names): Tauri's `invoke()` auto-converts camelCase JS
 * keys to the snake_case Rust parameter names (e.g. `allowPrivateNetworks` ->
 * `allow_private_networks`); Electron's raw IPC does no such conversion. So
 * this dispatcher reads the CAMELCASE keys the frontend actually sends
 * (`sandboxEnabled`, `extraWritablePaths`, `networkIsolation`) — matching,
 * byte for byte, what reaches the Rust side today. Two call sites
 * (skill/preprocessor.ts, skill/skillHooks.ts) pass `sandbox`/
 * `extra_writable_paths` (wrong casing / not a real param name) — those keys
 * don't match on the Tauri side either (silently ignored, falling back to
 * defaults), so reading only the camelCase names here reproduces the exact
 * same (accidental) behavior rather than "fixing" a pre-existing quirk.
 *
 * Wired from electron/tauriHost.cjs via commandDispatch(app, cmd, args) —
 * see the wiring comment there for the dispatch-order slot.
 */
'use strict';

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { ownedChildProcesses } = require('./ownedChildProcesses.cjs');
const { resourceRoot, REPO_ROOT } = require('./appEnv.cjs');
const {
  resolveBundledProgram,
  runtimeLayout,
  withBundledRuntimeEnv,
} = require('./runtimeResolver.cjs');
const { runtimeState } = require('./runtimeObservability.cjs');

// ── Seatbelt (SBPL) profile generation ──

/**
 * Sensitive paths under $HOME that should never be readable by a sandboxed
 * command: the credential locations of `sensitivePaths.json`, the same list
 * the TS path checks and the preview server read. Shell rc files and
 * `.gitconfig` stay out (`startupConfigs`): commands read them. The frozen
 * Rust sandbox (sandbox.rs) keeps its own older copy.
 *
 * `SENSITIVE_READ_EXCEPTIONS` are the folders of that file that stay readable
 * inside a closed location (the files received in WeChat for Mac).
 */
const { credentialPaths, readExceptions, readExceptionRegexSource } = require('./sensitivePaths.cjs');
const SENSITIVE_READ_PATHS = credentialPaths('darwin');
const SENSITIVE_READ_EXCEPTIONS = readExceptions('darwin');

/**
 * The macOS places a program starts from at sign-in (`autostartPlaces.json`,
 * the list the tool checks and the command rule read): no write there is
 * allowed, whatever the working folder or a write grant covers.
 */
const AUTOSTART_PLACES = require('../src/core/tools/autostartPlaces.json');

/** The autostart places of `homeDir` and the system-wide macOS ones, as absolute paths. */
function autostartWriteDenyPaths(homeDir) {
  const home = String(homeDir || '').replace(/\/+$/, '');
  const inHome = home ? [...AUTOSTART_PLACES.homeMac, ...AUTOSTART_PLACES.loginScripts].map((place) => `${home}/${place}`) : [];
  return [...inHome, ...AUTOSTART_PLACES.system.filter((place) => place.startsWith('/'))];
}

/** Escape special characters in path strings for SBPL (matches sandbox.rs's escape_sbpl_path). */
function escapeSbplPath(p) {
  return p.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function resolveTemporaryDirectory() {
  const configured = os.tmpdir();
  if (!path.isAbsolute(configured)) throw new Error('Temporary directory must be an absolute path');
  const directory = fs.realpathSync.native(configured);
  if (!fs.statSync(directory).isDirectory()) throw new Error('Temporary path must be a directory');
  const homeDirectory = fs.realpathSync.native(os.homedir());
  const contains = (parent, candidate) => {
    const relative = path.relative(parent, candidate);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  };
  const sensitive = SENSITIVE_READ_PATHS.flatMap(relative => {
    const filename = path.join(homeDirectory, relative);
    return fs.existsSync(filename) ? [filename, fs.realpathSync.native(filename)] : [filename];
  });
  if (contains(directory, homeDirectory) || sensitive.some(filename => contains(directory, filename) || contains(filename, directory))) {
    throw new Error('Temporary directory overlaps a protected location');
  }
  return directory;
}

/** Whether `candidate` is `parent` or lies inside it, compared without case as the macOS disk does. */
function pathContains(parent, candidate) {
  const relative = path.relative(parent.toLowerCase(), candidate.toLowerCase());
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** The path with its links resolved, or null when it does not exist (it is then compared as written). */
function realPathIfPresent(p) {
  try {
    return fs.realpathSync.native(p);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw error;
  }
}

/**
 * The places besides the temporary folders a command may write: the working
 * directory and the writable paths it was given, less any that is the home
 * folder or a folder above it, as written or with links resolved. A grant of
 * home keeps `read` only (`pathSafety.ts` `dropWriteFromHomeGrant`); the
 * working directory and the workspace are home when the user picked `~` as the
 * workspace, and a command must not write all of home where `write_file` asks
 * folder by folder. The folders granted inside home stay writable.
 */
function writableRoots(cwd, extraWritablePaths, homeDir) {
  const homes = [path.resolve(homeDir), realPathIfPresent(homeDir)].filter(Boolean);
  return [cwd, ...(extraWritablePaths || [])].filter(Boolean).filter((root) => {
    const forms = [path.resolve(root), realPathIfPresent(root)].filter(Boolean);
    return !forms.some((form) => homes.some((home) => pathContains(form, home)));
  });
}

/**
 * Generate a Seatbelt Profile Language (SBPL) configuration string.
 * Uses a `(deny default)` base with explicit allowed paths, including the
 * host's configured temporary directory after canonical path validation.
 *
 * @param {string | null | undefined} cwd
 * @param {string[]} extraWritablePaths
 * @param {string} homeDir
 * @param {number | undefined} networkProxyPort
 */
function generateSeatbeltProfile(cwd, extraWritablePaths, homeDir, networkProxyPort) {
  let profile = '';

  // ── Base: deny everything by default ──
  profile += '(version 1)\n';
  profile += '(deny default)\n\n';

  // ── Process operations ──
  profile += ';; Process operations\n';
  profile += '(allow process*)\n';
  // Shell sandbox protects file paths, but an Apple Event asks another
  // unsandboxed app to perform the mutation. Deny the system AppleScript
  // interpreter at the kernel policy boundary so shell wrappers, variables,
  // eval, and nested interpreters cannot bypass the renderer preflight.
  profile += '(deny process-exec (literal "/usr/bin/osascript"))\n';
  profile += '(allow signal)\n\n';

  // ── Mach IPC ──
  profile += ';; Mach IPC (required by most macOS programs)\n';
  profile += '(allow mach*)\n\n';
  // Apple Events let a sandboxed command ask another application to mutate
  // data on its behalf. Keep that channel closed even if an alternate script
  // interpreter or a renamed executable avoids the path-specific deny above.
  profile += '(deny appleevent-send)\n\n';

  // ── System info ──
  profile += ';; System info queries\n';
  profile += '(allow sysctl*)\n\n';

  // ── POSIX IPC ──
  profile += ';; POSIX IPC (pipes, shared memory, semaphores)\n';
  profile += '(allow ipc-posix*)\n';
  profile += '(allow ipc-sysv*)\n\n';

  // ── Pseudo-TTY ──
  profile += ';; Terminal operations\n';
  profile += '(allow pseudo-tty)\n\n';

  // ── Network ──
  if (networkProxyPort != null) {
    profile += ';; Network: isolated — only localhost allowed (proxy)\n';
    profile += '(deny network-outbound)\n';
    profile += '(allow network-outbound (remote ip "localhost:*"))\n';
    profile += '(allow network-inbound)\n';
    profile += '(allow system-socket)\n\n';
  } else {
    profile += ';; Network: unrestricted\n';
    profile += '(allow network*)\n\n';
  }

  // ── File reads: broadly allow, then deny sensitive paths ──
  profile += ';; File reads: allow most, deny sensitive paths\n';
  profile += '(allow file-read*)\n';
  // Prevent copying the denied interpreter to a writable path and executing
  // it under another name.
  profile += '(deny file-read* (literal "/usr/bin/osascript"))\n';
  for (const sensitive of SENSITIVE_READ_PATHS) {
    const fullPath = `${homeDir}/${sensitive}`;
    const escaped = escapeSbplPath(fullPath);
    profile += `(deny file-read* (subpath "${escaped}"))\n`;
    // A later rule wins in SBPL: the readable folder inside this location is
    // allowed right after the location is denied, and nothing else in it is.
    for (const exception of SENSITIVE_READ_EXCEPTIONS) {
      if (exception.within !== sensitive) continue;
      profile += `(allow file-read* (regex #"${readExceptionRegexSource(homeDir, exception.readable)}"))\n`;
    }
  }
  profile += '\n';

  // ── File writes: deny by default (from deny default), allow specific ──
  profile += ';; File writes: only specific directories\n';
  profile += '(allow file-write* (subpath "/tmp"))\n';
  profile += '(allow file-write* (subpath "/private/tmp"))\n';
  profile += '(allow file-write* (subpath "/dev"))\n';
  profile += '(allow file-write* (subpath "/private/var"))\n';
  profile += `(allow file-write* (subpath "${escapeSbplPath(resolveTemporaryDirectory())}"))\n`;

  // The working directory and the extra writable paths (the workspace, the
  // folders granted for writing, a process_image output directory), never the
  // home folder or a folder above it (`writableRoots`).
  for (const root of writableRoots(cwd, extraWritablePaths, homeDir)) {
    profile += `(allow file-write* (subpath "${escapeSbplPath(root)}"))\n`;
  }

  // ── Autostart places: never writable ──
  // After the allows above, because a later rule wins in SBPL: a working
  // folder or a write grant that holds one (`~/Library`, `~/.config`) still
  // leaves it closed. The tool checks and the command rule refuse the same
  // places (`autostartPlaces.json`); this is what stands when a command's
  // text hides the write.
  profile += ';; Autostart places: never writable\n';
  for (const place of autostartWriteDenyPaths(homeDir)) {
    profile += `(deny file-write* (subpath "${escapeSbplPath(place)}"))\n`;
  }

  // ── File ioctl (some programs need this) ──
  profile += '\n;; File ioctl\n';
  profile += '(allow file-ioctl)\n';

  return profile;
}

/** Proxy env vars injected when network isolation is active (port of both build_sandboxed_* fns). */
function proxyEnvVars(networkProxyPort) {
  if (networkProxyPort == null) return {};
  const proxyUrl = `http://127.0.0.1:${networkProxyPort}`;
  return {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    ALL_PROXY: proxyUrl,
    NO_PROXY: 'localhost,127.0.0.1,::1',
    no_proxy: 'localhost,127.0.0.1,::1',
  };
}

/**
 * Build a shell-command spawn spec, sandboxed via sandbox-exec on macOS.
 * Port of sandbox.rs's `build_sandboxed_command`.
 *
 * macOS + sandboxEnabled: `sandbox-exec -p <profile> <shell> -lc <command>`
 * (NOTE: no `--` separator here — matches the Rust source exactly; `--` is
 * only used by the argv variant below).
 *
 * Windows parity: sandboxEnabled=true runs PowerShell in ConstrainedLanguage
 * mode with ExecutionPolicy Restricted as defense in depth. The launcher also
 * applies a restricted primary token and owns the tree through a Job Object.
 */
function buildSandboxedCommandSpec(command, cwd, extraWritablePaths, sandboxEnabled, networkProxyPort, platform = process.platform) {
  const env = proxyEnvVars(networkProxyPort);

  if (platform === 'darwin' && sandboxEnabled) {
    const homeDir = os.homedir() || '/tmp';
    const profile = generateSeatbeltProfile(cwd, extraWritablePaths, homeDir, networkProxyPort);
    const shell = process.env.SHELL || '/bin/zsh';
    return { file: 'sandbox-exec', args: ['-p', profile, shell, '-lc', command], env };
  }

  if (platform === 'win32') {
    if (sandboxEnabled) {
      return {
        file: 'powershell',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Restricted',
          '-Command',
          `$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'; ${command}`,
        ],
        env,
      };
    }
    return { file: 'powershell', args: ['-NoProfile', '-NonInteractive', '-Command', command], env };
  }

  // Linux, or macOS without sandbox: plain shell, no sandbox-exec wrapper.
  const shell = process.env.SHELL || '/bin/zsh';
  return { file: shell, args: ['-lc', command], env };
}

/**
 * Build an argv-array spawn spec (no shell parsing), sandboxed via
 * sandbox-exec on macOS. Port of sandbox.rs's `build_sandboxed_argv_command`.
 *
 * macOS + sandboxEnabled: `sandbox-exec -p <profile> -- <program> <args...>`
 * (the `--` separates sandbox-exec's own flags from the target argv so a
 * program name starting with `-` cannot be misinterpreted — matches Rust).
 */
function buildSandboxedArgvCommandSpec(program, args, cwd, extraWritablePaths, sandboxEnabled, networkProxyPort, platform = process.platform) {
  const env = proxyEnvVars(networkProxyPort);

  if (platform === 'darwin' && sandboxEnabled) {
    const homeDir = os.homedir() || '/tmp';
    const profile = generateSeatbeltProfile(cwd, extraWritablePaths, homeDir, networkProxyPort);
    return { file: 'sandbox-exec', args: ['-p', profile, '--', program, ...args], env };
  }

  // Windows, Linux, or macOS-without-sandbox: spawn the target directly —
  // no intermediate shell, so arguments are always literal (matches Rust).
  return { file: program, args: [...args], env };
}

// ── Sandbox-violation annotation — port of lib.rs's annotate_sandbox_violations ──

// A denied *exec* looks like `zsh:1: operation not permitted: ps` or
// `bash: /usr/bin/ps: Operation not permitted` — the middle field is the
// program, so it never contains whitespace. That last detail is what keeps
// `sh: cannot create /x: operation not permitted` (a write) out of the exec
// class. Denied reads/writes surface as a different sentence shape, so they
// are classified after this.
//
// ⚠️ The first shape is AMBIGUOUS under zsh, which is the shell this host
// runs commands through (`$SHELL -lc <command>`): a denied *redirect target*
// produces the very same sentence. Verified under real seatbelt on macOS 15:
//   deny file-write* (subpath "/private/tmp/sbxtest") + `echo x > .../f`
//     => `zsh:1: operation not permitted: /private/tmp/sbxtest/f`   (a WRITE)
//   deny process-exec* (literal "/bin/ps")            + `ps aux`
//     => `zsh:1: operation not permitted: ps`                       (an EXEC)
// The stderr alone cannot separate them, so the captured subject is checked
// against the command: if it is a write target there, the block is a write.
const SANDBOX_EXEC_DENIAL_PATTERNS = [
  /^(?:zsh:\d+: )?operation not permitted: (\S+)/im,
  /^(?:bash|sh|zsh): ([^:\s]+): operation not permitted/im,
];
// Same ambiguity for EACCES-shaped denials: `zsh:1: permission denied: <path>`
// is emitted for a denied redirect target AND for a denied exec (verified
// firsthand, see the report), and `cp: <path>: Permission denied` for a copy.
const SANDBOX_ACCESS_DENIAL_PATTERNS = [
  /^(?:zsh:\d+: )?permission denied: (\S+)/im,
  /^(?:bash|sh|zsh|cp|mv|tee|touch|mkdir): ([^:\s]+): permission denied/im,
];
const SANDBOX_WRITE_REASON = 'file write blocked by sandbox policy';
const SANDBOX_WRITE_DENIAL_STDERR = /cannot create|read-only/i;
const SANDBOX_WRITE_COMMANDS = ['> ', 'tee ', 'cp ', 'mv ', 'mkdir ', 'touch '];

/** First capture of whichever pattern matches, or `null` when none does. */
function denialSubject(stderr, patterns) {
  for (const pattern of patterns) {
    const match = pattern.exec(stderr);
    if (match) return match[1];
  }
  return null;
}

// Commands whose *arguments* name something they create/overwrite. cp/mv only
// write their LAST argument (the others are sources it merely reads), which is
// why they are kept apart from the "any argument" set.
const SANDBOX_WRITE_LAST_ARG_COMMANDS = new Set(['cp', 'mv']);
const SANDBOX_WRITE_ANY_ARG_COMMANDS = new Set(['tee', 'touch', 'mkdir']);

/**
 * Split a command line into simple-command segments on the separators that
 * end one command and start another. Write-target rules are evaluated per
 * segment so a `mkdir` on line 1 cannot claim a denial that came from line 2.
 */
function splitCommandSegments(command) {
  return command.split(/[\n\r;|&]+/);
}

/**
 * Tokenize one segment into its words and its redirect targets, honouring
 * quotes and backslash escapes so `> "/tmp/my dir/f"` yields ONE target.
 * A word directly after `>`/`>>` is a redirect target, not an argument.
 */
function tokenizeSegment(segment) {
  const words = [];
  const redirectTargets = [];
  let current = '';
  let started = false;
  let quote = null;
  let pendingRedirect = false;

  const flush = () => {
    if (!started) return;
    if (pendingRedirect) {
      redirectTargets.push(current);
      pendingRedirect = false;
    } else {
      words.push(current);
    }
    current = '';
    started = false;
  };

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      started = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length) {
      current += segment[i + 1];
      started = true;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    if (ch === '>' || ch === '<') {
      flush();
      if (ch === '>' && segment[i + 1] === '>') i += 1;
      // `<` reads, so its operand is deliberately left an ordinary word.
      pendingRedirect = ch === '>';
      continue;
    }
    current += ch;
    started = true;
  }
  flush();
  return { words, redirectTargets };
}

/**
 * True when the shell-reported `subject` names `target`. A denial sentence is
 * captured with `\S+`, so a quoted path containing spaces arrives truncated at
 * its first space (`> "/tmp/my dir/f"` is reported as `/tmp/my`) — matching the
 * target's own first whitespace-delimited chunk accepts that without letting an
 * unrelated shorter word (`ps` vs `psout.txt`) prefix-match.
 */
function subjectNamesTarget(subject, target) {
  return target === subject || target.split(/\s/)[0] === subject;
}

/**
 * True when `subject` — the path/word a shell names in a denial sentence — is
 * something the command was trying to WRITE. Evaluated per simple-command
 * segment: within a segment the subject counts when it is a `>`/`>>` target,
 * the last argument of `cp`/`mv`, or any argument of `tee`/`touch`/`mkdir`.
 * The command word must be the segment's first token (optionally after
 * `sudo`), so `grep cp notes.txt` does not read as a copy.
 */
function isWriteTargetInCommand(subject, command) {
  if (!subject || !command) return false;
  for (const segment of splitCommandSegments(command)) {
    const { words, redirectTargets } = tokenizeSegment(segment);
    if (redirectTargets.some((target) => subjectNamesTarget(subject, target))) return true;
    let head = 0;
    if (words[head] === 'sudo') head += 1;
    if (words[head] === undefined) continue;
    const name = words[head].split('/').pop();
    const args = words.slice(head + 1);
    if (SANDBOX_WRITE_LAST_ARG_COMMANDS.has(name)) {
      const last = args[args.length - 1];
      if (last !== undefined && subjectNamesTarget(subject, last)) return true;
    } else if (SANDBOX_WRITE_ANY_ARG_COMMANDS.has(name)) {
      if (args.some((arg) => subjectNamesTarget(subject, arg))) return true;
    }
  }
  return false;
}
// Socket-level denials also surface as `operation not permitted`; only these
// unambiguous markers claim the network class, everything else stays
// unclassified rather than guessing.
const SANDBOX_NETWORK_DENIAL_STDERR = /\b(?:socket|connect|network is (?:unreachable|down))\b/i;

function annotateSandboxViolations(stderr, command, sandboxEnabled) {
  const s = stderr || '';
  if (!sandboxEnabled || s.length === 0) return s;

  const lower = s.toLowerCase();
  const reasons = [];

  if (lower.includes('operation not permitted')) {
    const execSubject = denialSubject(s, SANDBOX_EXEC_DENIAL_PATTERNS);
    // An exec-shaped sentence whose subject is a write target of the command
    // is really a denied write (zsh emits one sentence for both) — fall
    // through to the write class instead of claiming execution was blocked.
    const subjectIsWriteTarget = isWriteTargetInCommand(execSubject, command);

    if (execSubject !== null && !subjectIsWriteTarget) {
      reasons.push('command execution blocked by sandbox policy (exec)');
    } else if (
      subjectIsWriteTarget ||
      SANDBOX_WRITE_DENIAL_STDERR.test(s) ||
      SANDBOX_WRITE_COMMANDS.some((marker) => command.includes(marker))
    ) {
      reasons.push(SANDBOX_WRITE_REASON);
    } else if (
      lower.includes('read') ||
      command.includes('cat ') ||
      command.includes('less ') ||
      command.includes('head ') ||
      command.includes('tail ')
    ) {
      reasons.push('file read blocked by sandbox policy');
    } else if (SANDBOX_NETWORK_DENIAL_STDERR.test(s)) {
      reasons.push('network access blocked by sandbox policy');
    } else {
      // Nothing in the output identifies the operation — say so instead of
      // asserting a class the caller would render as a write block.
      reasons.push('blocked by sandbox policy (unclassified)');
    }
  }

  if (lower.includes('could not resolve host')) {
    reasons.push('DNS resolution blocked — network isolation is active');
  }
  if (lower.includes('sandbox-network-blocked')) {
    reasons.push('domain not in network whitelist');
  }
  if (lower.includes('permission denied') && !lower.includes('sudo')) {
    // Same subject-vs-command check as above: an EACCES-shaped denial naming
    // a write target of the command is a blocked write (and so keeps the
    // "authorize this directory" toast). Anything else stays unattributed.
    const accessSubject = denialSubject(s, SANDBOX_ACCESS_DENIAL_PATTERNS);
    if (isWriteTargetInCommand(accessSubject, command)) {
      if (!reasons.includes(SANDBOX_WRITE_REASON)) reasons.push(SANDBOX_WRITE_REASON);
    } else {
      reasons.push('access denied — possibly blocked by sandbox policy');
    }
  }

  if (reasons.length === 0) return s;
  return `[sandbox-blocked] ${reasons.join('; ')}\n\n${s}`;
}

// ── PATH resolution — macOS/Linux desktop apps launched from Finder/Dock
// don't inherit the terminal's full PATH (no Homebrew/nvm/etc.), so
// commands like npx/python/node can't be found. Resolve once via the login
// shell, same rationale as lib.rs's get_login_shell_path (and this repo's
// existing electron/mcpBridge.cjs loginShellPath(), which does the same for
// MCP server spawns) — kept as a lighter port (no marker-based extraction, no
// nvm-glob fallback) since PATH correctness, not fidelity to every Rust
// fallback branch, is what matters here. NOT implemented for Windows (see
// report) — get_enhanced_path_windows reads the user registry PATH, which
// this port does not attempt.
let _cachedEnhancedPath;
function getEnhancedPath() {
  if (process.platform === 'win32') return undefined;
  if (_cachedEnhancedPath !== undefined) return _cachedEnhancedPath;
  try {
    const shell = process.env.SHELL || '/bin/zsh';
    const out = execFileSync(shell, ['-ilc', 'echo -n "$PATH"'], {
      encoding: 'utf8',
      timeout: 8000,
    });
    _cachedEnhancedPath = out && out.trim() ? out.trim() : process.env.PATH || '';
  } catch {
    _cachedEnhancedPath = process.env.PATH || '';
  }
  return _cachedEnhancedPath;
}

function bundledRuntimeEnv(app) {
  const baseEnv = { ...process.env };
  const enhancedPath = getEnhancedPath();
  if (enhancedPath) baseEnv.PATH = enhancedPath;
  return withBundledRuntimeEnv(app, baseEnv);
}

function quotePosixShell(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function quotePowerShellLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * PowerShell does not expose the bundled python.exe under the Unix-style
 * `python3` aliases. Rewrite only the command's first, bare executable token;
 * explicit paths and later pipeline/statement tokens remain untouched.
 */
function rewriteWindowsBundledPythonCommand(app, command, options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'win32') return command;
  const match = /^(\s*)(?:&\s*)?(python(?:3(?:\.\d+)?)?|py)(?:\.(?:exe|cmd))?(?=\s|$)/i.exec(command);
  if (!match) return command;
  const resolved = resolveBundledProgram(app, match[2], [], { ...options, platform });
  if (!resolved.bundled || resolved.runtime !== 'python') return command;
  let remainder = command.slice(match[0].length);
  // `py -3` / `py -3.12` use a launcher-only interpreter selector. Once the
  // command is bound to Abu's bundled Python executable the selector must be
  // consumed; CPython itself treats `-3.12` as an invalid option.
  if (/^py$/i.test(match[2])) {
    const selector = /^\s+-3(?:\.\d+)?(?=\s|$)/i.exec(remainder);
    if (selector) {
      const afterSelector = remainder.slice(selector[0].length).trimStart();
      remainder = afterSelector ? ` ${afterSelector}` : '';
    }
  }
  return `${match[1]}& ${quotePowerShellLiteral(resolved.file)} -B${remainder}`;
}

function shellCommandWithBundledPath(app, command, options = {}) {
  const platform = options.platform || process.platform;
  if (platform === 'win32') return rewriteWindowsBundledPythonCommand(app, command, options);
  const layout = runtimeLayout(app, options);
  const prefix = [layout.node.binDir, layout.python.binDir]
    .filter((entry, index, entries) => entries.indexOf(entry) === index)
    .join(':');
  // A login shell can replace inherited PATH from .zprofile/.profile. Apply
  // Abu's prefix after shell startup so bare runtime commands stay deterministic.
  return `export PATH=${quotePosixShell(prefix)}:"$PATH"; ${command}`;
}

// ── Network proxy port threading (F14 not built yet) ──

/**
 * The running network-isolation proxy's port, or undefined if it hasn't been
 * started (F14, electron/networkProxy.cjs — port of proxy.rs). Mirrors Tauri's
 * proxy::get_proxy_port() returning None before start_network_proxy. When a
 * command runs with networkIsolation AND the proxy is up, the sandbox denies
 * all egress except localhost and points HTTP(S)_PROXY at this port, so the
 * command can only reach whitelisted hosts. Lazy require avoids any load-order
 * coupling (networkProxy.cjs depends on nothing here).
 */
function getNetworkProxyPort() {
  const port = require('./networkProxy.cjs').getProxyPort();
  return port == null ? undefined : port;
}

// ── Foreground / background process execution ──

const MAX_OUTPUT_BUF_BYTES = 2_000_000; // ~2MB per stream; generous cap against runaway output
const COMMAND_MISS = Symbol('command-dispatch-miss');
const activeCommands = new Map();
let commandSeq = 0;
let lifecycleHooksRegistered = false;
// The table of background commands (backgroundCommands.cjs), installed once
// by tauriHost.cjs with the renderer event emitter.
let backgroundCommands = null;

function installBackgroundCommands(table) {
  if (!table || typeof table.register !== 'function') {
    throw new TypeError('installBackgroundCommands: a background command table is required');
  }
  if (backgroundCommands) throw new Error('installBackgroundCommands: a table is already installed');
  backgroundCommands = table;
}

function requireBackgroundCommands() {
  if (!backgroundCommands) throw new Error('background commands: no table is installed');
  return backgroundCommands;
}

/** Background commands still running across every conversation. */
function runningBackgroundCommandCount() {
  return requireBackgroundCommands().runningCount();
}

// ── Console output decoding ──

/**
 * A Windows console program writes in the console output code page, which on a
 * Chinese system is 936 (GBK) rather than UTF-8. Decoding those bytes as UTF-8
 * turns every Chinese error message into replacement characters, and that
 * garbled text is what both the user and the model then have to work from.
 *
 * Windows itself is asked which code page is active — once, and only when
 * output that is not valid UTF-8 actually shows up. Anything emitting UTF-8
 * never reaches this path.
 */
const WHATWG_LABEL_BY_CODE_PAGE = new Map([
  [866, 'ibm866'],
  [932, 'shift_jis'],
  [936, 'gbk'],
  [949, 'euc-kr'],
  [950, 'big5'],
  [1250, 'windows-1250'],
  [1251, 'windows-1251'],
  [1252, 'windows-1252'],
  [1253, 'windows-1253'],
  [1254, 'windows-1254'],
  [1255, 'windows-1255'],
  [1256, 'windows-1256'],
  [1257, 'windows-1257'],
  [1258, 'windows-1258'],
]);

function codePageEncodingLabel(codePage) {
  return WHATWG_LABEL_BY_CODE_PAGE.get(codePage) ?? null;
}

function activeWindowsCodePage() {
  // chcp.com prints the active console code page. Every localization wraps the
  // number in different words, so only the trailing digits are read.
  const probe = spawnSync('chcp.com', [], { windowsHide: true, encoding: 'latin1', timeout: 5000 });
  if (probe.error || probe.status !== 0) return 0;
  const digits = String(probe.stdout || '').match(/(\d{3,5})\s*$/);
  return digits ? Number(digits[1]) : 0;
}

let legacyEncodingLabel; // undefined = not asked yet, null = Windows named a code page we cannot decode

function legacyConsoleEncoding() {
  if (legacyEncodingLabel !== undefined) return legacyEncodingLabel;
  legacyEncodingLabel =
    process.platform === 'win32' ? codePageEncodingLabel(activeWindowsCodePage()) : null;
  return legacyEncodingLabel;
}

/**
 * Decode one stream's raw bytes. Buffering bytes rather than decoded text is
 * also what keeps a multi-byte character split across two `data` events whole.
 */
function decodeCommandOutput(buf, encodingLabel = legacyConsoleEncoding()) {
  if (buf.length === 0) return '';
  const asUtf8 = buf.toString('utf8');
  if (Buffer.compare(Buffer.from(asUtf8, 'utf8'), buf) === 0) return asUtf8;
  return encodingLabel ? new TextDecoder(encodingLabel).decode(buf) : asUtf8;
}

function makeCappedCollector() {
  const state = { chunks: [], bytes: 0, truncated: false };
  return {
    push(chunk) {
      if (state.truncated) return;
      const room = MAX_OUTPUT_BUF_BYTES - state.bytes;
      if (chunk.length > room) {
        state.chunks.push(chunk.subarray(0, room));
        state.bytes = MAX_OUTPUT_BUF_BYTES;
        state.truncated = true;
        return;
      }
      state.chunks.push(chunk);
      state.bytes += chunk.length;
    },
    get value() {
      const text = decodeCommandOutput(Buffer.concat(state.chunks, state.bytes));
      return state.truncated ? `${text}\n[truncated: output too large]` : text;
    },
  };
}

/**
 * Resolve the one-shot launcher. Dev builds use the copied dist/<platform>
 * binary from `npm run build:sandbox-launcher`; packaged builds use
 * extraResources under process.resourcesPath.
 */
function sandboxLauncherPathFor(app) {
  const exe = process.platform === 'win32' ? 'sandbox-launcher.exe' : 'sandbox-launcher';
  const packaged = path.join(resourceRoot(app), 'sandbox-launcher', process.platform, exe);
  if (app?.isPackaged || fs.existsSync(packaged)) return packaged;
  const devDist = path.join(REPO_ROOT, 'electron', 'sandbox-launcher', 'dist', process.platform, exe);
  if (fs.existsSync(devDist)) return devDist;
  return path.join(REPO_ROOT, 'electron', 'sandbox-launcher', 'target', 'release', exe);
}

/**
 * Everything about the host that must hold before a command can run at all.
 * Both conditions below used to reach the caller as the same
 * `spawn <launcherPath> ENOENT` from child_process, so neither the user nor
 * the model could tell a missing launcher from a missing working directory,
 * and neither message named anything the user could act on.
 *
 * Returns a Chinese, actionable sentence, or null when the host is fine.
 */
function preflightCommandHost(launcherPath, cwd) {
  if (!fs.existsSync(launcherPath)) {
    return `阿布的命令启动器不在应有的位置（${launcherPath}），所有命令执行都无法使用。这个文件通常是被安全软件删除或隔离了：把阿布的安装目录加入安全软件的信任列表，然后重新安装阿布。`;
  }
  if (cwd) {
    if (!fs.existsSync(cwd)) {
      return `工作目录不存在：${cwd}。请换一个存在的目录，或者先创建它。`;
    }
    if (!fs.statSync(cwd).isDirectory()) {
      return `工作目录不是一个目录：${cwd}。请换成一个目录。`;
    }
  }
  return null;
}

function makeLauncherConfig(spec, sandboxEnabled) {
  return {
    file: spec.file,
    args: spec.args,
    sandboxEnabled: sandboxEnabled === true,
    // stdin remains open after this newline-delimited frame. If Electron is
    // killed or crashes, the OS closes the pipe and the native launcher tears
    // down its process group / Job Object without relying on JavaScript hooks.
    monitorParent: true,
    // Also bind the launcher directly to Electron's main-process PID. This is
    // an independent native liveness signal on Windows, where another process
    // can briefly retain a duplicated pipe handle after abrupt termination.
    parentPid: process.pid,
  };
}

function makeCommandId(prefix = 'cmd') {
  commandSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${commandSeq.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function addActiveCommand(entry) {
  let set = activeCommands.get(entry.commandId);
  if (!set) {
    set = new Set();
    activeCommands.set(entry.commandId, set);
  }
  set.add(entry);
}

function removeActiveCommand(entry) {
  const set = activeCommands.get(entry.commandId);
  if (!set) return;
  set.delete(entry);
  if (set.size === 0) activeCommands.delete(entry.commandId);
}

function unixDescendantPids(rootPid) {
  if (process.platform === 'win32' || !Number.isInteger(rootPid) || rootPid <= 0) return [];
  try {
    const rows = execFileSync('/bin/ps', ['-A', '-o', 'pid=', '-o', 'ppid='], {
      encoding: 'utf8',
      timeout: 2000,
    });
    const childrenByParent = new Map();
    for (const line of rows.split('\n')) {
      const match = line.trim().match(/^(\d+)\s+(\d+)$/);
      if (!match) continue;
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      let children = childrenByParent.get(ppid);
      if (!children) {
        children = [];
        childrenByParent.set(ppid, children);
      }
      children.push(pid);
    }

    const descendants = [];
    const visit = (pid) => {
      for (const childPid of childrenByParent.get(pid) || []) {
        visit(childPid);
        descendants.push(childPid);
      }
    };
    visit(rootPid);
    return descendants;
  } catch {
    return [];
  }
}

function killProcessTree(entry, signal = 'SIGKILL') {
  if (!entry || entry.killed || entry.completed) return;
  entry.killed = true;
  const child = entry.child;
  // A descendant can create a new Unix session/process group while retaining
  // this launcher as an ancestor. Kill those deepest-first before the normal
  // process-group signal. Deliberate double-fork daemonization can re-parent
  // before it is observed and remains unsupported.
  for (const pid of unixDescendantPids(child.pid)) {
    try {
      process.kill(pid, signal);
    } catch {
      /* descendant may already have exited */
    }
  }

  // Closing the launcher's stdin is the cross-platform lifecycle signal. The
  // launcher owns the target process group / Job Object and performs the real
  // tree termination. This also works automatically when Electron is SIGKILLed
  // because the OS closes the same pipe.
  try {
    child.stdin?.destroy();
  } catch {
    /* best-effort */
  }

  // A broken native launcher must not remain forever. Give its liveness
  // watcher time to close the owned tree, then force only the launcher group.
  entry.forceKillTimer = setTimeout(() => {
    try {
      if (process.platform !== 'win32' && child.pid) {
        process.kill(-child.pid, signal);
        return;
      }
    } catch {
      // Fall through to direct-child kill below.
    }
    try {
      child.kill(signal);
    } catch {
      /* best-effort */
    }
  }, 2000);
  entry.forceKillTimer.unref?.();
}

function abortCommand(commandId) {
  if (typeof commandId !== 'string' || commandId.length === 0) return false;
  const set = activeCommands.get(commandId);
  if (!set || set.size === 0) return false;
  for (const entry of Array.from(set)) {
    // Marked first, so the row settles as stopped although the launcher exits
    // with a kill status. A killed entry was already stopped through the table
    // or its row is gone (stopConversation).
    if (entry.backgroundCommandId && !entry.killed && !entry.completed) {
      requireBackgroundCommands().markStopRequested(entry.backgroundCommandId);
    }
    killProcessTree(entry);
  }
  return true;
}

function teardownCommandHost() {
  for (const set of Array.from(activeCommands.values())) {
    for (const entry of Array.from(set)) killProcessTree(entry);
  }
}

function ensureCommandHostLifecycleHooks(app) {
  if (lifecycleHooksRegistered) return;
  lifecycleHooksRegistered = true;
  const cleanup = () => teardownCommandHost();
  process.once('exit', cleanup);
  // 'will-quit' comes once the quit is certain; 'before-quit' also fires for a
  // quit the user calls off, and commands in flight have to outlive that one.
  app?.once?.('will-quit', cleanup);
}

function __resetCommandHostForTests() {
  teardownCommandHost();
  activeCommands.clear();
  backgroundCommands = null;
}

/**
 * Spawn a prepared command spec through the sandbox-launcher, honoring a
 * timeout, and resolve with {stdout, stderr, code}. The launcher is the
 * process-tree root: Unix gets a detached process group, Windows gets a Job
 * Object with KILL_ON_JOB_CLOSE inside the launcher.
 */
function spawnForeground(app, spec, opts, timeoutSecs, commandId) {
  ownedChildProcesses.assertAdmission();
  return new Promise((resolve) => {
    const { file, args, env } = spec;
    const launcherPath = sandboxLauncherPathFor(app);
    const hostProblem = preflightCommandHost(launcherPath, opts.cwd);
    if (hostProblem) {
      resolve({ stdout: '', stderr: hostProblem, code: -1 });
      return;
    }
    const spawnEnv = { ...process.env, ...(env || {}), ...(opts.envOverride || {}) };
    opts.assertCurrent?.();

    let child;
    try {
      child = spawn(launcherPath, [], {
        cwd: opts.cwd || undefined,
        env: spawnEnv,
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      resolve({ stdout: '', stderr: `Failed to spawn command: ${e instanceof Error ? e.message : String(e)}`, code: -1 });
      return;
    }

    const entry = { commandId, child, completed: false, killed: false, forceKillTimer: null };
    ownedChildProcesses.track(child, () => killProcessTree(entry));
    opts.onConsumerStarted?.(() => killProcessTree(entry));
    child.once('close', () => opts.onConsumerClosed?.());
    addActiveCommand(entry);

    const stdoutC = makeCappedCollector();
    const stderrC = makeCappedCollector();
    child.stdout?.on('data', (chunk) => stdoutC.push(chunk));
    child.stderr?.on('data', (chunk) => stderrC.push(chunk));
    child.stdin?.on('error', () => {});
    child.stdin?.write(`${JSON.stringify(makeLauncherConfig({ file, args }, opts.sandboxEnabled))}\n`);

    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(entry);
    }, timeoutSecs * 1000);

    const finish = (code) => {
      if (settled) return;
      settled = true;
      entry.completed = true;
      removeActiveCommand(entry);
      clearTimeout(timer);
      if (entry.forceKillTimer) clearTimeout(entry.forceKillTimer);
      if (timedOut) {
        resolve({
          stdout: stdoutC.value,
          stderr: `${stderrC.value}\n[Command timed out after ${timeoutSecs}s and was killed]`,
          code: -1,
        });
      } else {
        resolve({ stdout: stdoutC.value, stderr: stderrC.value, code: code ?? -1 });
      }
    };

    child.once('error', (e) => {
      if (settled) return;
      settled = true;
      entry.completed = true;
      removeActiveCommand(entry);
      clearTimeout(timer);
      if (entry.forceKillTimer) clearTimeout(entry.forceKillTimer);
      resolve({ stdout: stdoutC.value, stderr: stderrC.value || String(e.message || e), code: -1 });
    });
    child.once('close', (code) => finish(code));
  });
}

/**
 * Spawn a prepared command spec in "background" mode: wait up to 3s
 * collecting initial output OR until the process exits early, then return —
 * keeping the process tracked for abort_command/app teardown if still alive.
 * The 3s return semantics and placeholder string match Tauri.
 *
 * The command is also registered in the background command table, which keeps
 * its output and status after the 3s result; the result carries the row's id.
 * `opts.onFinished(code)` is called once, when the process really exits or
 * fails to start.
 */
function spawnBackground(app, spec, opts, commandId) {
  ownedChildProcesses.assertAdmission();
  const table = requireBackgroundCommands();
  return new Promise((resolve) => {
    let finished = false;
    const finishOnce = (code) => {
      if (finished) return;
      finished = true;
      opts.onFinished(code);
    };
    const { file, args, env } = spec;
    const launcherPath = sandboxLauncherPathFor(app);
    const hostProblem = preflightCommandHost(launcherPath, opts.cwd);
    if (hostProblem) {
      finishOnce(-1);
      resolve({ stdout: '', stderr: hostProblem, code: -1 });
      return;
    }
    const spawnEnv = { ...process.env, ...(env || {}), ...(opts.envOverride || {}) };

    // Registered before spawn, so a table that refuses the row leaves no process behind.
    const registration = table.register({
      conversationId: opts.conversationId,
      command: opts.command,
      cwd: opts.cwd,
    });
    const backgroundCommandId = registration.id;

    let child;
    try {
      child = spawn(launcherPath, [], {
        cwd: opts.cwd || undefined,
        env: spawnEnv,
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      table.discard(backgroundCommandId);
      finishOnce(-1);
      resolve({ stdout: '', stderr: `Failed to spawn command: ${e instanceof Error ? e.message : String(e)}`, code: -1 });
      return;
    }

    const entry = { commandId, child, completed: false, killed: false, forceKillTimer: null, backgroundCommandId };
    ownedChildProcesses.track(child, () => killProcessTree(entry));
    addActiveCommand(entry);
    // Attached before the listeners below, so the row has settled by the time
    // an early exit resolves the result.
    registration.attach({ child, stop: () => killProcessTree(entry) });

    const stdoutC = makeCappedCollector();
    const stderrC = makeCappedCollector();
    child.stdout?.on('data', (chunk) => stdoutC.push(chunk));
    child.stderr?.on('data', (chunk) => stderrC.push(chunk));
    child.stdin?.on('error', () => {});
    child.stdin?.write(`${JSON.stringify(makeLauncherConfig({ file, args }, opts.sandboxEnabled))}\n`);

    let settled = false;

    const waitTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const stdoutResult = stdoutC.value;
      const stderrResult = stderrC.value;
      resolve({
        stdout: stdoutResult.trim() === '' && stderrResult.trim() === '' ? '服务已在后台启动' : stdoutResult,
        stderr: stderrResult,
        code: 0, // process is still running; 0 = "started successfully" (matches Rust)
        backgroundCommandId,
        running: true,
      });
      // Deliberately NOT killed — the process continues running in the
      // background (matches Tauri semantics). It remains in activeCommands so
      // abort_command/teardownCommandHost can terminate the whole tree.
    }, 3000);

    child.once('error', (e) => {
      if (settled) return;
      settled = true;
      entry.completed = true;
      removeActiveCommand(entry);
      clearTimeout(waitTimer);
      if (entry.forceKillTimer) clearTimeout(entry.forceKillTimer);
      // The command never started, so it is not listed.
      table.discard(backgroundCommandId);
      finishOnce(-1);
      resolve({ stdout: stdoutC.value, stderr: stderrC.value || String(e.message || e), code: -1 });
    });
    child.once('close', (code) => {
      entry.completed = true;
      removeActiveCommand(entry);
      if (entry.forceKillTimer) clearTimeout(entry.forceKillTimer);
      finishOnce(code ?? -1);
      if (settled) return;
      settled = true;
      clearTimeout(waitTimer);
      resolve({ stdout: stdoutC.value, stderr: stderrC.value, code: code ?? -1, backgroundCommandId, running: false });
    });
  });
}

// ── run_shell_command / run_argv_command ──

async function runShellCommand(app, args) {
  ensureCommandHostLifecycleHooks(app);
  const a = args || {};
  const command = String(a.command ?? '');
  const cwd = typeof a.cwd === 'string' && a.cwd ? a.cwd : undefined;
  const isBackground = !!a.background;
  const conversationId = a.conversationId;
  if (isBackground && (typeof conversationId !== 'string' || conversationId === '')) {
    throw new TypeError('run_shell_command: a background command requires a conversationId');
  }
  const timeoutSecs = Math.min(Math.max(1, Number(a.timeout ?? 30) || 30), 300); // default 30s, max 300s
  const commandId = typeof a.commandId === 'string' && a.commandId ? a.commandId : makeCommandId('shell');
  const sandboxEnabled = a.sandboxEnabled !== false; // unwrap_or(true)
  const extraWritablePaths = Array.isArray(a.extraWritablePaths) ? a.extraWritablePaths : [];
  const networkIsolation = !!a.networkIsolation;
  const networkProxyPort = networkIsolation ? getNetworkProxyPort() : undefined;

  const runtimeCommand = shellCommandWithBundledPath(app, command);
  const spec = buildSandboxedCommandSpec(
    runtimeCommand,
    cwd,
    extraWritablePaths,
    sandboxEnabled,
    networkProxyPort,
  );
  const envOverride = bundledRuntimeEnv(app);

  const startedAt = Date.now();
  // The observability layer redacts and truncates `command` (see
  // runtimeObservability's sanitizeAttributes) — pass the raw caller command.
  const noteFinished = (exitCode) =>
    runtimeState.noteCommandFinished({
      command,
      exitCode,
      durationMs: Date.now() - startedAt,
      sandboxEnabled,
      executionPath: isBackground ? 'background' : 'foreground',
    });
  let result;
  if (isBackground) {
    // A background command is noted when its process exits, with its real exit code.
    result = await spawnBackground(
      app,
      spec,
      { cwd, envOverride, sandboxEnabled, conversationId, command, onFinished: noteFinished },
      commandId,
    );
  } else {
    result = await spawnForeground(app, spec, { cwd, envOverride, sandboxEnabled }, timeoutSecs, commandId);
    noteFinished(result.code);
  }

  const response = {
    stdout: result.stdout,
    stderr: annotateSandboxViolations(result.stderr, command, sandboxEnabled),
    code: result.code,
  };
  if (result.backgroundCommandId) {
    response.backgroundCommandId = result.backgroundCommandId;
    response.running = result.running;
  }
  return response;
}

/** No background mode: argv tools are always foreground with a timeout (matches Rust). */
async function runArgvCommand(app, args, internalOptions = {}) {
  ensureCommandHostLifecycleHooks(app);
  const a = args || {};
  const program = String(a.program ?? '');
  const argv = Array.isArray(a.args) ? a.args.map(String) : [];
  const cwd = typeof a.cwd === 'string' && a.cwd ? a.cwd : undefined;
  const timeoutSecs = Math.min(Math.max(1, Number(a.timeout ?? 30) || 30), 300);
  const commandId = typeof a.commandId === 'string' && a.commandId ? a.commandId : makeCommandId('argv');
  const sandboxEnabled = a.sandboxEnabled !== false;
  const extraWritablePaths = Array.isArray(a.extraWritablePaths) ? a.extraWritablePaths : [];
  const networkIsolation = !!a.networkIsolation;
  const networkProxyPort = networkIsolation ? getNetworkProxyPort() : undefined;

  const resolved = resolveBundledProgram(app, program, argv);
  const spec = buildSandboxedArgvCommandSpec(
    resolved.file,
    resolved.args,
    cwd,
    extraWritablePaths,
    sandboxEnabled,
    networkProxyPort,
  );
  const envOverride = bundledRuntimeEnv(app);

  const startedAt = Date.now();
  const result = await spawnForeground(
    app,
    spec,
    { cwd, envOverride, sandboxEnabled, ...internalOptions },
    timeoutSecs,
    commandId
  );
  runtimeState.noteCommandFinished({
    command: [program, ...argv].join(' '),
    exitCode: result.code,
    durationMs: Date.now() - startedAt,
    sandboxEnabled,
    executionPath: 'foreground',
  });

  return {
    stdout: result.stdout,
    stderr: annotateSandboxViolations(result.stderr, program, sandboxEnabled),
    code: result.code,
  };
}

// ── get_env_vars ──

/**
 * Allowed environment variable name patterns for security.
 * IDENTICAL to lib.rs's ENV_VAR_ALLOWED_PREFIXES — do not let these drift.
 */
const ENV_VAR_ALLOWED_PREFIXES = [
  'HOME', 'USER', 'LANG', 'LC_', 'PATH', 'SHELL', 'TERM',
  'TMPDIR', 'XDG_',
  'NODE_', 'NPM_', 'NVM_', 'CARGO_', 'RUSTUP_', 'GOPATH', 'GOROOT',
  'JAVA_HOME', 'PYTHON', 'VIRTUAL_ENV', 'CONDA_',
  'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY',
  'GITHUB_TOKEN', 'GITHUB_PERSONAL_TOKEN', 'GH_TOKEN',
  'TAVILY_API_KEY', 'BRAVE_API_KEY', 'SERP_API_KEY',
  'FIRECRAWL_API_KEY', 'EXA_API_KEY', 'JINA_API_KEY',
  'ABU_', 'MCP_', 'CLAUDE_',
];

function isEnvVarAllowed(name) {
  return ENV_VAR_ALLOWED_PREFIXES.some((prefix) => {
    if (prefix.endsWith('_')) return name.startsWith(prefix);
    return name === prefix;
  });
}

function getEnvVars(args) {
  const names = Array.isArray((args || {}).names) ? args.names : [];
  const result = {};
  for (const name of names) {
    if (typeof name !== 'string' || !isEnvVarAllowed(name)) continue;
    const val = process.env[name];
    if (val !== undefined) result[name] = val;
  }
  return result;
}

// ── Dispatch ──

/**
 * @param {import('electron').App} app used to resolve packaged resources and
 *   register command-tree cleanup on application quit.
 * @param {string} cmd
 * @param {Record<string, unknown>} args
 */
async function commandDispatch(app, cmd, args, internalOptions) {
  switch (cmd) {
    case 'run_shell_command':
      return runShellCommand(app, args);
    case 'run_argv_command':
      return runArgvCommand(app, args, internalOptions);
    case 'abort_command':
      return abortCommand((args || {}).commandId);
    // The table checks that the conversation owns the row and throws otherwise.
    case 'background_command_list':
      return requireBackgroundCommands().list((args || {}).conversationId);
    case 'background_command_output': {
      const a = args || {};
      return requireBackgroundCommands().read(a.conversationId, a.id, a.since);
    }
    case 'background_command_stop': {
      const a = args || {};
      return requireBackgroundCommands().requestStop(a.conversationId, a.id);
    }
    case 'background_command_clear':
      requireBackgroundCommands().clear((args || {}).conversationId);
      return null;
    case 'background_command_stop_conversation':
      requireBackgroundCommands().stopConversation((args || {}).conversationId);
      return null;
    case 'background_command_running_count':
      return requireBackgroundCommands().runningCount((args || {}).conversationId);
    case 'get_env_vars':
      return getEnvVars(args);
    default:
      return COMMAND_MISS;
  }
}

module.exports = {
  commandDispatch,
  COMMAND_MISS,
  teardownCommandHost,
  installBackgroundCommands,
  runningBackgroundCommandCount,
  legacyConsoleEncoding,
  // exported for the verify harness + potential reuse
  generateSeatbeltProfile,
  buildSandboxedCommandSpec,
  buildSandboxedArgvCommandSpec,
  makeLauncherConfig,
  annotateSandboxViolations,
  isEnvVarAllowed,
  SENSITIVE_READ_PATHS,
  SENSITIVE_READ_EXCEPTIONS,
  autostartWriteDenyPaths,
  ENV_VAR_ALLOWED_PREFIXES,
  __resetCommandHostForTests,
  unixDescendantPids,
  codePageEncodingLabel,
  decodeCommandOutput,
  makeCappedCollector,
  preflightCommandHost,
  sandboxLauncherPathFor,
  rewriteWindowsBundledPythonCommand,
};
