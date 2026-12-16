/**
 * Electron main-side `@tauri-apps/plugin-fs` command handlers (Phase 2 slice E
 * "fs family").
 *
 * Backs the frontend's plugin:fs commands with real Node `fs` calls. Most
 * commands (exists/read/read-dir/mkdir/remove/rename/copy-file) carry their
 * arguments in the normal JSON `args` object. The write commands
 * (`write_text_file`/`write_file`) use Tauri's RAW-BODY invoke form — the bytes
 * are the invoke `body` (a Uint8Array, not JSON) and the path+options ride in
 * `headers` (`{ path: encodeURIComponent(path), options: JSON.stringify(opts) }`).
 * preload.cjs forwards that shape and tauriHost.cjs passes `{args, body, headers}`.
 *
 * ## Capability scope (security — restored per slice-E review)
 * Under Tauri, plugin:fs was confined by src-tauri/capabilities/*.json to an
 * allowlist of roots ($HOME, /tmp, /private/tmp, /Volumes, $TEMP, $RESOURCE,
 * /Applications) with an explicit deny on removing the `.abu` data root. The
 * Node shell has no such boundary by default, so `assertAllowed()` re-imposes
 * it: every resolved path is realpath-normalized (collapsing `..`) and must sit
 * under an allowed root, or the command is refused — otherwise an agent-driven
 * readFile('/etc/passwd') or writeFile('/etc/...') would escape the sandbox
 * Tauri enforced. Windows capabilities were `**` (allow-all), so the guard is a
 * no-op there, matching Tauri's own windows-extras.json.
 *
 * A genuine fs error (ENOENT, EACCES, scope refusal) is left to THROW so the
 * invoke rejects — matching Tauri, which surfaces fs errors to the frontend.
 *
 * ## Custom write commands (Phase 2 F1a — data-loss stop)
 * Beyond plugin:fs|*, this module also backs the bare custom write commands that
 * the frontend's persistence layer calls directly: `append_file_text` (O(1)
 * message-JSONL append), `atomic_write_text`/`atomic_write_with_backup`/
 * `restore_from_backup`/`cleanup_old_backups` (settings/index.json/memdir atomic
 * writes + backup rotation). These were previously stubbed → returned null →
 * read as SUCCESS by the caller → messages/settings silently never hit disk
 * (empty conversation dirs after restart). They live here (not a separate
 * module) because they are file writes in the same security domain — they MUST
 * go through the same `assertAllowed` scope guard, or a compromised renderer
 * could use atomic_write_text to escape the plugin:fs sandbox. Semantics mirror
 * src-tauri/src/{append_file,atomic_write}.rs exactly (append mode; tempfile +
 * fsync + rename; `.{name}.backup.{unix_ms}` backups; EXDEV-fallback restore).
 *
 * `plugin:fs|watch`/`plugin:fs|unwatch` (channel-streamed) are handled by the
 * sibling module electron/fsWatchHost.cjs (Phase 2 slice F4), which reuses
 * `assertAllowed` (exported below) for the same capability-scope guard.
 *
 * Deferred: the FileHandle/rid ops (open/create/read/write/seek/
 * read_text_file_lines). `stat`/`lstat` are implemented here because callers
 * use them for write-size guards and symlink-safe path inspection.
 */
'use strict';

const fs = require('node:fs');
const { fstatIdentitySync, lstatIdentitySync, sameIdentity } = require('./fileIdentity.cjs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

/** Sentinel returned when `cmd` isn't an fs command, so tauriHost.cjs falls through. */
const FS_MISS = Symbol('fs-dispatch-miss');

function noFollowFlag() {
  return typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
}

function writeAll(fd, content) {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(String(content));
  let offset = 0;
  while (offset < bytes.length) {
    const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) throw new Error('fs: write made no progress');
    offset += written;
  }
}

/**
 * Opens a file for a plugin:fs write the way tauri-plugin-fs 2.5.1 does
 * (`commands.rs` `write_file_inner` builds a Rust `std::fs::OpenOptions` whose
 * `create` defaults to TRUE and whose `truncate` is `!append`):
 *   - `createNew` → `'wx'`/`'ax'` (`O_CREAT|O_EXCL`), and it wins over
 *     `create`: the create itself is the existence check, so an existing file
 *     fails with EEXIST atomically — never a probe, then a write.
 *   - `create: false` → `O_WRONLY` with NO `O_CREAT`: a missing file fails with
 *     ENOENT and is not created, so a file deleted since the caller last read
 *     it is refused rather than recreated (`src/core/team/roleIdentity.ts`'s
 *     `ensureRoleId` and `src/utils/itemStorage.ts` rely on exactly that).
 *     Node has no flag string for "write but never create", and the two
 *     obvious stand-ins are both wrong: `O_TRUNC` without `O_CREAT` is
 *     rejected on Windows with EINVAL instead of opening the existing file
 *     (CI's `test-windows` caught that on the first cut of the sibling sidecar
 *     shim), and `'r+'` is `O_RDWR`, which fails with EACCES on a file whose
 *     owner left it write-only — one the plugin's `O_WRONLY` opens fine. So
 *     the truncation happens after the open instead (see the caller).
 *   - otherwise → `'w'`/`'a'` (`O_CREAT`, truncating only when not appending).
 * Appends always carry `O_APPEND` (`'a'`, `'ax'`, or the flag itself), so the
 * kernel positions every write at the end, as the plugin does — never a
 * seek-then-write that a concurrent appender could interleave with.
 * `mode` is passed only on the paths that can CREATE the file, which is the
 * only thing it applies to, and never on Windows: the plugin's own
 * `opts.mode(mode)` sits inside a `#[cfg(unix)]` block (`lib.rs`'s
 * `From<OpenOptions> for std::fs::OpenOptions`), while Node would turn a mode
 * without the owner write bit into a read-only file there.
 */
function openForPluginWrite(resolved, options) {
  const append = !!options.append;
  const mode = process.platform === 'win32' ? undefined : options.mode;
  if (options.createNew) return fs.openSync(resolved, append ? 'ax' : 'wx', mode);
  if (options.create === false) {
    return fs.openSync(resolved, fs.constants.O_WRONLY | (append ? fs.constants.O_APPEND : 0));
  }
  return fs.openSync(resolved, append ? 'a' : 'w', mode);
}

function openExclusiveSibling(parent, prefix, fileMode = 0o600) {
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    noFollowFlag();
  for (let attempt = 0; attempt < 32; attempt++) {
    const candidate = path.join(parent, `${prefix}.${crypto.randomBytes(16).toString('hex')}`);
    try {
      return { path: candidate, fd: fs.openSync(candidate, flags, fileMode) };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
    }
  }
  throw new Error(`fs: could not create an exclusive temporary file in ${parent}`);
}

function copyToExclusiveSibling(source, parent, prefix) {
  let sourceFd;
  let output;
  try {
    sourceFd = fs.openSync(source, fs.constants.O_RDONLY | noFollowFlag());
    if (!fs.fstatSync(sourceFd).isFile()) {
      throw new Error(`fs: restore source must be a regular file: ${source}`);
    }
    output = openExclusiveSibling(parent, prefix);
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const read = fs.readSync(sourceFd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      let offset = 0;
      while (offset < read) {
        const written = fs.writeSync(output.fd, chunk, offset, read - offset);
        if (written <= 0) throw new Error('fs: copy made no progress');
        offset += written;
      }
    }
    fs.fsyncSync(output.fd);
    fs.closeSync(output.fd);
    output.fd = undefined;
    fs.closeSync(sourceFd);
    sourceFd = undefined;
    return output.path;
  } catch (err) {
    if (output?.fd !== undefined) {
      try {
        fs.closeSync(output.fd);
      } catch {
        /* already closed */
      }
    }
    if (sourceFd !== undefined) {
      try {
        fs.closeSync(sourceFd);
      } catch {
        /* already closed */
      }
    }
    if (output?.path) {
      try {
        fs.rmSync(output.path, { force: true });
      } catch {
        /* best-effort */
      }
    }
    throw err;
  }
}

/**
 * Atomic write: tempfile (same dir) + fsync + rename. Mirrors
 * atomic_write.rs::write_atomic — a reader sees either fully-old or fully-new
 * content, never partial (rename is a single atomic syscall). Parent dirs are
 * created as needed. On any failure the temp file is cleaned up and the target
 * is left untouched.
 * @param {string} target absolute, already scope-checked
 * @param {Buffer | string} content
 */
function writeAtomic(target, content) {
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true });
  // Random + O_EXCL prevents a pre-seeded symlink from redirecting the write.
  const tmp = openExclusiveSibling(parent, `.${path.basename(target)}.tmp.${process.pid}`);
  try {
    writeAll(tmp.fd, content);
    fs.fsyncSync(tmp.fd); // durable before the rename
    fs.closeSync(tmp.fd);
    tmp.fd = undefined;
    fs.renameSync(tmp.path, target);
  } catch (err) {
    if (tmp.fd !== undefined) {
      try {
        fs.closeSync(tmp.fd);
      } catch {
        /* already closed */
      }
    }
    try {
      fs.rmSync(tmp.path, { force: true });
    } catch {
      /* temp may not exist */
    }
    throw err;
  }
}

/**
 * Publishes `content` as the whole of `target`: it is written to a sibling
 * temp file and synced, then made the target in one step, so a reader sees the
 * file as it was or with all of `content`, never a part.
 *   - 'replace': `target` must be a regular file now that this process may
 *     write; the new file keeps its permission bits and takes its place by
 *     rename.
 *   - 'create': nothing may be at `target`. Once the content is synced, the
 *     name is taken with an exclusive create, which fails with EEXIST when a
 *     file appeared meanwhile and works on every file system (a hard link
 *     does not on FAT and exFAT), and the temp file is renamed over it. The
 *     file gets the permissions a newly created file gets.
 * On any failure before that step the temp file, and a name this call took,
 * are removed and `target` is left as it was.
 * @param {string} target absolute, already scope-checked
 * @param {Buffer} content
 * @param {'replace' | 'create'} mode
 */
function writeFileAtomic(target, content, mode) {
  const parent = path.dirname(target);
  let keptMode;
  if (mode === 'replace') {
    const info = fs.lstatSync(target);
    if (!info.isFile()) throw new Error(`fs: not a regular file: ${target}`);
    // A rename needs write access to the folder only; a file that cannot be written stays as it is.
    fs.accessSync(target, fs.constants.W_OK);
    keptMode = info.mode & 0o7777;
  }
  // 0o666 is the mode open() asks for a new file; the process umask applies to it.
  const tmp = openExclusiveSibling(parent, `.${path.basename(target)}.tmp.${process.pid}`, keptMode ?? 0o666);
  let tookName = false;
  try {
    writeAll(tmp.fd, content);
    if (keptMode !== undefined) fs.fchmodSync(tmp.fd, keptMode);
    fs.fsyncSync(tmp.fd);
    fs.closeSync(tmp.fd);
    tmp.fd = undefined;
    if (mode === 'create') {
      fs.closeSync(fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollowFlag()));
      tookName = true;
    }
    fs.renameSync(tmp.path, target);
  } catch (err) {
    if (tmp.fd !== undefined) {
      try {
        fs.closeSync(tmp.fd);
      } catch {
        /* already closed */
      }
    }
    try {
      fs.rmSync(tmp.path, { force: true });
    } catch {
      /* temp may not exist */
    }
    if (tookName) {
      try {
        fs.rmSync(target, { force: true });
      } catch {
        /* the empty file this call made stays; the error below is the one to report */
      }
    }
    throw err;
  }
}

/**
 * Backup path `/{dir}/.{filename}.backup.{unix_ms}` next to the target —
 * byte-for-byte the format atomic_write.rs::backup_path_for produces (Date.now()
 * is unix ms, matching Rust's duration_since(UNIX_EPOCH).as_millis()).
 * @param {string} target
 */
function backupPathFor(target) {
  return path.join(path.dirname(target), `.${path.basename(target)}.backup.${Date.now()}`);
}

/**
 * Allowed root prefixes (macOS/Linux), mirroring capabilities/default.json, and the
 * `picked` locations a caller adds.
 * @param {string[]} [picked]
 */
function allowedRoots(picked = []) {
  const declared = [
    os.homedir(), // $HOME/** (includes the app data dir under Application Support)
    os.tmpdir(), // $TEMP/**
    '/tmp',
    '/private/tmp',
    '/Volumes',
    '/Applications',
    process.resourcesPath, // $RESOURCE/** (approx)
    ...picked,
  ]
    .filter((r) => typeof r === 'string' && r.length > 0)
    .map((r) => path.resolve(r));

  // A root can itself live behind a symlink: on macOS `os.tmpdir()` is
  // `/var/folders/<…>/T` and `/var` links to `/private/var`. Callers hand us
  // the CANONICAL target of an approved path — the renderer pins every file
  // tool to `pathCheck.resolvedPath` — which is lexically OUTSIDE the
  // unresolved spelling of its own root, so the lexical gate below refused
  // reads and writes anywhere under the macOS temp dir. The hand-written
  // '/private/tmp' entry above patched exactly one instance of this; resolve
  // the rest instead. Both spellings name the same directory, so the canonical
  // containment check in assertAllowed() is unaffected.
  const resolved = declared.map((root) => {
    try {
      return fs.realpathSync.native(root);
    } catch {
      return root; // a root that does not exist cannot widen anything
    }
  });

  return [...new Set([...declared, ...resolved])];
}

function isPathWithin(candidate, root) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

const privateDirectories = new Set();
function protectMainDirectory(directory) {
  privateDirectories.add(canonicalizeForScope(directory).normalize('NFC').toLowerCase());
}

/**
 * Resolve every existing path component through the filesystem. For a
 * non-existent write target, resolve the nearest existing ancestor and append
 * only the still-missing lexical tail. A dangling symlink is rejected rather
 * than treated as a missing path: writing through it could otherwise create a
 * file outside the capability roots.
 *
 * `followFinalSymlink:false` is only for operations on the directory entry
 * itself (`lstat`, remove, rename). Parent components are always resolved.
 */
function canonicalizeForScope(resolvedPath, followFinalSymlink = true) {
  const norm = path.resolve(resolvedPath);
  let cursor = norm;
  const missingTail = [];

  if (!followFinalSymlink) {
    missingTail.unshift(path.basename(cursor));
    cursor = path.dirname(cursor);
  }

  for (;;) {
    let exists = false;
    try {
      fs.lstatSync(cursor);
      exists = true;
    } catch (err) {
      if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) throw err;
    }

    if (exists) {
      let real;
      try {
        real = fs.realpathSync.native(cursor);
      } catch (err) {
        throw new Error(
          `fs: cannot resolve path safely (dangling or inaccessible symlink): ${cursor}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
      return path.resolve(real, ...missingTail);
    }

    const parent = path.dirname(cursor);
    if (parent === cursor) {
      throw new Error(`fs: cannot resolve an existing ancestor for path: ${norm}`);
    }
    missingTail.unshift(path.basename(cursor));
    cursor = parent;
  }
}

function resolveValidatedPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new Error('fs: path must be a non-empty string');
  }
  if (rawPath.includes('\0')) throw new Error('fs: path must not contain NUL');
  if (Buffer.byteLength(rawPath, 'utf8') > 32 * 1024) {
    throw new Error('fs: path is too long');
  }
  return path.resolve(rawPath);
}

/**
 * Resolve a renderer policy-check path through every existing symlink while
 * preserving a missing write tail. The normal filesystem dispatcher still
 * performs its own independent check at operation time; this endpoint only
 * gives pathSafety the canonical value it needs to compare against the
 * narrower run/workspace authorization scope.
 */
function canonicalizeForPathPolicy(rawPath, followFinalSymlink = true) {
  const norm = resolveValidatedPath(rawPath);
  // 相对路径会被接到主进程 cwd 上，与渲染进程的策略判断不一致，直接拒绝
  if (!path.isAbsolute(rawPath)) throw new Error('fs: path must be an absolute path');
  // Windows capabilities intentionally remain broad, but policy decisions must
  // still see junction/reparse-point targets rather than the lexical spelling.
  if (process.platform === 'win32') return canonicalizeForScope(norm, followFinalSymlink);
  return assertAllowed(norm, { followFinalSymlink });
}

/** Inspect names only after the complete target passed the existing host scope. */
async function inspectPathNameComparison(rawPath, followFinalSymlink = true) {
  const canonicalPath = canonicalizeForPathPolicy(rawPath, followFinalSymlink);
  const lexicalPath = resolveValidatedPath(rawPath);
  const { readDirectoryNameComparison } = require('./nativeHelperManager.cjs');
  const directories = new Map();
  async function describe(targetPath) {
    const root = path.parse(targetPath).root;
    const names = targetPath.slice(root.length).split(path.sep).filter(Boolean);
    const components = [];
    let parent = root;
    for (const name of names) {
      let facts = directories.get(parent);
      if (!facts) {
        facts = fs.existsSync(parent)
          ? await readDirectoryNameComparison(parent)
          : { caseMode: 'unknown', directoryIdentity: null, platform: process.platform, filesystem: null, reason: 'missing-parent' };
        directories.set(parent, facts);
      }
      components.push({ name, parentPath: parent, ...facts });
      parent = path.join(parent, name);
    }
    return { path: targetPath, root, components };
  }
  const lexical = await describe(lexicalPath);
  const canonical = await describe(canonicalPath);
  for (const [directory, observed] of directories) {
    const present = fs.existsSync(directory);
    if (observed.caseMode === 'unknown') {
      if (present) throw new Error('fs: directory appeared while reading name comparison');
      continue;
    }
    if (!present) throw new Error('fs: directory disappeared while reading name comparison');
    const current = await readDirectoryNameComparison(directory);
    if (current.directoryIdentity !== observed.directoryIdentity || current.caseMode !== observed.caseMode
      || current.filesystem !== observed.filesystem) {
      throw new Error('fs: directory changed while reading name comparison');
    }
  }
  // The path must still resolve to the target whose names were inspected.
  if (canonicalizeForPathPolicy(rawPath, followFinalSymlink) !== canonicalPath) {
    throw new Error('fs: target changed while reading name comparison');
  }
  return { lexical, canonical };
}

/**
 * Refuse a path that escapes the capability scope either lexically or after
 * resolving symlinks. Checking only path.resolve() is insufficient: an allowed
 * `$HOME/link` can point at `/etc`, and `$HOME/link/passwd` remains lexically
 * under HOME while the actual file is not.
 *
 * No-op on Windows for scope parity with the existing Tauri
 * windows-extras.json (`**`). Windows OS confinement is handled by the
 * subsequent sandbox-launcher roadmap item.
 *
 * `picked` adds the files and folders the person picked in an open dialog
 * (`cloud/pickedLocations.cjs`) to the roots; the main process's private
 * folders stay refused within them. A path outside every root throws an
 * error with the code `outsideScope`.
 * @param {string} resolvedPath
 * @param {{ remove?: boolean; followFinalSymlink?: boolean; picked?: string[] }} [opts]
 * @returns {string} normalized absolute path
 */
function assertAllowed(resolvedPath, opts) {
  const norm = resolveValidatedPath(resolvedPath);
  if (privateDirectories.size) {
    const target = canonicalizeForScope(norm, opts?.followFinalSymlink !== false).normalize('NFC').toLowerCase();
    for (const directory of privateDirectories) {
      if (isPathWithin(target, directory) || ((opts?.remove || opts?.moveEntry) && isPathWithin(directory, target))) {
        throw new Error('fs: main-process directory is private');
      }
    }
  }
  if (process.platform === 'win32') return norm; // windows-extras.json = ** (allow-all)

  const roots = allowedRoots(opts?.picked);
  if (!roots.some((root) => isPathWithin(norm, root))) {
    throw Object.assign(new Error(`fs: path is outside the allowed scope: ${norm}`), { code: 'outsideScope' });
  }

  const canonical = canonicalizeForScope(norm, opts?.followFinalSymlink !== false);
  const canonicalRoots = roots.map((root) => canonicalizeForScope(root, true));
  if (!canonicalRoots.some((root) => isPathWithin(canonical, root))) {
    throw Object.assign(new Error(`fs: path escapes the allowed scope through a symlink: ${norm}`), { code: 'outsideScope' });
  }

  // remove had an explicit deny for the `.abu` data ROOT itself (its contents
  // are removable, the root dir is not) — protects all conversations/skills/
  // secrets from a single recursive wipe.
  if (opts?.remove && (path.basename(norm) === '.abu' || path.basename(canonical) === '.abu')) {
    throw new Error('fs: refusing to remove the .abu data root');
  }
  // Use the same canonical operation path that passed the scope check. For
  // entry operations this is canonical-parent + original basename; for all
  // following operations it is the real target path.
  return canonical;
}

/**
 * With no baseDir the path is used as given, so it must already be absolute:
 * path.resolve() would otherwise anchor it at main's cwd, which sits inside an
 * allowed root for a dev launch from the repo. Names the argument, never its
 * value.
 * @param {unknown} p
 * @param {number | undefined} baseDirNum
 * @param {string} key
 */
function assertAbsoluteWithoutBaseDir(p, baseDirNum, key) {
  if (baseDirNum == null && typeof p === 'string' && p.length > 0 && !path.isAbsolute(p)) {
    throw new Error(`fs: ${key} must be an absolute path when no baseDir is given`);
  }
}

/**
 * Resolve a frontend-supplied path against a Tauri BaseDirectory number (if
 * given) and enforce the capability scope. Lazily requires tauriHost.cjs
 * (which requires this module at its top level — a module-scope require here
 * would capture `undefined` for `baseDir` mid-load).
 * @param {import('electron').App} app
 * @param {string} p
 * @param {number | undefined} baseDirNum
 * @param {{ remove?: boolean; followFinalSymlink?: boolean; key?: string }} [opts]
 */
function resolveScoped(app, p, baseDirNum, opts) {
  assertAbsoluteWithoutBaseDir(p, baseDirNum, opts?.key ?? 'path');
  let resolved = p;
  if (baseDirNum != null) {
    const { baseDir } = require('./tauriHost.cjs');
    resolved = path.join(baseDir(app, baseDirNum), p);
  }
  return assertAllowed(resolved, opts);
}

/**
 * A timestamp on the wire, in the SAME integer milliseconds the real plugin
 * produces.
 *
 * Tauri's Rust `plugin:fs` builds every FileInfo timestamp with
 * `SystemTime::duration_since(UNIX_EPOCH).as_millis()` (`commands.rs:1721`),
 * and `as_millis()` **truncates** the sub-millisecond remainder. Node's
 * `Stats.mtime` is `new Date(Math.round(mtimeMs))` — it **rounds**. Shimming
 * the plugin with Node's `Date` therefore hands the frontend a value that is
 * one millisecond LATER than the plugin's for every file whose mtime has a
 * fractional part of .5 ms or more (measured: 11 of 20 freshly written files
 * on APFS).
 *
 * That one millisecond is not cosmetic: `upload_file` freezes the approved
 * file's identity from this value in the renderer gate and the main process
 * re-derives it with `Math.floor(stat.mtimeMs)` before sending the bytes
 * (`browserHost.cjs` `readApprovedUploadFile`). Rounding on one side and
 * flooring on the other made roughly half of all uploads of an UNCHANGED file
 * refuse themselves with 「changed on disk」 (acceptance F1).
 *
 * So the truncation happens here, once, at the only place that still sees the
 * float — not at each of the tiers that consume the value.
 */
function msecOrNull(ms) {
  if (!Number.isFinite(ms)) return null;
  const date = new Date(Math.floor(ms));
  // An out-of-range stamp makes an Invalid Date, whose `toISOString()` throws.
  // `dateOrNull` used to swallow that case by testing `getTime()`; keep doing so.
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Convert Node's fs.Stats into @tauri-apps/plugin-fs FileInfo wire shape. */
/**
 * plugin-fs's `FileInfo.readonly` is Rust's `std::fs::Permissions::readonly()`
 * — on Unix `mode & 0o222 == 0` (ANY write bit), on Windows the
 * `FILE_ATTRIBUTE_READONLY` attribute. `node:fs` synthesizes `mode` on Windows
 * from that same attribute, so ONE expression serves both; this used to
 * hardcode `false` on Windows, i.e. "no file is ever readonly".
 * `electron/fsHost.readonly.test.ts` pins it on both platforms (it runs on the
 * `test-windows` job too).
 *
 * ## Identity arrives as a bigint and goes out as a decimal string
 *
 * The stat behind this is taken with `{ bigint: true }`, so `dev` and `ino`
 * hold the whole 64-bit value the OS reported. An NTFS file id packs a record
 * sequence number above the record index and passes 2^53 once records have
 * been reused enough — 62 of 7621 files in a Windows install directory on this
 * machine — and the only number JSON has is the double. So the pair goes on
 * the wire as exact decimal strings, which is what a 64-bit id crossing JSON
 * is written as wherever the question is specified: protobuf's JSON mapping,
 * Google's Discovery type table, Discord snowflakes, every Chrome DevTools
 * Protocol handle. Upload approval freezes this value and compares it against
 * an `fstat` of the descriptor it reads from, so two ids one rounding step
 * apart stay two files. The decimal string also stretches to the 128-bit id
 * ReFS uses, where Microsoft states the 64-bit identifier is not guaranteed
 * unique.
 *
 * Every other field is a number on the wire and is converted back here. The
 * bigint `mtimeMs` is already whole truncated milliseconds, which is the value
 * Rust's `as_millis()` produces — see `msecOrNull`.
 * POSIX ownership/mode fields retain the existing platform behavior.
 */
function toFileInfo(info) {
  const unix = process.platform !== 'win32';
  return {
    isFile: info.isFile(),
    isDirectory: info.isDirectory(),
    isSymlink: info.isSymbolicLink(),
    size: Number(info.size),
    mtime: msecOrNull(Number(info.mtimeMs)),
    atime: msecOrNull(Number(info.atimeMs)),
    birthtime: msecOrNull(Number(info.birthtimeMs)),
    readonly: (info.mode & 0o222n) === 0n,
    fileAttributes: null,
    dev: fileIdText(info.dev, 0n),
    ino: fileIdText(info.ino, 1n),
    mode: unix ? Number(info.mode) : null,
    nlink: unix ? Number(info.nlink) : null,
    uid: unix ? Number(info.uid) : null,
    gid: unix ? Number(info.gid) : null,
    rdev: unix ? Number(info.rdev) : null,
    blksize: unix ? Number(info.blksize) : null,
    blocks: unix ? Number(info.blocks) : null,
  };
}

/**
 * One half of a file identity, exactly as the OS reported it.
 *
 * `minimum` is what the field means when it is absent: a device id of 0 is a
 * real device, a file id of 0 is a filesystem that does not number its files,
 * and the latter reaches the gate as `null` so an upload is refused for having
 * no identity rather than approved against a placeholder.
 */
function fileIdText(value, minimum) {
  return typeof value === 'bigint' && value >= minimum ? String(value) : null;
}

/**
 * @param {import('electron').App} app
 * @param {string} cmd
 * @param {{ args?: Record<string, unknown>; body?: unknown; headers?: Record<string, string> }} payload
 */
function fsDispatch(app, cmd, payload) {
  const { args, body, headers } = payload || {};
  const a = args || {};
  const baseOf = (o) => (o && o.baseDir != null ? o.baseDir : undefined);

  switch (cmd) {
    case 'plugin:fs|exists':
      // exists is a probe — a path outside scope simply "doesn't exist" to the
      // caller rather than throwing (Tauri's scope denial also surfaces as a
      // rejected probe, but false is the safer, less-crashy answer for a boot
      // existence check like enterprise/binding.json).
      try {
        return fs.existsSync(resolveScoped(app, a.path, baseOf(a.options)));
      } catch {
        return false;
      }

    case 'plugin:fs|read_text_file':
    case 'plugin:fs|read_file':
      // Return the raw bytes as a Buffer (a Uint8Array) — the frontend api does
      // `Uint8Array.from(arr)` + (text) TextDecoder. Returning the Buffer
      // directly (vs spreading to a number[]) avoids the ~8× memory blow-up and
      // giant structured-clone of a big file. read_file (binary) shares this —
      // it was missing before (image rehydration / skill unzip / share bundle).
      return fs.readFileSync(resolveScoped(app, a.path, baseOf(a.options)));

    // `{ bigint: true }` for both: ONE stat whose file id is the whole 64-bit
    // value. Taking a second, plain stat for the other fields would be a
    // second observation of a path that can change between the two.
    case 'plugin:fs|stat':
      return toFileInfo(
        fs.statSync(resolveScoped(app, a.path, baseOf(a.options)), { bigint: true })
      );

    case 'plugin:fs|lstat':
      return toFileInfo(
        fs.lstatSync(
          resolveScoped(app, a.path, baseOf(a.options), { followFinalSymlink: false }),
          { bigint: true }
        )
      );

    case 'plugin:fs|read_dir':
      return fs
        .readdirSync(resolveScoped(app, a.path, baseOf(a.options)), { withFileTypes: true })
        .map((d) => ({
          name: d.name,
          isDirectory: d.isDirectory(),
          isFile: d.isFile(),
          isSymlink: d.isSymbolicLink(),
        }));

    case 'plugin:fs|mkdir':
      fs.mkdirSync(resolveScoped(app, a.path, baseOf(a.options)), {
        recursive: !!(a.options && a.options.recursive),
      });
      return null;

    case 'plugin:fs|remove':
      fs.rmSync(resolveScoped(app, a.path, baseOf(a.options), {
        remove: true,
        followFinalSymlink: false,
      }), {
        recursive: !!(a.options && a.options.recursive),
        force: false,
      });
      return null;

    case 'plugin:fs|rename': {
      // RenameOptions carries oldPathBaseDir/newPathBaseDir — NOT baseDir.
      const o = a.options || {};
      const oldResolved = resolveScoped(app, a.oldPath, o.oldPathBaseDir, {
        followFinalSymlink: false,
        moveEntry: true,
        key: 'oldPath',
      });
      const newResolved = resolveScoped(app, a.newPath, o.newPathBaseDir, {
        followFinalSymlink: false,
        moveEntry: true,
        key: 'newPath',
      });
      fs.renameSync(oldResolved, newResolved);
      return null;
    }

    case 'plugin:fs|copy_file': {
      // CopyFileOptions carries fromPathBaseDir/toPathBaseDir — NOT baseDir.
      const o = a.options || {};
      const fromResolved = resolveScoped(app, a.fromPath, o.fromPathBaseDir, { key: 'fromPath' });
      const toResolved = resolveScoped(app, a.toPath, o.toPathBaseDir, { key: 'toPath' });
      fs.copyFileSync(fromResolved, toResolved);
      return null;
    }

    case 'plugin:fs|write_text_file':
    case 'plugin:fs|write_file': {
      // RAW-BODY form: path + options in headers, bytes in body.
      const h = headers || {};
      const p = decodeURIComponent(h.path);
      const options = JSON.parse(h.options || '{}');
      const resolved = resolveScoped(app, p, options.baseDir);
      const buf = Buffer.from(body);
      // The open decides create/createNew — see openForPluginWrite — so there
      // is no check-then-write window for either: a file that appears after a
      // probe is never overwritten, and one deleted after a probe is never
      // recreated.
      let fd;
      try {
        fd = openForPluginWrite(resolved, options);
      } catch (err) {
        // Keep the messages callers already see; the open, not a probe, is what
        // produced the errno.
        if (options.createNew && err && err.code === 'EEXIST') {
          throw new Error(`fs: file already exists and createNew is set: ${resolved}`);
        }
        if (options.create === false && err && err.code === 'ENOENT') {
          throw new Error(`fs: file does not exist and create is false: ${resolved}`);
        }
        throw err;
      }
      let written = false;
      let created;
      try {
        if (options.createNew) created = fstatIdentitySync(fd, fs);
        // The plugin's `truncate = !append`. Every other path got it from its
        // open flags; create:false could not carry `O_TRUNC` (see above), and
        // an append needs no truncation at all, so this is the only leftover.
        if (options.create === false && !options.createNew && !options.append) {
          fs.ftruncateSync(fd, 0);
        }
        writeAll(fd, buf);
        written = true;
      } finally {
        fs.closeSync(fd);
        if (!written && created && fs.existsSync(resolved)) {
          const current = lstatIdentitySync(resolved, fs);
          if (sameIdentity(current, created)) fs.unlinkSync(resolved);
        }
      }
      return null;
    }

    // ── Custom write commands (F1a) — bare names, plain-JSON args, absolute
    // paths (no baseDir). Same scope guard as plugin:fs above. ──

    case 'append_file_text': {
      // Native O(1) append: mkdir parent + open in append mode + write only
      // `data`. Mirrors append_file.rs::append_sync. The message-JSONL hot path.
      // Raw form (#549): the validated UTF-8 bytes arrive in `body` — it is a
      // Buffer only when securityBoundary's validateTextRawBody produced it.
      const resolved = resolveScoped(app, a.path, undefined);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      fs.appendFileSync(resolved, Buffer.isBuffer(body) ? body : String(a.data));
      return null;
    }

    case 'atomic_write_text': {
      writeAtomic(
        resolveScoped(app, a.path, undefined),
        Buffer.isBuffer(body) ? body : String(a.content),
      );
      return null;
    }

    case 'write_file_atomic': {
      // securityBoundary.validateAtomicFileWrite gave the decoded path, the
      // mode and the bytes as a Buffer.
      writeFileAtomic(resolveScoped(app, a.path, undefined), body, a.mode);
      return null;
    }

    case 'atomic_write_with_backup': {
      // Copy any existing target to a timestamped backup, THEN atomic-write. If
      // the write fails the original is intact (we only copied) and we remove
      // the now-orphaned backup. Returns snake_case {wrote, backup_path} to match
      // the Rust struct the frontend's atomicFs.ts decodes.
      const resolved = resolveScoped(app, a.path, undefined);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      let backupPath = null;
      if (fs.existsSync(resolved)) {
        const backupPrefix = path.basename(backupPathFor(resolved));
        backupPath = copyToExclusiveSibling(resolved, path.dirname(resolved), backupPrefix);
      }
      try {
        writeAtomic(resolved, String(a.content));
      } catch (err) {
        if (backupPath) {
          try {
            fs.rmSync(backupPath, { force: true });
          } catch {
            /* best-effort */
          }
        }
        throw err;
      }
      return { wrote: true, backup_path: backupPath };
    }

    case 'restore_from_backup': {
      // Restore target from a prior backup; the backup is consumed (renamed
      // away). Cross-device rename falls back to copy + unlink. Mirrors
      // atomic_write.rs::restore_from_backup.
      const targetPath = resolveScoped(app, a.target, undefined, {
        followFinalSymlink: false,
        key: 'target',
      });
      const backupPath = resolveScoped(app, a.backup, undefined, {
        followFinalSymlink: false,
        key: 'backup',
      });
      if (!fs.existsSync(backupPath)) {
        throw new Error(`backup not found: ${a.backup}`);
      }
      const backupInfo = fs.lstatSync(backupPath);
      if (backupInfo.isSymbolicLink() || !backupInfo.isFile()) {
        throw new Error(`restore source must be a regular file: ${a.backup}`);
      }
      try {
        fs.renameSync(backupPath, targetPath);
      } catch (err) {
        if (err && err.code === 'EXDEV') {
          const restoreTmp = copyToExclusiveSibling(
            backupPath,
            path.dirname(targetPath),
            `.${path.basename(targetPath)}.restore.${process.pid}`
          );
          try {
            // Rename replaces the target directory entry itself, so an existing
            // target symlink is removed rather than followed.
            fs.renameSync(restoreTmp, targetPath);
            fs.rmSync(backupPath, { force: true });
          } catch (copyErr) {
            try {
              fs.rmSync(restoreTmp, { force: true });
            } catch {
              /* best-effort */
            }
            throw copyErr;
          }
        } else {
          throw err;
        }
      }
      return null;
    }

    case 'cleanup_old_backups': {
      // Remove `.*.backup.*` files in `dir` older than ttl_hours. Only touches
      // files matching that pattern, so arbitrary user files are never removed.
      // A per-file removal error is logged and skipped, not fatal. Returns the
      // count removed. Mirrors atomic_write.rs::cleanup_old_backups.
      const dir = resolveScoped(app, a.dir, undefined, { key: 'dir' });
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        return 0; // dir may not exist yet on first run — silent success
      }
      // The frontend (atomicFs.ts:89) sends camelCase `ttlHours` — Tauri
      // auto-cased it to the Rust `ttl_hours` param, but Electron's raw IPC does
      // not, so read the wire key. (Reading `ttl_hours` gave undefined → NaN →
      // 0 → every .*.backup.* deleted on each cleanup — the restore safety net.)
      // Accept the snake_case form too for defensiveness.
      const ttlHours = Number(a.ttlHours ?? a.ttl_hours);
      if (!Number.isFinite(ttlHours) || ttlHours < 0) {
        throw new Error('cleanup_old_backups: ttlHours must be a non-negative finite number');
      }
      const ttlMs = ttlHours * 3600 * 1000;
      const now = Date.now();
      let removed = 0;
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith('.') || !name.includes('.backup.')) continue;
        const full = path.join(dir, name);
        let mtimeMs;
        try {
          mtimeMs = fs.statSync(full).mtimeMs;
        } catch {
          continue;
        }
        if (now - mtimeMs > ttlMs) {
          try {
            fs.rmSync(full, { force: true });
            removed++;
          } catch (err) {
            console.error(`[fsHost] backup cleanup skipped ${full}: ${err && err.message}`);
          }
        }
      }
      return removed;
    }

    default:
      return FS_MISS;
  }
}

module.exports = {
  protectMainDirectory,
  fsDispatch,
  FS_MISS,
  assertAbsoluteWithoutBaseDir,
  assertAllowed,
  canonicalizeForScope,
  canonicalizeForPathPolicy,
  inspectPathNameComparison,
  toFileInfo,
};
