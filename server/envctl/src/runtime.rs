use abu_envctl::{CgroupState, ExpectedEnvironment, Id, ImageKind, Kind, Request, TASK_GID, TASK_UID, Workspace, cgroup_state, checked_directory, oci_config, persist, set_aside};
use crate::relay::Relay;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, fmt, fs::{self, File, Permissions}, io::{self, Read, Write}, os::{fd::{AsRawFd, OwnedFd}, unix::{fs::{MetadataExt, PermissionsExt}, net::UnixStream}}, path::{Path, PathBuf}, process::{Child, Command, ExitStatus, Stdio}, sync::{Arc, Mutex}, thread, time::{Duration, Instant}};

const DATA: &str = "/var/lib/abu";
// Only the root installer can replace the executable used by this service.
const RUNSC: &str = "/opt/abu/bin/runsc";
const STATE: &str = "/run/abu-envctl/runsc";
// Bundles of deleted environments wait here, on the file system of the bundles, for their deletion.
// An environment identifier holds no dot, so no bundle takes this name.
const REMOVED: &str = "/var/lib/abu/envs/.removed";
const CGROUP: &str = "/sys/fs/cgroup/system.slice/abu-envctl.service";

/// How long a runsc call may take. `runsc create` boots the sandbox and its gofer in a few seconds,
/// and `list`, `start`, `pause`, `resume` and `delete` finish within about a second while the
/// sandbox answers. A minute leaves a host under heavy load many times that, and a sandbox that
/// stops answering holds up its own environment no longer than that.
const RUNSC_LIMIT: Duration = Duration::from_secs(60);
/// How long `mount`, `umount`, `mountpoint`, `findmnt`, `chattr` and `setquota` may take: they
/// finish in milliseconds on local filesystems.
const TOOL_LIMIT: Duration = Duration::from_secs(60);
/// How long the kernel may take to end an environment's processes after `cgroup.kill`: it sends
/// SIGKILL to each at once, and they end when next scheduled.
const KILL_LIMIT: Duration = Duration::from_secs(10);
/// How much a call may write to stdout and to stderr each. `runsc list` of a host full of
/// environments and the error text of any tool stay far below it; more means the call misbehaves.
const OUTPUT_LIMIT: usize = 16 << 20;
const POLL: Duration = Duration::from_millis(10);
/// How much of one line of a sandbox's errors the log takes; the rest of the line is read and passed over.
const ERROR_LINE_LIMIT: usize = 8 << 10;
/// How much of one sandbox's errors the log takes in all, the environment's prefix of each line
/// included. gVisor reports a failure in a few lines, far below it.
const ERROR_TOTAL_LIMIT: usize = 1 << 20;

/// Where envctl writes what it did and what sandboxes report: the service's journal.
pub type Log = Arc<Mutex<dyn Write + Send>>;

/// The runsc executable, the cgroup that holds the environments' cgroups, how long a runsc call
/// may take, and the log.
pub struct Host {
    pub runsc: PathBuf,
    pub cgroup: PathBuf,
    pub limit: Duration,
    pub log: Log,
    pub elapsed: Box<dyn Fn(&Instant) -> Duration + Send + Sync>,
}

impl Host {
    pub fn installed() -> Self {
        Self { runsc: RUNSC.into(), cgroup: CGROUP.into(), limit: RUNSC_LIMIT, log: Arc::new(Mutex::new(io::stderr())), elapsed: Box::new(Instant::elapsed) }
    }

    fn output(&self, args: &[&str]) -> io::Result<Vec<u8>> {
        run_with_clock(self.runsc().args(args), self.limit, &self.elapsed)
    }

    /// With directfs, the sentry holds a host descriptor for every file it has looked up and every
    /// directory above one in use, so a task that goes deep enough uses up the sandbox's descriptors
    /// and the sandbox stops answering runsc. Without it the gofer holds them, and a task that uses
    /// them up gets errors from its own file operations only.
    pub fn runsc(&self) -> Command {
        let mut cmd = command(&self.runsc);
        cmd.args(["--root", STATE, "--platform=systrap", "--network=none", "--overlay2=none", "--directfs=false"]);
        cmd
    }
}

fn command(exe: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = Command::new(exe);
    command.env_clear().env("PATH", "/usr/sbin:/usr/bin:/sbin:/bin").env("LC_ALL", "C");
    command
}

/// A process that did not finish within its time limit and was ended.
#[derive(Debug)]
struct TimedOut(String);

impl fmt::Display for TimedOut {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result { formatter.write_str(&self.0) }
}

impl std::error::Error for TimedOut {}

#[cfg(test)]
pub fn timed_out(error: &io::Error) -> bool { error.get_ref().is_some_and(|inner| inner.is::<TimedOut>()) }

/// The program and the last arguments of a call, for its errors.
fn describe(program: &Command) -> String {
    let name = Path::new(program.get_program()).file_name().unwrap_or_default().to_string_lossy();
    let args: Vec<_> = program.get_args().map(|arg| arg.to_string_lossy()).collect();
    let call = args.iter().rev().take(3).rev().map(|arg| arg.as_ref()).collect::<Vec<_>>().join(" ");
    format!("{name} {call}")
}

fn past_limit(program: &Command, limit: Duration) -> io::Error {
    io::Error::new(io::ErrorKind::TimedOut, TimedOut(format!("{} did not finish within {} s and was ended", describe(program), limit.as_secs())))
}

/// Starts `cmd` in a process group of its own, so that what it starts can be ended with it.
fn spawn(cmd: &mut Command) -> io::Result<Child> {
    use std::os::unix::process::CommandExt;
    cmd.process_group(0).spawn()
}

/// Whether `child` has exited. It stays unreaped, so its process ID, which names its group, is not
/// given to another process before `end` or `wait`.
fn exited(child: &Child) -> io::Result<bool> {
    use rustix::process::{Pid, WaitId, WaitIdOptions, waitid};
    Ok(waitid(WaitId::Pid(Pid::from_child(child)), WaitIdOptions::EXITED | WaitIdOptions::NOHANG | WaitIdOptions::NOWAIT)?.is_some())
}

// XNU's pgrp_iterate skips a process as soon as proc_find loses it, before waitid
// can report its exit. After reaping, only an absent group rules out a denied member.
#[cfg(target_os = "macos")]
fn confirm_group_exit(
    mut reaped: impl FnMut() -> io::Result<bool>,
    probe_group: impl FnOnce() -> rustix::io::Result<()>,
    mut poll: impl FnMut() -> bool,
) -> io::Result<()> {
    use rustix::io::Errno;
    while !reaped()? {
        if !poll() { return Err(Errno::PERM.into()); }
    }
    match probe_group() {
        Err(Errno::SRCH) => Ok(()),
        Ok(()) => Err(Errno::PERM.into()),
        Err(error) => Err(error.into()),
    }
}

/// Ends `child` with every process left in its group, and reaps it.
fn end(child: &mut Child) -> io::Result<()> {
    use rustix::{io::Errno, process::{Pid, Signal, kill_process_group}};
    let pid = Pid::from_child(child);
    match kill_process_group(pid, Signal::KILL) {
        Ok(()) | Err(Errno::SRCH) => {}
        #[cfg(target_os = "macos")]
        Err(Errno::PERM) => {
            use rustix::process::{test_kill_process, test_kill_process_group};
            // `child` is unreaped, so its process ID is not reused: ESRCH means it is in the
            // same exit window, and only another error is a refusal.
            match test_kill_process(pid) {
                Ok(()) | Err(Errno::SRCH) => {}
                Err(error) => return Err(error.into()),
            }
            let started = Instant::now();
            return confirm_group_exit(
                || Ok(child.try_wait()?.is_some()),
                || test_kill_process_group(pid),
                || {
                    let left = KILL_LIMIT.saturating_sub(started.elapsed());
                    if left.is_zero() { return false; }
                    thread::sleep(POLL.min(left));
                    true
                },
            );
        }
        #[cfg(not(target_os = "macos"))]
        Err(Errno::PERM) if exited(child)? => {}
        Err(error) => return Err(error.into()),
    }
    child.wait()?;
    Ok(())
}

/// Waits for `child`, started by `spawn`, for at most `limit`; past it, ends its process group.
fn finish(mut child: Child, limit: Duration, program: &Command) -> io::Result<ExitStatus> {
    let started = Instant::now();
    while !exited(&child)? {
        if started.elapsed() >= limit {
            end(&mut child)?;
            return Err(past_limit(program, limit));
        }
        thread::sleep(POLL);
    }
    child.wait()
}

/// What a call writes to one of its pipes, read up to one byte past `OUTPUT_LIMIT`.
struct Output { reader: Option<thread::JoinHandle<io::Result<Vec<u8>>>>, bytes: Option<Vec<u8>> }

impl Output {
    fn read(pipe: impl Read + Send + 'static) -> Self {
        let reader = thread::spawn(move || -> io::Result<Vec<u8>> {
            let mut bytes = Vec::new();
            pipe.take(OUTPUT_LIMIT as u64 + 1).read_to_end(&mut bytes)?;
            Ok(bytes)
        });
        Self { reader: Some(reader), bytes: None }
    }

    /// Whether the pipe was read to its end or past the limit.
    fn done(&mut self) -> io::Result<bool> {
        if self.reader.as_ref().is_some_and(thread::JoinHandle::is_finished) {
            self.bytes = Some(self.reader.take().unwrap().join().unwrap()?);
        }
        Ok(self.bytes.is_some())
    }

    fn too_long(&self) -> bool { self.bytes.as_ref().is_some_and(|bytes| bytes.len() > OUTPUT_LIMIT) }
}

/// Runs `cmd` and returns its output. The limit counts from its start until it has exited and
/// both its pipes are closed, so a process it left holding them is ended with it at the limit, as
/// is a call that writes more than `OUTPUT_LIMIT`.
fn run(cmd: &mut Command, limit: Duration) -> io::Result<Vec<u8>> {
    run_with_clock(cmd, limit, Instant::elapsed)
}

fn run_with_clock(cmd: &mut Command, limit: Duration, elapsed: impl Fn(&Instant) -> Duration) -> io::Result<Vec<u8>> {
    let started = Instant::now();
    let mut child = spawn(cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()))?;
    let (mut stdout, mut stderr) = (Output::read(child.stdout.take().unwrap()), Output::read(child.stderr.take().unwrap()));
    let waited = (|| -> io::Result<bool> {
        loop {
            let read = stdout.done()? & stderr.done()?;
            if stdout.too_long() || stderr.too_long() { return Ok(false); }
            if read && exited(&child)? { return Ok(true); }
            if elapsed(&started) >= limit { return Err(past_limit(cmd, limit)); }
            thread::sleep(POLL);
        }
    })();
    if !matches!(waited, Ok(true)) {
        end(&mut child)?;
        waited?;
        return Err(io::Error::other(format!("{} wrote more than {} MiB of output and was ended", describe(cmd), OUTPUT_LIMIT >> 20)));
    }
    let status = child.wait()?;
    if !status.success() { return Err(io::Error::other(format!("{status}: {}", String::from_utf8_lossy(&stderr.bytes.unwrap())))); }
    Ok(stdout.bytes.unwrap())
}

fn protected(dir: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(dir)?;
    if dir.canonicalize()? != dir || !metadata.is_dir() || metadata.uid() != 0 || metadata.mode() & 0o022 != 0 {
        return Err(io::Error::other(format!("Expected root-controlled directory: {}", dir.display())));
    }
    Ok(())
}

// A program the helper hands to environments: a file of its own that only its owner can change.
fn installed_program(path: &Path, owner: u32) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if path.canonicalize()? != path || !metadata.is_file() || metadata.uid() != owner || metadata.nlink() != 1 ||
        metadata.mode() & 0o022 != 0 || metadata.mode() & 0o111 != 0o111 {
        return Err(io::Error::other(format!("Expected an installed program: {}", path.display())));
    }
    Ok(())
}

fn protected_entries(dir: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(dir)?;
    if dir.canonicalize()? != dir || !meta.is_dir() || meta.uid() != 0 || (meta.mode() & 0o022 != 0 && meta.mode() & 0o1000 == 0) {
        return Err(io::Error::other("Expected root-owned directory with protected entries"));
    }
    Ok(())
}

fn ensure_directory(path: &Path) -> io::Result<()> {
    if !path.try_exists()? { fs::create_dir(path)?; }
    protected(path)
}

// The upper directory is the root directory inside the environment. The task user owns it, as it
// owns every entry of the image, so package managers can create and remove top-level entries.
// Its name lives in the root-controlled bundle, which keeps the entry itself out of the task's reach.
fn ensure_task_root(path: &Path, uid: u32, gid: u32, require_existing: bool) -> io::Result<()> {
    if !require_existing && !path.try_exists()? { fs::create_dir(path)?; }
    if path.canonicalize()? != path || !fs::symlink_metadata(path)?.is_dir() {
        return Err(io::Error::other(format!("Expected a directory: {}", path.display())));
    }
    std::os::unix::fs::lchown(path, Some(uid), Some(gid))?;
    fs::set_permissions(path, Permissions::from_mode(0o755))
}

// The places the runtime mounts on, relative to the environment's root directory, and whether each is a file.
const MOUNT_POINTS: [(&str, bool); 3] = [("workspace", false), ("opt/abu-skills", false), ("usr/local/bin/envd", true)];
const REPLACED_PREFIX: &str = ".abu-replaced-";

const OPEN_DIRECTORY: rustix::fs::OFlags = rustix::fs::OFlags::RDONLY.union(rustix::fs::OFlags::DIRECTORY)
    .union(rustix::fs::OFlags::NOFOLLOW).union(rustix::fs::OFlags::CLOEXEC);

// The task owns its root file system and can leave a link or another kind of entry where a mount
// belongs. Each step of the path becomes a real directory of that file system again, and the last
// one the directory or file the mount covers. An entry of another kind moves to a spare name beside
// it and stays the task's, so the cost is the same whatever the task put below it. Every step is
// taken from the directory opened before it and no step follows a link, so every change stays
// inside the mounted root, also when an account that can write there swaps an entry meanwhile.
fn restore_mount_point(root: &Path, relative: &str, file: bool, uid: u32, gid: u32) -> io::Result<()> {
    use rustix::{fs::{AtFlags, CWD, FileType, openat, statat}, io::Errno};
    let mut parent = openat(CWD, root, OPEN_DIRECTORY, rustix::fs::Mode::empty())?;
    let mut parts = relative.split('/').peekable();
    while let Some(part) = parts.next() {
        let directory = parts.peek().is_some() || !file;
        match statat(&parent, part, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(found) => {
                let kind = FileType::from_raw_mode(found.st_mode);
                if kind == if directory { FileType::Directory } else { FileType::RegularFile } {
                    if directory { parent = openat(&parent, part, OPEN_DIRECTORY, rustix::fs::Mode::empty())?; }
                    continue;
                }
                set_aside_at(&parent, part)?;
            }
            Err(Errno::NOENT) => (),
            Err(error) => return Err(error.into()),
        }
        let created = create_owned(&parent, part, directory, uid, gid)?;
        if directory { parent = created; }
    }
    Ok(())
}

// Creates `name` in `parent` and gives it to the task through the opened entry: a link that takes
// its place after it was made is refused, and nothing it points to changes.
fn create_owned(parent: &OwnedFd, name: &str, directory: bool, uid: u32, gid: u32) -> io::Result<OwnedFd> {
    use rustix::fs::{Gid, Mode, OFlags, Uid, fchmod, fchown, mkdirat, openat};
    let mode = Mode::from_raw_mode(0o755);
    let created = if directory {
        mkdirat(parent, name, mode)?;
        openat(parent, name, OPEN_DIRECTORY, Mode::empty())?
    } else {
        openat(parent, name, OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC, mode)?
    };
    fchown(&created, Some(Uid::from_raw(uid)), Some(Gid::from_raw(gid)))?;
    fchmod(&created, mode)?;
    Ok(created)
}

// Moves `name` of `parent` to a spare name beside it, never over another entry.
fn set_aside_at(parent: &OwnedFd, name: &str) -> io::Result<()> {
    use rustix::{fs::{RenameFlags, renameat_with}, io::Errno};
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(io::Error::other)?.as_nanos();
    for attempt in 0..16 {
        match renameat_with(parent, name, parent, format!("{REPLACED_PREFIX}{stamp}-{attempt}"), RenameFlags::NOREPLACE) {
            Err(Errno::EXIST) => continue,
            result => return result.map_err(io::Error::from),
        }
    }
    Err(io::Error::other(format!("No spare name beside {name}")))
}

// With redirect_dir off on every kernel, renaming a directory of the image answers EXDEV, so a task
// cannot move aside a directory of the image that holds a mount point.
fn overlay_options(lower: &Path, bundle: &Path) -> String {
    format!("lowerdir={},upperdir={}/upper,workdir={}/work,redirect_dir=off", lower.display(), bundle.display(), bundle.display())
}

fn is_task_root(root: &fs::Metadata, uid: u32, gid: u32) -> bool {
    root.is_dir() && root.uid() == uid && root.gid() == gid && root.mode() & 0o7777 == 0o755
}

fn mounted(path: &Path) -> io::Result<bool> {
    let mut cmd = command("/usr/bin/mountpoint");
    cmd.arg("--quiet").arg(path).stdin(Stdio::null());
    match finish(spawn(&mut cmd)?, TOOL_LIMIT, &cmd)?.code() {
        Some(0) => Ok(true), Some(32) => Ok(false), _ => Err(io::Error::other("Cannot inspect mountpoint")),
    }
}

#[derive(Deserialize)]
struct FindMount { filesystems: Vec<Filesystem> }
#[derive(Deserialize)]
struct Filesystem { target: PathBuf, options: String, fstype: String }

/// With project quotas, the writable layer and the task folder (`workspace`; a shared cloud folder
/// is counted on its own) share one project, so the quota limits and measures both together.
/// This part allocates the project, holding `projects` only while it reads and writes the counter
/// all environments share; `Quota::apply` walks the task folder.
fn prepare_quota(projects: &Mutex<()>, bundle: &Path, upper_bytes: u64, workspace: Option<&File>) -> io::Result<Option<Quota>> {
    let Some(target) = project_filesystem(bundle)? else { return Ok(None) };
    let marker = bundle.join("project-id");
    // A new project is recorded in the bundle by `Quota::apply`, after the task folder's size.
    let project: u32 = if marker.try_exists()? {
        serde_json::from_slice(&std::fs::read(&marker)?)?
    } else {
        // Allocate from the service's reserved project range.
        let _counter = projects.lock().unwrap();
        let counter = Path::new(DATA).join("envs/.next-project");
        let id: u32 = if counter.try_exists()? { serde_json::from_slice(&std::fs::read(&counter)?)? } else { 0x4000_0000 };
        let next = id.checked_add(1).ok_or_else(|| io::Error::other("Project IDs exhausted"))?;
        persist(&counter, &serde_json::to_vec(&next)?)?;
        id
    };
    for subdir in ["upper", "work"] {
        run(command("/usr/bin/chattr").args(["-p", &project.to_string(), "+P"]).arg(bundle.join(subdir)), TOOL_LIMIT)?;
    }
    Ok(Some(Quota {
        bundle: bundle.to_path_buf(), target, project, upper_bytes,
        workspace: workspace.map(File::try_clone).transpose()?,
    }))
}

/// The mount point of the filesystem that holds `bundle`, when it keeps project quotas.
fn project_filesystem(bundle: &Path) -> io::Result<Option<PathBuf>> {
    let bytes = run(command("/usr/bin/findmnt").args(["--json", "--output", "TARGET,OPTIONS,FSTYPE", "--target"]).arg(bundle), TOOL_LIMIT)?;
    let info: FindMount = serde_json::from_slice(&bytes)?;
    let [fs] = info.filesystems.as_slice() else { return Err(io::Error::other("Ambiguous filesystem")); };
    if !fs.options.split(',').any(|option| matches!(option, "prjquota" | "pquota")) { return Ok(None); }
    if !matches!(fs.fstype.as_str(), "ext4" | "xfs") { return Err(io::Error::other("Unsupported project quota filesystem")); }
    Ok(Some(fs.target.clone()))
}

fn set_project_limit(target: &Path, project: u32, upper_bytes: u64, workspace_bytes: u64) -> io::Result<()> {
    let limit = abu_envctl::project_limit_kib(upper_bytes, workspace_bytes).to_string();
    run(command("/usr/sbin/setquota").args(["-P", &project.to_string(), "0", &limit, "0", "0"]).arg(target), TOOL_LIMIT)?;
    Ok(())
}

/// The project quota of an environment that `Runtime::create` set up and that still waits for its
/// limit and its task folder.
pub struct Quota { bundle: PathBuf, target: PathBuf, project: u32, upper_bytes: u64, workspace: Option<File> }

impl Quota {
    /// The task folder's contents when the environment was created are charged to the project as
    /// well, so the limit adds them to the writable layer's room: see `record_project`.
    fn apply(self) -> io::Result<()> {
        let initial = abu_envctl::record_project(&self.bundle, self.project, self.upper_bytes, || match &self.workspace {
            None => Ok(0),
            Some(workspace) => abu_envctl::allocated_bytes(workspace.try_clone()?),
        })?;
        set_project_limit(&self.target, self.project, self.upper_bytes, initial)?;
        if let Some(workspace) = self.workspace { assign_project(workspace, self.project)?; }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
use abu_envctl::assign_project;
#[cfg(not(target_os = "linux"))]
fn assign_project(_: File, _: u32) -> io::Result<()> {
    Err(io::Error::new(io::ErrorKind::Unsupported, "Project quotas require Linux"))
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(try_from = "StoredBinding")]
struct Binding {
    #[serde(rename = "envId", skip_serializing_if = "Option::is_none")]
    env_id: Option<Id>,
    #[serde(rename = "conversationId", skip_serializing_if = "Option::is_none")]
    conversation_id: Option<Id>,
    workspace: Workspace, image: Id, image_kind: ImageKind, isolated_accounts: bool,
}

#[derive(Deserialize)]
struct StoredBinding {
    #[serde(rename = "envId")]
    env_id: Option<Id>,
    #[serde(rename = "conversationId")]
    conversation_id: Option<Id>,
    workspace: Workspace, image: Id, image_kind: ImageKind, isolated_accounts: Option<bool>,
}

impl StoredBinding {
    /// The record as written. `isolated_accounts` is false for a bundle created before the
    /// task and browser accounts were separate.
    fn recorded(self) -> Binding {
        Binding { env_id: self.env_id, conversation_id: self.conversation_id, workspace: self.workspace,
            image: self.image, image_kind: self.image_kind, isolated_accounts: self.isolated_accounts == Some(true) }
    }
}

impl TryFrom<StoredBinding> for Binding {
    type Error = &'static str;

    fn try_from(stored: StoredBinding) -> Result<Self, Self::Error> {
        if stored.isolated_accounts != Some(true) {
            return Err("Incompatible binding.json: isolated_accounts must be true. Delete and recreate the environment with isolated task and browser accounts.");
        }
        Ok(stored.recorded())
    }
}

impl Binding {
    fn new(id: &Id, workspace: Workspace, image: Id, image_kind: ImageKind) -> Self {
        Self { env_id: Some(id.clone()), conversation_id: Some(id.clone()), workspace, image, image_kind, isolated_accounts: true }
    }
}

// Task identifiers are conversation identifiers. A pre-v2 bundle recorded its
// identifier in the root-controlled OCI configuration next to its binding.
fn owned_binding(id: &Id, bundle: &Path) -> io::Result<Option<Binding>> {
    let saved = bundle.join("binding.json");
    if !saved.try_exists()? || !fs::symlink_metadata(&saved)?.is_file() { return Ok(None); }
    let mut binding = serde_json::from_slice::<StoredBinding>(&fs::read(saved)?)?.recorded();
    if binding.env_id.is_none() && binding.conversation_id.is_none() {
        let config = bundle.join("config.json");
        if !config.try_exists()? || !fs::symlink_metadata(&config)?.is_file() { return Ok(None); }
        let config: serde_json::Value = serde_json::from_slice(&fs::read(config)?)?;
        if config["linux"]["cgroupsPath"] != format!("/system.slice/abu-envctl.service/{}", id.get()) { return Ok(None); }
        binding.env_id = Some(id.clone());
        binding.conversation_id = Some(id.clone());
    }
    Ok((binding.env_id.as_ref() == Some(id) && binding.conversation_id.as_ref() == Some(id)).then_some(binding))
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum EnvironmentStatus {
    Running, Paused, Reclaimed, Missing, Foreign, Changed { recorded: ExpectedEnvironment },
}

#[derive(Deserialize)]
struct Container { id: String, status: Option<String> }

fn environment_status(id: &Id, bundle: &Path, state: Option<&str>, expected: &ExpectedEnvironment) -> io::Result<EnvironmentStatus> {
    use EnvironmentStatus::*;
    let Some(binding) = owned_binding(id, bundle)? else {
        return Ok(if state.is_some() || bundle.try_exists()? { Foreign } else { Missing });
    };
    let isolated_accounts = binding.isolated_accounts;
    let recorded = ExpectedEnvironment { workspace: binding.workspace, image_version: binding.image, image_kind: binding.image_kind };
    // An environment from before the isolated accounts is replaced like one with other parameters.
    if recorded != *expected || !isolated_accounts { return Ok(Changed { recorded }); }
    match state {
        // Pause the owned container even when its layer disappeared. The next inspection
        // reports the loss before a paused container can be resumed.
        Some("running") => Ok(Running),
        None | Some("stopped" | "created" | "paused") => {
            let layer = bundle.join("upper");
            if !layer.try_exists()? { return Ok(Missing); }
            if !fs::symlink_metadata(layer)?.is_dir() { return Err(io::Error::other("Invalid environment layer")); }
            Ok(if state == Some("paused") { Paused } else { Reclaimed })
        }
        Some(_) => Err(io::Error::other("Unexpected runsc status")),
    }
}

fn can_recreate(id: &Id, bundle: &Path, expected: &ExpectedEnvironment) -> io::Result<bool> {
    match environment_status(id, bundle, None, expected)? {
        EnvironmentStatus::Reclaimed => Ok(true),
        EnvironmentStatus::Missing => Ok(false),
        _ => Err(io::Error::other("Environment binding changed")),
    }
}

fn verify_removal(id: &Id, bundle: &Path, expected: Option<&ExpectedEnvironment>) -> io::Result<()> {
    let binding = owned_binding(id, bundle)?.ok_or_else(|| io::Error::other("Environment ownership changed"))?;
    if expected.is_some_and(|parameters| parameters.workspace != binding.workspace
        || parameters.image_version != binding.image || parameters.image_kind != binding.image_kind) {
        return Err(io::Error::other("Environment parameters changed"));
    }
    Ok(())
}

fn skills_owner(id: &Id, metadata: &fs::Metadata) -> io::Result<Vec<u8>> {
    Ok(serde_json::to_vec(&(id, metadata.dev(), metadata.ino()))?)
}

// The daemon writes as group abu. Only envctl can replace the directory or its
// marker in the bundle, and the guest receives a read-only bind of this inode.
fn owned_skills(id: &Id, bundle: &Path, name: &str) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    if !fs::symlink_metadata(bundle.join(name))?.is_dir() {
        return Err(io::Error::other("Invalid skills directory"));
    }
    let directory = checked_directory(bundle, name)?;
    let expected = skills_owner(id, &directory.metadata()?)?;
    let mut marker = File::options().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(bundle.join("skills-owner.json"))?;
    let info = marker.metadata()?;
    if !info.is_file() || info.nlink() != 1 || info.len() != expected.len() as u64 {
        return Err(io::Error::other("Invalid skills owner"));
    }
    let mut bytes = vec![0; expected.len()];
    marker.read_exact(&mut bytes)?;
    if bytes != expected { return Err(io::Error::other("Skills ownership changed")); }
    Ok(directory)
}

fn prepare_skills(id: &Id, bundle: &Path) -> io::Result<File> {
    fn missing(path: &Path) -> io::Result<bool> {
        match fs::symlink_metadata(path) {
            Ok(_) => Ok(false),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(true),
            Err(error) => Err(error),
        }
    }
    let path = bundle.join("skills");
    if missing(&path)? {
        // Publish the owner before the directory. A restart can finish the rename
        // without claiming an unmarked directory at the mount source.
        let stage = bundle.join("skills-pending");
        let marker = bundle.join("skills-owner.json");
        if missing(&stage)? { fs::create_dir(&stage)?; }
        let info = fs::symlink_metadata(&stage)?;
        if !info.is_dir() || info.uid() != unsafe { libc::geteuid() } || info.mode() & 0o022 != 0
            || fs::read_dir(&stage)?.next().transpose()?.is_some() {
            return Err(io::Error::other("Invalid skills staging directory"));
        }
        if missing(&marker)? {
            let draft = marker.with_extension("pending");
            let owner = skills_owner(id, &info)?;
            if !missing(&draft)? {
                let file = fs::symlink_metadata(&draft)?;
                if !file.is_file() || file.nlink() != 1 || file.len() > owner.len() as u64
                    || !owner.starts_with(&fs::read(&draft)?) {
                    return Err(io::Error::other("Invalid skills owner draft"));
                }
                fs::remove_file(draft)?;
            }
            persist(&marker, &owner)?;
        }
        owned_skills(id, bundle, "skills-pending")?;
        fs::rename(stage, &path)?;
        File::open(bundle)?.sync_all()?;
    }
    let directory = owned_skills(id, bundle, "skills")?;
    directory.set_permissions(Permissions::from_mode(0o770))?;
    Ok(directory)
}

fn clear_owned_skills(id: &Id, bundle: &Path) -> io::Result<()> {
    if !bundle.try_exists()? || !fs::symlink_metadata(bundle)?.is_dir() { return Ok(()); }
    let marker = bundle.join("skills-owner.json");
    let skills = bundle.join("skills");
    if !marker.try_exists()? || !fs::symlink_metadata(&marker)?.is_file() || !skills.try_exists()? { return Ok(()); }
    let metadata = fs::symlink_metadata(&skills)?;
    if metadata.is_dir() && fs::read(&marker)? == skills_owner(id, &metadata)? {
        abu_envctl::remove_tree(&skills)?;
        fs::remove_file(marker)?;
        if fs::read_dir(bundle)?.next().transpose()?.is_none() { fs::remove_dir(bundle)?; }
    }
    Ok(())
}

fn write_configuration(id: &Id, bundle: &Path, binding: &Binding, envd: &Path, total: u64) -> io::Result<()> {
    let config = oci_config(id, bundle.join("workspace-mount").to_str().unwrap(), bundle.join("skills-mount").to_str().unwrap(),
        envd.to_str().unwrap(), binding.image_kind, total)?;
    persist(&bundle.join("config.json"), &serde_json::to_vec(&config)?)?;
    persist(&bundle.join("binding.json"), &serde_json::to_vec(binding)?)
}

#[derive(Clone, Copy, PartialEq)]
enum Allocation { Fresh, ReuseBundle, Recreate }

struct Live { relay: Arc<Relay> }

/// The environments. A request for an environment holds that environment's lock (`EnvLocks`) for
/// all its steps, runsc calls and walks included, so requests for other environments go on
/// meanwhile. The mutexes here guard only what all environments share, and no external process
/// runs while one is held: `live`, the streams of the running environments, and `projects`, the
/// counter of quota projects.
pub struct Runtime { host: Host, live: Mutex<HashMap<Id, Live>>, projects: Mutex<()> }
pub enum Reply { Done, MissingLayer, Status(EnvironmentStatus), Attach(Arc<Relay>), Memory(CgroupState), Usage { bytes: u64, includes_workspace: bool, initial_workspace_bytes: u64, project_quota: bool } }

/// The tree a usage or grant request names: an environment's writable layer or a task folder.
enum Target { Environment(Id), Workspace(Workspace) }

fn target(env_id: Option<Id>, workspace: Option<Workspace>) -> io::Result<Target> {
    match (env_id, workspace) {
        (Some(id), None) => Ok(Target::Environment(id)),
        (None, Some(workspace)) => Ok(Target::Workspace(workspace)),
        _ => Err(io::Error::other("The request needs either an environment or a workspace")),
    }
}

fn upper(id: &Id) -> io::Result<File> {
    use rustix::fs::{Mode, OFlags, openat};
    let bundle = checked_directory(&Path::new(DATA).join("envs"), id.get())?;
    Ok(File::from(openat(&bundle, "upper", OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC, Mode::empty())?))
}

fn task_folder(workspace: &Workspace) -> io::Result<File> {
    let base = Path::new(DATA).join(workspace.kind.directory());
    if base.canonicalize()? != base { return Err(io::Error::other("Invalid workspace base")); }
    checked_directory(&base, workspace.id.get())
}

fn open_target(target: &Target) -> io::Result<File> {
    match target { Target::Environment(id) => upper(id), Target::Workspace(workspace) => task_folder(workspace) }
}

/// Measures disk use as root, so folders a task made private to its own account are included.
/// For an environment it holds that environment's lock only: reading a large tree holds up no other.
pub fn usage(env_id: Option<Id>, workspace: Option<Workspace>) -> io::Result<Reply> {
    let target = target(env_id, workspace)?;
    if let Target::Environment(id) = &target {
        let bundle = bundle_path(id);
        checked_directory(&Path::new(DATA).join("envs"), id.get())?;
        if bundle.join("project-id").try_exists()? {
            // The project quota also charges files that were deleted while a task keeps them open,
            // and covers the environment's task folder, which got the project when it was created.
            let binding: Binding = serde_json::from_slice(&fs::read(bundle.join("binding.json"))?)?;
            let includes_workspace = binding.workspace.kind != Kind::CloudFolder;
            return Ok(Reply::Usage {
                bytes: project_usage(&bundle, serde_json::from_slice(&fs::read(bundle.join("project-id"))?)?)?,
                includes_workspace,
                initial_workspace_bytes: if includes_workspace { serde_json::from_slice(&fs::read(bundle.join("workspace-bytes"))?)? } else { 0 },
                project_quota: true,
            });
        }
    }
    Ok(Reply::Usage { bytes: abu_envctl::allocated_bytes(open_target(&target)?)?, includes_workspace: false, initial_workspace_bytes: 0, project_quota: false })
}

/// Lets the daemon, which runs as abu without capabilities, read and write what the task account
/// made private: see `grant_access`. Like `usage`, it holds only the lock of the environment it names.
pub fn grant(env_id: Option<Id>, workspace: Option<Workspace>, abu_gid: u32) -> io::Result<Reply> {
    abu_envctl::grant_access(open_target(&target(env_id, workspace)?)?, TASK_UID, abu_gid)?;
    Ok(Reply::Done)
}

/// Hands what a restore wrote in a task or cloud folder from the daemon's account, the peer that
/// asks, to the task account: see `adopt_restored`.
pub fn adopt(workspace: Workspace, peer_uid: u32, abu_gid: u32) -> io::Result<Reply> {
    abu_envctl::server_peer(peer_uid)?;
    abu_envctl::adopt_restored(task_folder(&workspace)?, peer_uid, TASK_UID, abu_gid)?;
    Ok(Reply::Done)
}

/// The daemon put the user's files in an environment's task folder: the project's limit grows by
/// their size, so they take none of the task's room. The caller holds the environment's lock, so
/// no creation of the environment runs meanwhile.
pub fn add_workspace_bytes(env_id: Id, bytes: u64, peer_uid: u32) -> io::Result<Reply> {
    abu_envctl::server_peer(peer_uid)?;
    checked_directory(&Path::new(DATA).join("envs"), env_id.get())?;
    let bundle = bundle_path(&env_id);
    let (upper, workspace) = abu_envctl::add_workspace_bytes(&bundle, bytes)?;
    let project: u32 = serde_json::from_slice(&fs::read(bundle.join("project-id"))?)?;
    let target = project_filesystem(&bundle)?.ok_or_else(|| io::Error::other("Environment filesystem keeps no project quotas"))?;
    set_project_limit(&target, project, upper, workspace)?;
    Ok(Reply::Done)
}

fn bundle_path(id: &Id) -> PathBuf { Path::new(DATA).join("envs").join(id.get()) }

#[cfg(target_os = "linux")]
fn project_usage(bundle: &Path, project: u32) -> io::Result<u64> {
    #[derive(Deserialize)]
    struct Sources { filesystems: Vec<Source> }
    #[derive(Deserialize)]
    struct Source { source: PathBuf }
    let bytes = run(command("/usr/bin/findmnt").args(["--json", "--output", "SOURCE", "--target"]).arg(bundle), TOOL_LIMIT)?;
    let info: Sources = serde_json::from_slice(&bytes)?;
    let [fs] = info.filesystems.as_slice() else { return Err(io::Error::other("Ambiguous filesystem")); };
    abu_envctl::project_space(&fs.source, project)
}

#[cfg(not(target_os = "linux"))]
fn project_usage(_: &Path, _: u32) -> io::Result<u64> {
    Err(io::Error::new(io::ErrorKind::Unsupported, "Project quotas require Linux"))
}

// Deleting a bundle takes as long as the task's files are many, so it runs on its own thread,
// apart from the requests of every environment, and walks the tree as `remove_tree` does. What a
// stopped service leaves is deleted at its next start. The log tells how long it took, after
// `label`, which names the environment.
fn discard(log: Log, label: String, removed: PathBuf) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let started = Instant::now();
        abu_envctl::remove_tree(&removed).expect("Deleting a removed environment directory");
        let mut log = log.lock().unwrap();
        writeln!(log, "{label}: bundle removed after {} ms", started.elapsed().as_millis())
            .and_then(|()| log.flush()).expect("Writing a bundle removal to the log");
    })
}

pub fn prepare_service() -> io::Result<()> {
    for dir in ["/opt", "/opt/abu", DATA] { protected_entries(Path::new(dir))?; }
    protected(Path::new("/opt/abu/bin"))?;
    let runtime = fs::symlink_metadata(RUNSC)?;
    if !runtime.is_file() || runtime.uid() != 0 || runtime.mode() & 0o022 != 0 {
        return Err(io::Error::other("Expected a root-controlled runsc executable"));
    }
    for dir in ["/var/lib/abu/envs", "/var/lib/abu/images", "/run/abu-envctl"] { protected(Path::new(dir))?; }
    ensure_directory(Path::new(STATE))?;
    ensure_directory(Path::new(REMOVED))?;
    let log: Log = Arc::new(Mutex::new(io::stderr()));
    for entry in fs::read_dir(REMOVED)? {
        let removed = entry?.path();
        discard(log.clone(), format!("Removed environment directory {}", removed.display()), removed);
    }
    prepare_cgroup(Path::new(CGROUP))
}

/// Moves envctl into the `.manager` child of `cgroup` and gives the environments' cgroups the
/// controllers they are limited by. Ending an environment writes its cgroup's `cgroup.kill`, which
/// the kernel has from Linux 5.14 on; envctl does not start on an older one.
fn prepare_cgroup(cgroup: &Path) -> io::Result<()> {
    let manager = cgroup.join(".manager");
    if !manager.try_exists()? { fs::create_dir(&manager)?; }
    if !manager.join("cgroup.kill").try_exists()? {
        return Err(io::Error::other("The kernel has no cgroup.kill: abu-envctl needs Linux 5.14 or later"));
    }
    fs::write(manager.join("cgroup.procs"), std::process::id().to_string())?;
    fs::write(cgroup.join("cgroup.subtree_control"), "+cpu +memory +pids")
}

impl Runtime {
    pub fn new(host: Host) -> Self { Self { host, live: Mutex::default(), projects: Mutex::default() } }

    /// Lifecycle requests of one environment; the caller holds its lock. `usage`, `grant`, `adopt`
    /// and `add_workspace_bytes` are served by their own functions.
    pub fn dispatch(&self, request: Request) -> io::Result<Reply> {
        match request {
            Request::Usage { .. } | Request::GrantAccess { .. } | Request::AdoptRestored { .. } | Request::AddWorkspaceBytes { .. } => {
                return Err(io::Error::other("Request is served outside the environment lifecycle"));
            }
            Request::Create { env_id, workspace, image_version, image_kind, upper_bytes, memory_bytes } => {
                let binding = Binding::new(&env_id, workspace, image_version, image_kind);
                self.create(env_id, binding, upper_bytes, memory_bytes, false)?;
            }
            Request::Recreate { env_id, expected, limits } => {
                let cpus = if expected.image_kind == ImageKind::Connector { 1 } else { 2 };
                if limits.cpus != cpus || limits.pids != 1024 { return Err(io::Error::other("Incorrect environment limits")); }
                let bundle = bundle_path(&env_id);
                if bundle.try_exists()? { protected(&bundle)?; }
                if !self.prepare_recreation(&env_id, &bundle, &expected)? { return Ok(Reply::MissingLayer); }
                let binding = Binding::new(&env_id, expected.workspace, expected.image_version, expected.image_kind);
                self.create(env_id, binding, limits.upper_bytes, limits.memory_bytes, true)?;
            }
            Request::Status { env_id, expected } => {
                let bundle = bundle_path(&env_id);
                if bundle.try_exists()? { protected(&bundle)?; }
                let state = self.container_state(&env_id)?;
                let status = environment_status(&env_id, &bundle, state.as_deref(), &expected)?;
                if status == EnvironmentStatus::Foreign { clear_owned_skills(&env_id, &bundle)?; }
                return Ok(Reply::Status(status));
            }
            Request::Exec { env_id, .. } => {
                let bundle = bundle_path(&env_id);
                protected(&bundle)?;
                owned_skills(&env_id, &bundle, "skills")?;
                let live = self.live.lock().unwrap();
                return Ok(Reply::Attach(live.get(&env_id).ok_or_else(|| io::Error::other("Environment has no live streams"))?.relay.clone()));
            }
            Request::MemoryCurrent { env_id } => {
                if !self.live.lock().unwrap().contains_key(&env_id) { return Err(io::Error::other("Unknown live environment")); }
                return Ok(Reply::Memory(cgroup_state(&self.host.cgroup.join(env_id.get()))?));
            }
            Request::Start { env_id } => { self.host.output(&["start", env_id.get()])?; }
            Request::Pause { env_id } => { self.host.output(&["pause", env_id.get()])?; }
            Request::Resume { env_id } => { self.host.output(&["resume", env_id.get()])?; }
            Request::Stop { env_id } => self.remove(&env_id, false)?,
            Request::Delete { env_id, expected } => {
                let bundle = bundle_path(&env_id);
                if bundle.try_exists()? { protected(&bundle)?; }
                else if !self.exists(&env_id)? { return Ok(Reply::Done); }
                verify_removal(&env_id, &bundle, expected.as_ref())?;
                self.remove(&env_id, true)?;
            }
        }
        Ok(Reply::Done)
    }

    fn container(&self, id: &Id) -> io::Result<Option<Container>> {
        let list = self.host.output(&["list", "--format=json"])?;
        let containers: Option<Vec<Container>> = serde_json::from_slice(&list)?;
        Ok(containers.into_iter().flatten().find(|entry| entry.id == id.get()))
    }

    fn exists(&self, id: &Id) -> io::Result<bool> { Ok(self.container(id)?.is_some()) }

    fn container_state(&self, id: &Id) -> io::Result<Option<String>> {
        self.container(id)?.map(|entry| entry.status.ok_or_else(|| io::Error::other("Missing runsc status"))).transpose()
    }

    /// The caller holds the environment lock and has checked the bundle's owner.
    fn prepare_recreation(&self, id: &Id, bundle: &Path, expected: &abu_envctl::ExpectedEnvironment) -> io::Result<bool> {
        let state = self.container_state(id)?;
        match environment_status(id, bundle, state.as_deref(), expected)? {
            EnvironmentStatus::Missing => return Ok(false),
            EnvironmentStatus::Reclaimed => (),
            EnvironmentStatus::Foreign | EnvironmentStatus::Changed { .. } => return Err(io::Error::other("Environment binding changed")),
            _ => return Err(io::Error::other("Environment already exists")),
        }
        // runsc can remove its record before reporting an error, leaving a relay or mounts.
        self.stop_in_bundle(id, bundle).map_err(abu_envctl::retryable_error)?;
        can_recreate(id, bundle, expected)
    }

    /// Creates an environment and walks its task folder, which can be large, for its quota.
    fn create(&self, id: Id, binding: Binding, upper_bytes: u64, memory_bytes: u64, recreate: bool) -> io::Result<()> {
        let pages = unsafe { libc::sysconf(libc::_SC_PHYS_PAGES) };
        let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
        if pages <= 0 || page_size <= 0 { return Err(io::Error::other("Cannot determine host memory")); }
        let total = pages as u64 * page_size as u64;
        abu_envctl::validate_limits(binding.image_kind, total, memory_bytes, upper_bytes)?;
        let bundle = Path::new(DATA).join("envs").join(id.get());
        if self.live.lock().unwrap().contains_key(&id) || self.exists(&id)? { return Err(io::Error::other("Environment already exists")); }
        let allocation = if recreate { Allocation::Recreate }
            else if bundle.try_exists()? { Allocation::ReuseBundle } else { Allocation::Fresh };
        let fresh = allocation == Allocation::Fresh;
        if !recreate { ensure_directory(&bundle)?; }
        let result = self.create_in_bundle(&id, binding, total, upper_bytes, &bundle, allocation);
        if result.is_err() && fresh { self.remove(&id, true)?; }
        let Some(quota) = result? else { return Ok(()) };
        if let Err(error) = quota.apply() {
            self.remove(&id, fresh).map_err(|cleanup| io::Error::other(format!("{error}; environment cleanup: {cleanup}")))?;
            return Err(error);
        }
        Ok(())
    }

    fn create_in_bundle(&self, id: &Id, binding: Binding, total: u64, upper_bytes: u64, bundle: &Path, allocation: Allocation) -> io::Result<Option<Quota>> {
        let data = Path::new(DATA);
        let image = data.join("images").join(binding.image.get());
        let envd = image.join("envd");
        if allocation == Allocation::Fresh {
            write_configuration(id, bundle, &binding, &envd, total)?;
        } else if owned_binding(id, bundle)?.as_ref() != Some(&binding) {
            return Err(io::Error::other("Environment binding changed"));
        }
        for subdir in ["upper", "work", "merged", "workspace-mount", "skills-mount"] {
            let path = bundle.join(subdir);
            if path.try_exists()? && mounted(&path)? { return Err(io::Error::other("Environment is already mounted")); }
            if subdir == "upper" { ensure_task_root(&path, TASK_UID, TASK_GID, allocation == Allocation::Recreate)?; } else { ensure_directory(&path)?; }
        }
        let merged = bundle.join("merged");
        fs::set_permissions(bundle.join("work"), Permissions::from_mode(0o700))?;
        let workspace_base = data.join(binding.workspace.kind.directory());
        if workspace_base.canonicalize()? != workspace_base { return Err(io::Error::other("Invalid workspace base")); }
        let workspace = checked_directory(&workspace_base, binding.workspace.id.get())?;
        let skills = prepare_skills(id, bundle)?;
        fs::set_permissions(bundle, Permissions::from_mode(0o710))?;
        protected(&image)?;
        let lower = image.join(binding.image_kind.rootfs());
        protected(&lower)?;
        let image_kind = fs::read_to_string(lower.join("opt/abu-env-kind"))?;
        let expected = match binding.image_kind { ImageKind::Task => "task", ImageKind::Connector => "connector" };
        if image_kind.trim_end() != expected { return Err(io::Error::other("Unsupported environment image")); }
        installed_program(&envd, 0)?;
        let quota = prepare_quota(&self.projects, bundle, upper_bytes, (binding.workspace.kind != Kind::CloudFolder).then_some(&workspace))?;
        let fd_path = |file: &File| format!("/proc/{}/fd/{}", std::process::id(), file.as_raw_fd());
        let workspace_mount = bundle.join("workspace-mount");
        let skills_mount = bundle.join("skills-mount");
        if allocation != Allocation::Fresh { write_configuration(id, bundle, &binding, &envd, total)?; }
        if quota.is_none() { persist(&bundle.join("upper-bytes"), &serde_json::to_vec(&upper_bytes)?)?; }
        let options = overlay_options(&lower, bundle);
        let (host, guest) = UnixStream::pair()?;
        let relay = Arc::new(Relay::new(host, self.host.log.clone(), format!("Environment {} output", id.get()))?);
        let created = (|| -> io::Result<()> {
            for (source, dest) in [(&workspace, &workspace_mount), (&skills, &skills_mount)] {
                run(command("/usr/bin/mount").args(["--no-canonicalize", "--bind"]).arg(fd_path(source)).arg(dest), TOOL_LIMIT)?;
            }
            run(command("/usr/bin/mount").args(["-t","overlay","-o",&options,"overlay"]).arg(&merged), TOOL_LIMIT)?;
            if !is_task_root(&fs::metadata(&merged)?, TASK_UID, TASK_GID) {
                return Err(io::Error::other("Invalid overlay root ownership or permissions"));
            }
            for (relative, file) in MOUNT_POINTS { restore_mount_point(&merged, relative, file, TASK_UID, TASK_GID)?; }
            self.create_sandbox(id, bundle, guest)
        })();
        if let Err(error) = created {
            // Its reader ends once the socket is shut.
            relay.close()?;
            if allocation != Allocation::Fresh { self.remove(id, false).map_err(|cleanup| io::Error::other(format!("{error}; environment cleanup: {cleanup}")))?; }
            return Err(error);
        }
        self.live.lock().unwrap().insert(id.clone(), Live { relay });
        Ok(quota)
    }

    /// Starts the sandbox, its stdin and stdout on `guest`. A creation that fails or does not finish
    /// can leave the sandbox and its gofer running: they are ended as `end_sandbox` ends them.
    fn create_sandbox(&self, id: &Id, bundle: &Path, guest: UnixStream) -> io::Result<()> {
        let mut cmd = self.host.runsc();
        cmd.arg("create").arg("--bundle").arg(bundle).arg(id.get())
            .stdin(Stdio::from(OwnedFd::from(guest.try_clone()?))).stdout(Stdio::from(OwnedFd::from(guest))).stderr(self.sandbox_errors(id)?);
        let started = Instant::now();
        let created = match finish(spawn(&mut cmd)?, self.host.limit, &cmd) {
            Ok(status) if status.success() => return Ok(()),
            Ok(status) => io::Error::other(format!("runsc create failed: {status}")),
            Err(error) => error,
        };
        drop(cmd);
        self.note(id, format_args!("runsc create failed after {} ms: {created}", started.elapsed().as_millis()))?;
        self.end_sandbox(id).map_err(|cleanup| io::Error::other(format!("{created}; ending the environment: {cleanup}")))?;
        Err(created)
    }

    /// Writes a line about the environment to the log.
    fn note(&self, id: &Id, line: fmt::Arguments<'_>) -> io::Result<()> {
        let mut log = self.host.log.lock().unwrap();
        writeln!(log, "Environment {}: {line}", id.get())?;
        log.flush()
    }

    /// The sandbox's stderr: a pipe whose lines a thread copies into the log until the sandbox and
    /// its gofer have closed it. gVisor makes the descriptors it takes as stdio non-blocking in the
    /// file description it shares with every process that holds them (`pkg/sentry/fsimpl/host`
    /// `newInode`), so the sandbox gets a description of its own and the log's stays blocking.
    /// The log takes at most `ERROR_LINE_LIMIT` of a line and `ERROR_TOTAL_LIMIT` in all, so the
    /// thread holds the log's lock for no more than that much writing; what comes after the total
    /// is still read, so the sandbox never waits on a full pipe.
    fn sandbox_errors(&self, id: &Id) -> io::Result<Stdio> {
        use std::io::BufRead;
        let (errors, written) = io::pipe()?;
        let (log, prefix) = (self.host.log.clone(), format!("Environment {}: ", id.get()));
        thread::spawn(move || {
            let mut errors = io::BufReader::new(errors);
            let mut line = Vec::with_capacity(ERROR_LINE_LIMIT + 32);
            let mut logged = 0;
            let copied = (|| -> io::Result<()> {
                loop {
                    line.clear();
                    // One byte past the limit tells a line of exactly the limit from a longer one.
                    if (&mut errors).take(ERROR_LINE_LIMIT as u64 + 1).read_until(b'\n', &mut line)? == 0 { return Ok(()); }
                    if line.len() > ERROR_LINE_LIMIT && !line.ends_with(b"\n") {
                        line.truncate(ERROR_LINE_LIMIT);
                        line.extend_from_slice(b" [line cut at 8 KiB]");
                        errors.skip_until(b'\n')?;
                    }
                    if !line.ends_with(b"\n") { line.push(b'\n'); }
                    logged += prefix.len() + line.len();
                    let mut log = log.lock().unwrap();
                    if logged > ERROR_TOTAL_LIMIT {
                        writeln!(log, "{prefix}sandbox errors past 1 MiB are not logged")?;
                        log.flush()?;
                        drop(log);
                        io::copy(&mut errors, &mut io::sink())?;
                        return Ok(());
                    }
                    log.write_all(prefix.as_bytes())?;
                    log.write_all(&line)?;
                    log.flush()?;
                }
            })();
            if let Err(error) = copied { panic!("Copying {prefix}sandbox errors into the log: {error}"); }
        });
        Ok(Stdio::from(written))
    }

    /// Ends the environment. Every process in its cgroup, where runsc puts the sandbox and its
    /// gofer, is ended first, so a sandbox that stopped answering holds up nothing; then runsc's
    /// record of the sandbox is deleted. `runsc list` only tells whether runsc keeps such a record:
    /// when it fails or does not return, the record is deleted all the same (`delete --force`
    /// passes over an unknown sandbox). `runsc delete` removes the cgroup; with no record runsc
    /// removes nothing, and the empty cgroup is removed here.
    /// Each step goes to the log with its time, and nothing of the task's. A log that cannot be
    /// written ends these steps with its error: the environment is then not known to have ended.
    pub(crate) fn end_sandbox(&self, id: &Id) -> io::Result<()> {
        let cgroup = self.host.cgroup.join(id.get());
        if cgroup.try_exists()? && populated(&cgroup)? { self.kill_processes(id, &cgroup)?; }
        let started = Instant::now();
        let listed = self.exists(id);
        if let Err(error) = &listed { self.note(id, format_args!("runsc list failed after {} ms: {error}", started.elapsed().as_millis()))?; }
        if matches!(listed, Ok(false)) {
            if cgroup.try_exists()? {
                fs::remove_dir(&cgroup)?;
                self.note(id, format_args!("cgroup removed; runsc kept no record of the sandbox"))?;
            }
            return Ok(());
        }
        let started = Instant::now();
        let deleted = self.host.output(&["delete", "--force", id.get()]);
        let took = started.elapsed().as_millis();
        match &deleted {
            Ok(_) => self.note(id, format_args!("runsc delete --force finished after {took} ms"))?,
            Err(error) => self.note(id, format_args!("runsc delete --force failed after {took} ms: {error}"))?,
        }
        deleted.map_err(|error| match &listed {
            Err(list) => io::Error::other(format!("{error}; runsc list: {list}")),
            Ok(_) => error,
        })?;
        Ok(())
    }

    /// Ends every process in the environment's cgroup and waits until it is empty.
    fn kill_processes(&self, id: &Id, cgroup: &Path) -> io::Result<()> {
        fs::write(cgroup.join("cgroup.kill"), "1")?;
        self.note(id, format_args!("cgroup.kill written"))?;
        let started = Instant::now();
        while populated(cgroup)? {
            if started.elapsed() >= KILL_LIMIT {
                self.note(id, format_args!("processes still ran {} ms after cgroup.kill", started.elapsed().as_millis()))?;
                return Err(io::Error::other(format!("Environment processes still ran {} s after cgroup.kill", KILL_LIMIT.as_secs())));
            }
            thread::sleep(POLL);
        }
        self.note(id, format_args!("processes ended {} ms after cgroup.kill", started.elapsed().as_millis()))
    }

    /// Stops the environment and, with `destroy`, removes its bundle: the writable layer with
    /// everything the task left in it moves aside whole, and `discard` deletes it.
    fn remove(&self, id: &Id, destroy: bool) -> io::Result<()> {
        let bundle = bundle_path(id);
        protected(&bundle)?;
        self.stop_in_bundle(id, &bundle)?;
        if destroy {
            let removed = set_aside(&bundle, Path::new(REMOVED), &format!("{}.", id.get()))?;
            discard(self.host.log.clone(), format!("Environment {}", id.get()), removed);
        }
        Ok(())
    }

    fn stop_in_bundle(&self, id: &Id, bundle: &Path) -> io::Result<()> {
        self.end_sandbox(id)?;
        // Its reader ends, and so does a connection attached to it.
        if let Some(live) = self.live.lock().unwrap().remove(id) { live.relay.close()?; }
        for leaf in ["merged", "skills-mount", "workspace-mount"] {
            let path = bundle.join(leaf);
            if path.try_exists()? && mounted(&path)? { run(command("/usr/bin/umount").arg(&path), TOOL_LIMIT)?; }
        }
        Ok(())
    }
}

/// Whether the cgroup holds a process, as the kernel reports it in `cgroup.events`.
fn populated(cgroup: &Path) -> io::Result<bool> {
    let events = fs::read_to_string(cgroup.join("cgroup.events"))?;
    match events.lines().find_map(|line| line.strip_prefix("populated ")) {
        Some("1") => Ok(true),
        Some("0") => Ok(false),
        _ => Err(io::Error::other(format!("Unexpected cgroup.events: {events}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn legacy_binding_requires_recreation_with_isolated_accounts() {
        let old = r#"{"workspace":{"kind":"empty","id":"a"},"image":"v1","image_kind":"task"}"#;
        let current = r#"{"workspace":{"kind":"empty","id":"a"},"image":"v1","image_kind":"task","isolated_accounts":true}"#;
        let binding = serde_json::from_str::<Binding>(current).unwrap();
        assert_eq!(serde_json::to_value(binding).unwrap(), serde_json::from_str::<serde_json::Value>(current).unwrap());
        for invalid in [old, &current.replace("true", "false")] {
            let error = serde_json::from_str::<Binding>(invalid).err().unwrap().to_string();
            assert!(error.contains("isolated_accounts") && error.contains("recreate"), "{error}");
        }
    }

    #[test]
    fn memory_read_requires_a_live_environment() {
        let request = serde_json::from_str(r#"{"op":"memoryCurrent","envId":"missing"}"#).unwrap();
        assert!(Runtime::new(Host::installed()).dispatch(request).is_err());
    }

    #[test]
    fn recreation_requires_protocol_three_and_an_existing_layer() {
        let request: Request = serde_json::from_str(r#"{"op":"recreate","envId":"absent-test-layer","expected":{
            "workspace":{"kind":"upload","id":"files"},"imageVersion":"v1","imageKind":"task"},
            "limits":{"memoryBytes":3221225472,"upperBytes":21474836480,"cpus":2,"pids":1024}}"#).unwrap();
        assert_eq!(request.env_id().unwrap().get(), "absent-test-layer");
        let Request::Recreate { env_id, expected, .. } = request else { panic!("Expected recreation") };
        let dir = scratch();
        let bundle = dir.path().join("absent");
        assert!(!can_recreate(&env_id, &bundle, &expected).unwrap());
        assert!(!bundle.exists());
        let upper = dir.path().join("upper");
        assert!(ensure_task_root(&upper, TASK_UID, TASK_GID, true).is_err());
        assert!(!upper.exists());
        let protocol: serde_json::Value = serde_json::from_str(include_str!("../protocol.json")).unwrap();
        assert_eq!(protocol["version"], 3);
    }

    #[test]
    fn status_checks_the_binding_and_layer_under_the_environment_lock() {
        use EnvironmentStatus::*;
        let request: Request = serde_json::from_str(r#"{"op":"status","envId":"task","expected":{
            "workspace":{"kind":"upload","id":"files"},"imageVersion":"v1","imageKind":"task"}}"#).unwrap();
        assert_eq!(request.env_id().unwrap().get(), "task");
        let Request::Status { env_id, expected } = request else { panic!("Expected status") };
        let dir = scratch();
        let bundle = dir.path();
        let status = |state| environment_status(&env_id, bundle, state, &expected);
        assert_eq!(status(None).unwrap(), Foreign);
        assert_eq!(status(Some("running")).unwrap(), Foreign);
        fs::create_dir(bundle.join("upper")).unwrap();
        fs::write(bundle.join("binding.json"), r#"{"workspace":{"kind":"upload","id":"files"},"image":"v1","image_kind":"task","isolated_accounts":true}"#).unwrap();
        let config = oci_config(&env_id, "files", "skills", "envd", ImageKind::Task, 4 << 30).unwrap();
        fs::write(bundle.join("config.json"), serde_json::to_vec(&config).unwrap()).unwrap();
        assert!(can_recreate(&env_id, bundle, &expected).unwrap());
        for (state, answer) in [(Some("running"), Running), (Some("paused"), Paused), (Some("stopped"), Reclaimed), (None, Reclaimed)] {
            assert_eq!(status(state).unwrap(), answer);
        }
        assert!(status(Some("unknown")).is_err());
        fs::write(bundle.join("upper-bytes"), "1024").unwrap();
        assert!(can_recreate(&env_id, bundle, &expected).unwrap());
        assert_eq!(status(Some("running")).unwrap(), Running);
        fs::remove_file(bundle.join("upper-bytes")).unwrap();
        fs::remove_dir(bundle.join("upper")).unwrap();
        assert!(!can_recreate(&env_id, bundle, &expected).unwrap());
        assert_eq!(status(None).unwrap(), Missing);
        assert_eq!(status(Some("paused")).unwrap(), Missing);
        assert_eq!(status(Some("running")).unwrap(), Running);
        fs::write(bundle.join("binding.json"), r#"{"workspace":{"kind":"upload","id":"other"},"image":"v1","image_kind":"task","isolated_accounts":true}"#).unwrap();
        assert!(matches!(status(Some("running")).unwrap(), Changed { .. }));
    }

    // Linux check W15 item 10: the sentry keeps no host descriptor per file it walks.
    #[test]
    fn runs_the_sandbox_without_direct_filesystem_access() {
        let host = Host::installed();
        let command = host.runsc();
        let args: Vec<_> = command.get_args().map(|arg| arg.to_str().unwrap()).collect();
        assert!(args.contains(&"--directfs=false"), "{args:?}");
    }

    use std::{os::unix::process::ExitStatusExt, process::Child};

    fn scratch() -> tempfile::TempDir {
        let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
        fs::create_dir_all(&scratch).unwrap();
        tempfile::tempdir_in(scratch).unwrap()
    }

    /// A stand-in for runsc that records each call in `calls`, then runs `body` with the call's
    /// arguments; `$dir` is the test's directory. The runtime's log is kept for the test to read.
    fn logged(dir: &Path, body: &str, limit: Duration) -> (Runtime, Arc<Mutex<Vec<u8>>>) {
        use std::os::unix::fs::PermissionsExt;
        let runsc = dir.join("runsc");
        fs::write(&runsc, format!("#!/bin/sh\ndir={}\necho \"$*\" >> \"$dir/calls\"\ncase \" $* \" in\n{body}\nesac\nexit 0\n", dir.display())).unwrap();
        fs::set_permissions(&runsc, fs::Permissions::from_mode(0o755)).unwrap();
        let log = Arc::new(Mutex::new(Vec::new()));
        (Runtime::new(Host { runsc, cgroup: dir.join("cgroup"), limit, log: log.clone(), elapsed: Box::new(Instant::elapsed) }), log)
    }

    fn runtime(dir: &Path, body: &str, limit: Duration) -> Runtime { logged(dir, body, limit).0 }

    #[test]
    fn changed_image_returns_the_recorded_parameters_for_removal() {
        let dir = scratch();
        let bundle = dir.path();
        let (id, mut expected) = reclaimed_bundle(bundle);
        expected.image_version = serde_json::from_str(r#""v2""#).unwrap();
        for state in [Some("running"), Some("paused"), None] {
            let status = environment_status(&id, bundle, state, &expected).unwrap();
            let actual = serde_json::to_value(&status).unwrap();
            assert_eq!(actual, serde_json::json!({"status":"changed","recorded":{
                "workspace":{"kind":"upload","id":"files"},"imageKind":"task","imageVersion":"v1"
            }}));
            let EnvironmentStatus::Changed { recorded } = status else { panic!("Expected changed parameters") };
            verify_removal(&id, bundle, Some(&recorded)).unwrap();
            assert!(verify_removal(&id, bundle, Some(&expected)).is_err());
        }
    }

    #[test]
    fn environment_from_before_isolated_accounts_is_replaced_through_its_recorded_parameters() {
        let dir = scratch();
        let bundle = dir.path();
        let (id, expected) = reclaimed_bundle(bundle);
        fs::write(bundle.join("binding.json"), r#"{"workspace":{"kind":"upload","id":"files"},"image":"v1","image_kind":"task"}"#).unwrap();
        for state in [Some("running"), Some("paused"), None] {
            let EnvironmentStatus::Changed { recorded } = environment_status(&id, bundle, state, &expected).unwrap() else { panic!("Expected changed parameters") };
            assert_eq!(recorded, expected);
            verify_removal(&id, bundle, Some(&recorded)).unwrap();
        }
        assert_eq!(can_recreate(&id, bundle, &expected).unwrap_err().to_string(), "Environment binding changed");
        assert_eq!(fs::read(bundle.join("upper/tool")).unwrap(), b"installed");
    }

    #[test]
    fn layer_without_binding_is_foreign() {
        let dir = scratch();
        let bundle = dir.path();
        let (id, expected) = reclaimed_bundle(bundle);
        fs::remove_file(bundle.join("binding.json")).unwrap();
        for state in [Some("running"), Some("paused"), None] {
            assert_eq!(environment_status(&id, bundle, state, &expected).unwrap(), EnvironmentStatus::Foreign);
        }
        assert!(verify_removal(&id, bundle, Some(&expected)).is_err());
        assert_eq!(fs::read(bundle.join("upper/tool")).unwrap(), b"installed");
    }

    fn reclaimed_bundle(bundle: &Path) -> (Id, abu_envctl::ExpectedEnvironment) {
        let protocol: serde_json::Value = serde_json::from_str(include_str!("../protocol.json")).unwrap();
        let request: Request = serde_json::from_value(protocol["examples"]["recreate"].clone()).unwrap();
        let Request::Recreate { env_id, expected, .. } = request else { panic!("Expected recreation") };
        fs::create_dir(bundle.join("upper")).unwrap();
        fs::write(bundle.join("upper/tool"), "installed").unwrap();
        fs::write(bundle.join("binding.json"), r#"{"workspace":{"kind":"upload","id":"files"},"image":"v1","image_kind":"task","isolated_accounts":true}"#).unwrap();
        let config = oci_config(&env_id, "files", "skills", "envd", ImageKind::Task, 4 << 30).unwrap();
        fs::write(bundle.join("config.json"), serde_json::to_vec(&config).unwrap()).unwrap();
        (env_id, expected)
    }

    #[test]
    fn another_environment_or_conversation_keeps_its_layer_and_unowned_directories() {
        for field in ["envId", "conversationId"] {
            let dir = scratch();
            let bundle = dir.path();
            let (id, expected) = reclaimed_bundle(bundle);
            let mut binding = serde_json::json!({"envId":"task", "conversationId":"task",
                "workspace":{"kind":"upload","id":"files"}, "image":"v1", "image_kind":"task", "isolated_accounts":true});
            binding[field] = serde_json::json!("other");
            persist(&bundle.join("binding.json"), &serde_json::to_vec(&binding).unwrap()).unwrap();
            assert_eq!(environment_status(&id, bundle, Some("paused"), &expected).unwrap(), EnvironmentStatus::Foreign);
            assert!(verify_removal(&id, bundle, Some(&expected)).is_err());
            let skills = bundle.join("skills");
            fs::create_dir(&skills).unwrap();
            fs::write(skills.join("installed"), "task").unwrap();
            clear_owned_skills(&id, bundle).unwrap();
            assert!(skills.exists());
            let owner = skills_owner(&id, &fs::symlink_metadata(&skills).unwrap()).unwrap();
            persist(&bundle.join("skills-owner.json"), &owner).unwrap();
            fs::rename(&skills, bundle.join("original")).unwrap();
            fs::create_dir(&skills).unwrap();
            clear_owned_skills(&id, bundle).unwrap();
            fs::remove_dir(&skills).unwrap();
            fs::rename(bundle.join("original"), &skills).unwrap();
            clear_owned_skills(&id, bundle).unwrap();
            assert!(!skills.exists());
            assert_eq!(fs::read(bundle.join("upper/tool")).unwrap(), b"installed");
        }
    }

    #[test]
    fn recreation_updates_the_oci_limits_on_a_resized_host_and_keeps_the_layer() {
        for (host, memory) in [(8u64, 4u64), (2, 1)] {
            let dir = scratch();
            let bundle = dir.path();
            let (id, expected) = reclaimed_bundle(bundle);
            let rt = runtime(bundle, r#"*" list "*) echo '[]';;"#, RUNSC_LIMIT);
            assert!(rt.prepare_recreation(&id, bundle, &expected).unwrap());
            let binding = owned_binding(&id, bundle).unwrap().unwrap();
            write_configuration(&id, bundle, &binding, Path::new("envd"), host << 30).unwrap();
            let config: serde_json::Value = serde_json::from_slice(&fs::read(bundle.join("config.json")).unwrap()).unwrap();
            assert_eq!(config["linux"]["resources"]["memory"]["limit"], memory << 30);
            let saved: serde_json::Value = serde_json::from_slice(&fs::read(bundle.join("binding.json")).unwrap()).unwrap();
            assert_eq!(saved["envId"], "task");
            assert_eq!(saved["conversationId"], "task");
            assert!(can_recreate(&id, bundle, &expected).unwrap());
            assert_eq!(fs::read(bundle.join("upper/tool")).unwrap(), b"installed");
        }
    }

    #[test]
    fn recreation_closes_the_relay_after_a_lost_runsc_delete_reply() {
        let dir = scratch();
        let bundle = dir.path();
        let (id, expected) = reclaimed_bundle(bundle);
        let rt = runtime(bundle, r#"
            *" list "*) if test -f "$dir/released"; then echo '[]'; else echo '[{"id":"task","status":"paused"}]'; fi;;
            *" delete --force task "*) touch "$dir/released"; exit 1;;
            *) exit 2;;"#, RUNSC_LIMIT);
        let (host, _guest) = UnixStream::pair().unwrap();
        let relay = Arc::new(Relay::new(host, rt.host.log.clone(), "test".into()).unwrap());
        rt.live.lock().unwrap().insert(id.clone(), Live { relay });
        assert!(rt.stop_in_bundle(&id, bundle).is_err());
        assert!(!rt.exists(&id).unwrap());
        assert!(rt.prepare_recreation(&id, bundle, &expected).unwrap());
        assert!(!rt.live.lock().unwrap().contains_key(&id));
        assert_eq!(fs::read(bundle.join("upper/tool")).unwrap(), b"installed");
    }

    #[test]
    fn recreation_cleanup_failure_is_retryable_and_keeps_the_binding() {
        let dir = scratch();
        let bundle = dir.path();
        let (id, expected) = reclaimed_bundle(bundle);
        let rt = runtime(bundle, r#"
            *" list "*) if test -f "$dir/released"; then echo '[]'; else echo '[{"id":"task","status":"stopped"}]'; fi;;
            *" delete --force task "*) touch "$dir/released"; exit 1;;"#, RUNSC_LIMIT);
        let error = rt.prepare_recreation(&id, bundle, &expected).unwrap_err();
        assert!(abu_envctl::retryable(&error));
        assert!(rt.prepare_recreation(&id, bundle, &expected).unwrap());
        assert_eq!(fs::read(bundle.join("upper/tool")).unwrap(), b"installed");
    }

    #[test]
    fn recreation_releases_the_runsc_name_and_keeps_the_original_layer() {
        for state in ["stopped", "created"] {
            let dir = scratch();
            let bundle = dir.path();
            let (id, expected) = reclaimed_bundle(bundle);
            let rt = runtime(bundle, &format!(r#"
                *" list "*) if test -f "$dir/deleted"; then echo '[]'; else echo '[{{"id":"task","status":"{state}"}}]'; fi;;
                *" delete --force task "*) touch "$dir/deleted";;"#), RUNSC_LIMIT);
            let entry = rt.container(&id).unwrap().unwrap();
            assert_eq!(environment_status(&id, bundle, entry.status.as_deref(), &expected).unwrap(), EnvironmentStatus::Reclaimed);
            assert!(rt.prepare_recreation(&id, bundle, &expected).unwrap());
            assert!(!rt.exists(&id).unwrap(), "Environment already exists: {state}");
            assert_eq!(calls(bundle).iter().filter(|line| line.ends_with("delete --force task")).count(), 1);
            assert_eq!(fs::read_to_string(bundle.join("upper/tool")).unwrap(), "installed");
        }
    }

    #[test]
    fn recreation_leaves_active_or_foreign_environments_alone() {
        for state in ["running", "paused", "unknown", "stopped"] {
            let dir = scratch();
            let bundle = dir.path();
            let (id, expected) = reclaimed_bundle(bundle);
            if state == "stopped" { fs::remove_file(bundle.join("binding.json")).unwrap(); }
            let rt = runtime(bundle, &format!(r#"*" list "*) echo '[{{"id":"task","status":"{state}"}}]';;"#), RUNSC_LIMIT);
            assert!(rt.prepare_recreation(&id, bundle, &expected).is_err());
            assert!(calls(bundle).iter().all(|line| line.ends_with("list --format=json")));
            assert_eq!(fs::read_to_string(bundle.join("upper/tool")).unwrap(), "installed");
        }
    }

    #[test]
    fn recreation_rechecks_the_layer_and_binding_after_runsc_cleanup() {
        for entry in ["upper", "binding.json"] {
            let dir = scratch();
            let bundle = dir.path();
            let (id, expected) = reclaimed_bundle(bundle);
            let change = if entry == "upper" { r#"mv "$dir/upper" "$dir/moved""# } else { r#"mv "$dir/binding.json" "$dir/moved""# };
            let rt = runtime(bundle, &format!(r#"
                *" list "*) echo '[{{"id":"task","status":"created"}}]';;
                *" delete --force task "*) {change};;"#), RUNSC_LIMIT);
            let result = rt.prepare_recreation(&id, bundle, &expected);
            if entry == "upper" { assert!(!result.unwrap()); }
            else { assert_eq!(result.unwrap_err().to_string(), "Environment binding changed"); }
        }
    }

    #[test]
    fn refuses_a_kernel_without_cgroup_kill_and_takes_the_manager_cgroup_on_one_with_it() {
        let dir = scratch();
        let cgroup = dir.path().join("cgroup");
        fs::create_dir(&cgroup).unwrap();
        let error = prepare_cgroup(&cgroup).unwrap_err();
        assert_eq!(error.to_string(), "The kernel has no cgroup.kill: abu-envctl needs Linux 5.14 or later");
        assert!(!cgroup.join(".manager/cgroup.procs").exists() && !cgroup.join("cgroup.subtree_control").exists());

        // A kernel from 5.14 on gives every cgroup its `cgroup.kill`.
        fs::write(cgroup.join(".manager/cgroup.kill"), "").unwrap();
        prepare_cgroup(&cgroup).unwrap();
        assert_eq!(fs::read_to_string(cgroup.join(".manager/cgroup.procs")).unwrap(), std::process::id().to_string());
        assert_eq!(fs::read_to_string(cgroup.join("cgroup.subtree_control")).unwrap(), "+cpu +memory +pids");
    }

    fn lines(log: &Mutex<Vec<u8>>) -> Vec<String> { String::from_utf8(log.lock().unwrap().clone()).unwrap().lines().map(str::to_owned).collect() }

    /// Whether the log holds a line that starts with `start` and holds `part`.
    fn noted(log: &Mutex<Vec<u8>>, start: &str, part: &str) -> bool {
        lines(log).iter().any(|line| line.starts_with(start) && line.contains(part))
    }

    fn calls(dir: &Path) -> Vec<String> { fs::read_to_string(dir.join("calls")).unwrap().lines().map(str::to_owned).collect() }

    fn id(text: &str) -> Id { serde_json::from_str(&format!("\"{text}\"")).unwrap() }

    /// An environment whose cgroup holds a process that stands for its sandbox, and the kernel's
    /// part of `cgroup.kill`: once it is written, the process ends and the cgroup reports itself
    /// empty.
    struct Environment { cgroup: PathBuf, sandbox: Child, kernel: Option<thread::JoinHandle<()>> }

    // A test that fails leaves no stand-in running.
    impl Drop for Environment {
        fn drop(&mut self) {
            if self.sandbox.try_wait().unwrap().is_none() {
                self.sandbox.kill().unwrap();
                self.sandbox.wait().unwrap();
            }
        }
    }

    fn environment(dir: &Path, id: &str) -> Environment {
        let cgroup = dir.join("cgroup").join(id);
        fs::create_dir_all(&cgroup).unwrap();
        fs::write(cgroup.join("cgroup.events"), "populated 1\nfrozen 0\n").unwrap();
        let sandbox = Command::new("/bin/sleep").arg("600").spawn().unwrap();
        let kernel = {
            let (cgroup, pid) = (cgroup.clone(), sandbox.id() as i32);
            thread::spawn(move || {
                let began = Instant::now();
                while !cgroup.join("cgroup.kill").exists() {
                    if began.elapsed() > Duration::from_secs(30) { return; }
                    thread::sleep(POLL);
                }
                assert_eq!(unsafe { libc::kill(pid, libc::SIGKILL) }, 0);
                // The kernel's file changes at once, as one rename does.
                fs::write(cgroup.join("events.next"), "populated 0\nfrozen 0\n").unwrap();
                fs::rename(cgroup.join("events.next"), cgroup.join("cgroup.events")).unwrap();
            })
        };
        Environment { cgroup, sandbox, kernel: Some(kernel) }
    }

    impl Environment {
        /// Whether `cgroup.kill` ended the sandbox.
        fn ended(&mut self) -> bool {
            self.kernel.take().unwrap().join().unwrap();
            if !self.cgroup.join("cgroup.kill").exists() { return false; }
            fs::read_to_string(self.cgroup.join("cgroup.kill")).unwrap() == "1" && self.sandbox.wait().unwrap().signal() == Some(libc::SIGKILL)
        }
    }

    /// Whether the process `pid` has gone, waiting a moment for its new parent to reap it.
    fn gone(pid: i32) -> bool {
        let began = Instant::now();
        while unsafe { libc::kill(pid, 0) } == 0 {
            if began.elapsed() > Duration::from_secs(5) { return false; }
            thread::sleep(POLL);
        }
        true
    }

    // Linux check W15 round 8 item 1: a sandbox that stopped answering keeps `runsc delete` waiting.
    // Its processes are ended through the cgroup first, and the delete then finds them gone.
    #[test]
    fn ends_the_processes_of_an_environment_through_its_cgroup_before_deleting_it() {
        let dir = scratch();
        let (runtime, log) = logged(dir.path(), r#"*" list "*) echo '[{"id":"stuck"}]';;
*" delete "*) [ -e "$dir/cgroup/stuck/cgroup.kill" ] || exec sleep 600;;"#, Duration::from_secs(5));
        let mut environment = environment(dir.path(), "stuck");
        runtime.end_sandbox(&id("stuck")).unwrap();
        assert!(environment.ended());
        assert_eq!(calls(dir.path()).iter().filter(|call| call.ends_with("delete --force stuck")).count(), 1);
        // Linux check W15 round 9 item 2: each step of ending an environment is in the service log.
        let lines = lines(&log);
        assert!(lines.len() == 3
            && lines[0] == "Environment stuck: cgroup.kill written"
            && lines[1].starts_with("Environment stuck: processes ended ") && lines[1].ends_with(" ms after cgroup.kill")
            && lines[2].starts_with("Environment stuck: runsc delete --force finished after "), "{lines:?}");
    }

    // Linux check W15 round 11 item 8: the bundle is deleted on a thread of its own after the
    // environment ended; the log tells how long it took, and for which environment.
    #[test]
    fn logs_how_long_deleting_a_removed_bundle_took() {
        let dir = scratch();
        let removed = dir.path().join("gone.0");
        fs::create_dir_all(removed.join("upper/deep")).unwrap();
        fs::write(removed.join("upper/deep/file"), "left by the task").unwrap();
        let log = Arc::new(Mutex::new(Vec::new()));
        discard(log.clone(), "Environment gone".to_owned(), removed.clone()).join().unwrap();
        assert!(!removed.exists());
        let lines = lines(&log);
        assert!(lines.len() == 1 && lines[0].starts_with("Environment gone: bundle removed after ") && lines[0].ends_with(" ms"), "{lines:?}");
    }

    // Linux check W15 round 8 item 1: runsc lists nothing for the environment while its cgroup still
    // holds processes, for one when `runsc create` failed before runsc recorded its sandbox.
    // Linux check W15 round 11 item 5: without a record of the sandbox runsc removes none of its
    // cgroups, so ending the environment removes the empty cgroup.
    #[test]
    fn ends_the_processes_of_an_environment_runsc_does_not_list_and_removes_its_cgroup() {
        let dir = scratch();
        // cgroupfs shows its interface files in every cgroup and rmdir passes over them; the
        // stand-in takes them away by the time the cgroup is empty and runsc is asked.
        let (runtime, log) = logged(dir.path(), r#"*" list "*) rm "$dir/cgroup/orphan/"cgroup.*; echo '[]';;"#, Duration::from_secs(5));
        let mut environment = environment(dir.path(), "orphan");
        runtime.end_sandbox(&id("orphan")).unwrap();
        environment.kernel.take().unwrap().join().unwrap();
        assert_eq!(environment.sandbox.wait().unwrap().signal(), Some(libc::SIGKILL));
        assert!(!calls(dir.path()).iter().any(|call| call.contains(" delete ")));
        assert!(!environment.cgroup.exists());
        let lines = lines(&log);
        assert!(lines.len() == 3 && lines[2] == "Environment orphan: cgroup removed; runsc kept no record of the sandbox", "{lines:?}");
        // An environment with neither a cgroup nor a record has nothing to remove.
        runtime.end_sandbox(&id("orphan")).unwrap();
        assert_eq!(self::lines(&log).len(), 3);
    }

    // Linux check W15 round 8 item 1: `runsc list` that does not return (it waits for another
    // sandbox's state, for one) neither keeps the environment running nor its runsc state.
    #[test]
    fn ends_and_deletes_an_environment_while_runsc_list_does_not_return() {
        let dir = scratch();
        let (runtime, log) = logged(dir.path(), r#"*" list "*) exec sleep 600;;"#, Duration::from_secs(3));
        let mut environment = environment(dir.path(), "other");
        runtime.end_sandbox(&id("other")).unwrap();
        assert!(environment.ended());
        assert_eq!(calls(dir.path()).iter().filter(|call| call.ends_with("delete --force other")).count(), 1);
        assert!(noted(&log, "Environment other: runsc list failed after ", "did not finish within 3 s"), "{:?}", lines(&log));
        assert!(noted(&log, "Environment other: runsc delete --force finished after ", ""), "{:?}", lines(&log));
    }

    // Linux check W15 round 8 item 1: `runsc create` past its limit leaves the sandbox it started,
    // which runs outside its process group; the failed creation ends it through the cgroup.
    #[test]
    fn a_creation_past_its_limit_leaves_no_process_of_the_environment() {
        let dir = scratch();
        let (runtime, log) = logged(dir.path(), r#"*" list "*) echo '[{"id":"late"}]';;
*" create "*) exec sleep 600;;"#, Duration::from_secs(3));
        let mut environment = environment(dir.path(), "late");
        let (_host, guest) = UnixStream::pair().unwrap();
        let error = runtime.create_sandbox(&id("late"), dir.path(), guest).unwrap_err();
        assert!(timed_out(&error), "{error}");
        assert!(environment.ended());
        assert!(calls(dir.path()).iter().any(|call| call.ends_with("delete --force late")));
        assert!(noted(&log, "Environment late: runsc create failed after ", "did not finish within 3 s"), "{:?}", lines(&log));
    }

    // Linux check W15 round 9 item 1: gVisor makes the descriptors it takes as the sandbox's stdio
    // non-blocking, in the host's file description. The sandbox's errors therefore go to a pipe of
    // its own, which envctl copies into its log, and envctl's own stderr stays blocking.
    #[test]
    fn copies_what_the_sandbox_writes_to_its_errors_into_the_service_log() {
        let dir = scratch();
        let (runtime, log) = logged(dir.path(), r#"*" create "*) echo "sandbox says" >&2; (sleep 1; echo "and later" >&2) &;;"#, Duration::from_secs(5));
        let (_host, guest) = UnixStream::pair().unwrap();
        runtime.create_sandbox(&id("chatty"), dir.path(), guest).unwrap();
        let began = Instant::now();
        while !noted(&log, "Environment chatty: and later", "") {
            assert!(began.elapsed() < Duration::from_secs(10), "{:?}", lines(&log));
            thread::sleep(POLL);
        }
        assert_eq!(lines(&log), ["Environment chatty: sandbox says", "Environment chatty: and later"]);
    }

    /// Waits until the log holds a line that starts with `start`.
    fn wait_for(log: &Mutex<Vec<u8>>, start: &str) {
        let began = Instant::now();
        while !noted(log, start, "") {
            assert!(began.elapsed() < Duration::from_secs(10), "{:?}", lines(log).iter().map(|line| &line[..line.len().min(80)]).collect::<Vec<_>>());
            thread::sleep(POLL);
        }
    }

    // Linux check W15 round 11 item 3: a sandbox that writes errors with no line end holds no more
    // than one line's limit in memory, and the log takes no more of a line than that.
    #[test]
    fn cuts_a_sandbox_error_line_at_8_kib_and_passes_over_the_rest_of_it() {
        let dir = scratch();
        let (runtime, log) = logged(dir.path(), r#"*" create "*) head -c 20000 /dev/zero | tr '\0' x >&2; echo >&2; echo next >&2
  head -c 8192 /dev/zero | tr '\0' w >&2; echo >&2; head -c 9000 /dev/zero | tr '\0' y >&2;;"#, Duration::from_secs(5));
        let (_host, guest) = UnixStream::pair().unwrap();
        runtime.create_sandbox(&id("long"), dir.path(), guest).unwrap();
        wait_for(&log, "Environment long: y");
        assert_eq!(lines(&log), [
            format!("Environment long: {} [line cut at 8 KiB]", "x".repeat(8192)),
            "Environment long: next".to_owned(),
            format!("Environment long: {}", "w".repeat(8192)),
            format!("Environment long: {} [line cut at 8 KiB]", "y".repeat(8192)),
        ]);
    }

    // Linux check W15 round 11 item 3: the log takes about 1 MiB of one sandbox's errors; the rest is
    // still read, so the sandbox never waits on a full pipe.
    #[test]
    fn logs_about_1_mib_of_a_sandbox_errors_and_reads_the_rest() {
        let dir = scratch();
        // `runsc create` returns only once the whole 2 MiB was read.
        let (runtime, log) = logged(dir.path(), r#"*" create "*) yes "$(head -c 999 /dev/zero | tr '\0' z)" | head -n 2048 >&2;;"#, Duration::from_secs(10));
        let (_host, guest) = UnixStream::pair().unwrap();
        runtime.create_sandbox(&id("loud"), dir.path(), guest).unwrap();
        wait_for(&log, "Environment loud: sandbox errors past 1 MiB");
        let lines = lines(&log);
        let (last, logged) = lines.split_last().unwrap();
        assert_eq!(last, "Environment loud: sandbox errors past 1 MiB are not logged");
        let line = format!("Environment loud: {}", "z".repeat(999));
        assert!(logged.iter().all(|logged| *logged == line), "{}", logged.len());
        let bytes: usize = logged.iter().map(|line| line.len() + 1).sum();
        assert!(bytes <= 1 << 20 && bytes > (1 << 20) - 1024, "{bytes}");
    }

    // Linux check W15 round 8 item 4: runsc exits but a process it left holds its output pipe. The
    // call ends at its limit with every process of its group.
    #[test]
    fn a_call_ends_at_its_limit_while_a_process_it_left_holds_its_output() {
        let dir = scratch();
        let runtime = runtime(dir.path(), r#"*" start "*) sleep 600 & echo $! > "$dir/left";;"#, Duration::from_secs(3));
        let began = Instant::now();
        let error = runtime.dispatch(start("held")).map(|_| ()).unwrap_err();
        assert!(timed_out(&error), "{error}");
        assert!(began.elapsed() < Duration::from_secs(10));
        assert!(gone(fs::read_to_string(dir.path().join("left")).unwrap().trim().parse().unwrap()));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_group_denied_while_exiting_must_disappear_after_reaping() {
        use rustix::io::Errno;
        let mut observations = [false, false, true].into_iter();
        let mut polls = 0;
        confirm_group_exit(
            || Ok(observations.next().unwrap()),
            || Err(Errno::SRCH),
            || { polls += 1; true },
        ).unwrap();
        assert_eq!(polls, 2);

        for remaining in [Err(Errno::PERM), Ok(())] {
            let error = confirm_group_exit(|| Ok(true), || remaining, || panic!("already reaped")).unwrap_err();
            assert_eq!(error.raw_os_error(), Some(libc::EPERM));
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_live_child_at_the_reap_deadline_keeps_the_permission_error() {
        let mut polls = [true, false].into_iter();
        let error = confirm_group_exit(|| Ok(false), || panic!("child still running"), || polls.next().unwrap()).unwrap_err();
        assert_eq!(error.raw_os_error(), Some(libc::EPERM));
        assert_eq!(polls.len(), 0);
    }

    // Linux check W15 round 8 item 4: a call that writes more than `OUTPUT_LIMIT` is ended.
    #[test]
    fn a_call_whose_output_exceeds_its_limit_is_ended() {
        let dir = scratch();
        let runtime = runtime(dir.path(), r#"*" start "*) echo $$ > "$dir/loud"; exec head -c 67108864 /dev/zero;;"#, Duration::from_secs(30));
        let began = Instant::now();
        let error = runtime.dispatch(start("loud")).map(|_| ()).unwrap_err();
        assert!(!timed_out(&error) && error.to_string().contains("output"), "{error}");
        assert!(began.elapsed() < Duration::from_secs(10));
        assert!(gone(fs::read_to_string(dir.path().join("loud")).unwrap().trim().parse().unwrap()));
    }

    fn start(id: &str) -> Request { serde_json::from_str(&format!(r#"{{"op":"start","envId":"{id}"}}"#)).unwrap() }

    #[test]
    fn the_agent_program_is_a_single_file_only_its_owner_can_change() {
        let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent").canonicalize().unwrap();
        let fixture = tempfile::tempdir_in(scratch).unwrap();
        let uid = unsafe { libc::geteuid() };
        let envd = fixture.path().join("envd");
        fs::write(&envd, b"program").unwrap();
        for (mode, accepted) in [(0o755, true), (0o555, true), (0o775, false), (0o757, false), (0o644, false), (0o750, false)] {
            fs::set_permissions(&envd, Permissions::from_mode(mode)).unwrap();
            assert_eq!(installed_program(&envd, uid).is_ok(), accepted, "{mode:o}");
        }
        fs::set_permissions(&envd, Permissions::from_mode(0o755)).unwrap();
        assert!(installed_program(&envd, uid + 1).is_err());
        let link = fixture.path().join("link");
        std::os::unix::fs::symlink(&envd, &link).unwrap();
        assert!(installed_program(&link, uid).is_err());
        fs::hard_link(&envd, fixture.path().join("second-name")).unwrap();
        assert!(installed_program(&envd, uid).is_err());
        assert!(installed_program(fixture.path(), uid).is_err());
        assert!(installed_program(&fixture.path().join("missing"), uid).is_err());
    }

    #[test]
    fn mount_points_the_task_replaced_become_plain_entries_of_its_own_root() {
        let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent").canonicalize().unwrap();
        let fixture = tempfile::tempdir_in(scratch).unwrap();
        let (uid, gid) = (unsafe { libc::geteuid() }, unsafe { libc::getegid() });
        let outside = fixture.path().join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("kept"), b"host").unwrap();
        let restore = |root: &Path| {
            for (relative, file) in MOUNT_POINTS { restore_mount_point(root, relative, file, uid, gid).unwrap(); }
            assert!(fs::symlink_metadata(root.join("workspace")).unwrap().is_dir());
            assert!(fs::symlink_metadata(root.join("opt")).unwrap().is_dir());
            assert!(fs::symlink_metadata(root.join("opt/abu-skills")).unwrap().is_dir());
            assert!(fs::symlink_metadata(root.join("usr/local/bin")).unwrap().is_dir());
            assert!(fs::symlink_metadata(root.join("usr/local/bin/envd")).unwrap().is_file());
            assert_eq!(fs::read_dir(&outside).unwrap().count(), 1);
            assert_eq!(fs::read(outside.join("kept")).unwrap(), b"host");
        };

        let intact = fixture.path().join("intact");
        fs::create_dir_all(intact.join("opt/abu-skills")).unwrap();
        fs::create_dir_all(intact.join("usr/local/bin")).unwrap();
        fs::create_dir(intact.join("workspace")).unwrap();
        fs::write(intact.join("usr/local/bin/envd"), b"image").unwrap();
        fs::write(intact.join("opt/other"), b"kept").unwrap();
        fs::set_permissions(intact.join("usr/local"), Permissions::from_mode(0o2775)).unwrap();
        restore(&intact);
        assert_eq!(fs::read(intact.join("usr/local/bin/envd")).unwrap(), b"image");
        assert_eq!(fs::read(intact.join("opt/other")).unwrap(), b"kept");
        assert_eq!(fs::metadata(intact.join("usr/local")).unwrap().mode() & 0o7777, 0o2775);

        let links = fixture.path().join("links");
        fs::create_dir_all(links.join("usr/local")).unwrap();
        std::os::unix::fs::symlink(&outside, links.join("workspace")).unwrap();
        std::os::unix::fs::symlink(&outside, links.join("opt")).unwrap();
        std::os::unix::fs::symlink(&outside, links.join("usr/local/bin")).unwrap();
        restore(&links);
        assert_eq!(fs::metadata(links.join("workspace")).unwrap().mode() & 0o7777, 0o755);

        let kinds = fixture.path().join("kinds");
        fs::create_dir_all(kinds.join("usr/local/bin/envd/nested")).unwrap();
        std::os::unix::fs::symlink(&outside, kinds.join("usr/local/bin/envd/nested/link")).unwrap();
        fs::create_dir(kinds.join("opt")).unwrap();
        fs::write(kinds.join("opt/abu-skills"), b"file").unwrap();
        fs::write(kinds.join("workspace"), b"file").unwrap();
        restore(&kinds);
        assert_eq!(fs::metadata(kinds.join("usr/local/bin/envd")).unwrap().len(), 0);
        // What the task left stays whole under a spare name beside the restored entry.
        let spare = |dir: &Path| fs::read_dir(dir).unwrap().map(|entry| entry.unwrap().path())
            .find(|path| path.file_name().unwrap().to_str().unwrap().starts_with(".abu-replaced-")).unwrap();
        assert!(fs::symlink_metadata(spare(&kinds.join("usr/local/bin")).join("nested/link")).unwrap().is_symlink());
        assert_eq!(fs::read(spare(&kinds.join("opt"))).unwrap(), b"file");
        assert_eq!(fs::read(spare(&kinds)).unwrap(), b"file");
        assert_eq!(fs::read_link(spare(&links.join("usr/local"))).unwrap(), outside);

        let empty = fixture.path().join("empty");
        fs::create_dir(&empty).unwrap();
        restore(&empty);
    }

    // The abu group can write where a mount point is made once a task folder was opened to it, and
    // swap a new entry for a link before its owner and mode are set.
    #[test]
    fn a_new_mount_point_gets_its_owner_and_mode_through_the_opened_entry() {
        use rustix::fs::{CWD, Mode, openat};
        let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent").canonicalize().unwrap();
        let fixture = tempfile::tempdir_in(scratch).unwrap();
        let (uid, gid) = (unsafe { libc::geteuid() }, unsafe { libc::getegid() });
        let secret = fixture.path().join("secret");
        fs::write(&secret, b"host").unwrap();
        fs::set_permissions(&secret, Permissions::from_mode(0o600)).unwrap();
        let root = fixture.path().join("root");
        fs::create_dir(&root).unwrap();
        let parent = openat(CWD, &root, OPEN_DIRECTORY, Mode::empty()).unwrap();

        // A link that is already at the name is never followed.
        std::os::unix::fs::symlink(&secret, root.join("envd")).unwrap();
        assert!(create_owned(&parent, "envd", false, uid, gid).is_err());
        assert!(create_owned(&parent, "envd", true, uid, gid).is_err());
        assert_eq!(fs::metadata(&secret).unwrap().mode() & 0o7777, 0o600);

        // An entry swapped for a link once it was made: the owner and mode went to the entry made.
        let made = create_owned(&parent, "workspace", true, uid, gid).unwrap();
        fs::rename(root.join("workspace"), root.join("moved")).unwrap();
        std::os::unix::fs::symlink(&secret, root.join("workspace")).unwrap();
        rustix::fs::fchmod(&made, Mode::from_raw_mode(0o755)).unwrap();
        assert_eq!(fs::metadata(&secret).unwrap().mode() & 0o7777, 0o600);
        assert_eq!(fs::metadata(root.join("moved")).unwrap().mode() & 0o7777, 0o755);

        // A spare name never replaces an entry already there.
        set_aside_at(&parent, "envd").unwrap();
        assert!(fs::symlink_metadata(root.join("envd")).is_err());
        assert_eq!(fs::read_dir(&root).unwrap().filter(|entry| entry.as_ref().unwrap().file_name().to_str().unwrap()
            .starts_with(REPLACED_PREFIX)).count(), 1);
        assert_eq!(fs::read(&secret).unwrap(), b"host");
    }

    #[test]
    fn the_overlay_root_turns_directory_renames_off() {
        let options = overlay_options(Path::new("/var/lib/abu/images/v1/task-rootfs"), Path::new("/var/lib/abu/envs/e1"));
        assert_eq!(options.split(',').collect::<Vec<_>>(), [
            "lowerdir=/var/lib/abu/images/v1/task-rootfs", "upperdir=/var/lib/abu/envs/e1/upper",
            "workdir=/var/lib/abu/envs/e1/work", "redirect_dir=off",
        ]);
    }

    // A recreated environment finds the upper directory owned by the task user from its first run.
    #[test]
    fn the_upper_directory_belongs_to_the_task_user_on_every_creation() {
        let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent").canonicalize().unwrap();
        let fixture = tempfile::tempdir_in(scratch).unwrap();
        let (uid, gid) = (unsafe { libc::geteuid() }, unsafe { libc::getegid() });
        let upper = fixture.path().join("upper");
        for mode in [0o700, 0o2777] {
            ensure_task_root(&upper, uid, gid, false).unwrap();
            let root = fs::metadata(&upper).unwrap();
            assert!(is_task_root(&root, uid, gid));
            assert!(!is_task_root(&root, uid + 1, gid) && !is_task_root(&root, uid, gid + 1));
            fs::set_permissions(&upper, Permissions::from_mode(mode)).unwrap();
            assert!(!is_task_root(&fs::metadata(&upper).unwrap(), uid, gid));
        }
        assert!(protected(&upper).is_err());
        let link = fixture.path().join("link");
        std::os::unix::fs::symlink(&upper, &link).unwrap();
        assert!(ensure_task_root(&link, uid, gid, false).is_err());
        let file = fixture.path().join("file");
        fs::write(&file, b"").unwrap();
        assert!(ensure_task_root(&file, uid, gid, false).is_err());
    }

    #[test]
    fn resumes_skills_publication_after_the_owner_was_written() {
        let dir = scratch();
        let bundle = dir.path();
        let id: Id = serde_json::from_str(r#""task""#).unwrap();
        let stage = bundle.join("skills-pending");
        fs::create_dir(&stage).unwrap();
        let info = fs::symlink_metadata(&stage).unwrap();
        persist(&bundle.join("skills-owner.json"), &skills_owner(&id, &info).unwrap()).unwrap();
        let mounted = prepare_skills(&id, bundle).unwrap();
        assert_eq!(mounted.metadata().unwrap().ino(), info.ino());
        assert!(!stage.exists());
        let config = oci_config(&id, "files", "skills-mount", "envd", ImageKind::Task, 4 << 30).unwrap();
        let skills = config["mounts"].as_array().unwrap().iter()
            .find(|mount| mount["destination"] == "/opt/abu-skills").unwrap();
        assert_eq!(skills["source"], "skills-mount");
        assert!(skills["options"].as_array().unwrap().contains(&serde_json::json!("ro")));
    }

    #[test]
    fn prepares_the_same_owned_skills_directory_and_rejects_substitutions() {
        let dir = scratch();
        let bundle = dir.path().join("bundle");
        fs::create_dir(&bundle).unwrap();
        let id: Id = serde_json::from_str(r#""task""#).unwrap();
        let skills = bundle.join("skills");
        let first = prepare_skills(&id, &bundle).unwrap();
        fs::write(skills.join("partial"), "interrupted").unwrap();
        let reopened = prepare_skills(&id, &bundle).unwrap();
        assert_eq!(first.metadata().unwrap().ino(), reopened.metadata().unwrap().ino());
        assert_eq!(reopened.metadata().unwrap().mode() & 0o777, 0o770);
        let marker = bundle.join("skills-owner.json");
        let saved = dir.path().join("saved");
        fs::rename(&marker, &saved).unwrap();
        std::os::unix::fs::symlink(&saved, &marker).unwrap();
        assert!(prepare_skills(&id, &bundle).is_err());
        fs::rename(&saved, marker).unwrap();
        fs::rename(&skills, &saved).unwrap();
        std::os::unix::fs::symlink(&saved, &skills).unwrap();
        assert!(prepare_skills(&id, &bundle).is_err());
        fs::remove_file(&skills).unwrap();
        fs::create_dir(&skills).unwrap();
        assert!(prepare_skills(&id, &bundle).is_err());
        assert_eq!(fs::read_to_string(saved.join("partial")).unwrap(), "interrupted");
    }

    #[test]
    fn clears_owned_skills_links_without_touching_workspace_and_removes_empty_bundle() {
        let dir = scratch();
        let workspace = dir.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let important = workspace.join("important.txt");
        fs::write(&important, "user-task-file").unwrap();

        let bundle = dir.path().join("bundle");
        fs::create_dir(&bundle).unwrap();
        let id: Id = serde_json::from_str(r#""task""#).unwrap();

        let skills = bundle.join("skills");
        fs::create_dir(&skills).unwrap();
        std::os::unix::fs::symlink(&workspace, skills.join("ws-symlink")).unwrap();
        fs::hard_link(&important, skills.join("important-hardlink.txt")).unwrap();
        let owner = skills_owner(&id, &fs::symlink_metadata(&skills).unwrap()).unwrap();
        persist(&bundle.join("skills-owner.json"), &owner).unwrap();

        clear_owned_skills(&id, &bundle).unwrap();
        assert!(!skills.exists());
        assert!(!bundle.join("skills-owner.json").exists());
        assert!(!bundle.exists());
        assert_eq!(fs::read_to_string(&important).unwrap(), "user-task-file");

        // A non-empty bundle keeps its remaining entries after owned skills are cleared.
        let retained = dir.path().join("retained");
        fs::create_dir(&retained).unwrap();
        fs::create_dir(retained.join("upper")).unwrap();
        let retained_skills = retained.join("skills");
        fs::create_dir(&retained_skills).unwrap();
        let retained_owner = skills_owner(&id, &fs::symlink_metadata(&retained_skills).unwrap()).unwrap();
        persist(&retained.join("skills-owner.json"), &retained_owner).unwrap();
        let alias = dir.path().join("alias");
        std::os::unix::fs::symlink(&retained, &alias).unwrap();
        clear_owned_skills(&id, &alias).unwrap();
        assert!(retained_skills.is_dir());
        clear_owned_skills(&id, &retained).unwrap();
        assert!(!retained_skills.exists());
        assert!(retained.join("upper").is_dir());

        // Replacing skills or skills-owner.json with a symlink refuses removal.
        let bundle2 = dir.path().join("bundle2");
        fs::create_dir(&bundle2).unwrap();
        let skills2 = bundle2.join("skills");
        fs::create_dir(&skills2).unwrap();
        let owner2 = skills_owner(&id, &fs::symlink_metadata(&skills2).unwrap()).unwrap();
        persist(&bundle2.join("skills-owner.json"), &owner2).unwrap();
        fs::remove_dir(&skills2).unwrap();
        std::os::unix::fs::symlink(&workspace, &skills2).unwrap();
        clear_owned_skills(&id, &bundle2).unwrap();
        assert!(fs::symlink_metadata(&skills2).unwrap().is_symlink());
        assert_eq!(fs::read_to_string(&important).unwrap(), "user-task-file");

        let bundle3 = dir.path().join("bundle3");
        fs::create_dir(&bundle3).unwrap();
        let skills3 = bundle3.join("skills");
        fs::create_dir(&skills3).unwrap();
        fs::write(skills3.join("keep.txt"), "kept").unwrap();
        let owner3 = skills_owner(&id, &fs::symlink_metadata(&skills3).unwrap()).unwrap();
        let external_owner = dir.path().join("external-owner.json");
        fs::write(&external_owner, &owner3).unwrap();
        std::os::unix::fs::symlink(&external_owner, bundle3.join("skills-owner.json")).unwrap();
        clear_owned_skills(&id, &bundle3).unwrap();
        assert_eq!(fs::read_to_string(skills3.join("keep.txt")).unwrap(), "kept");
    }

    #[test]
    fn writes_configuration_and_binding_before_subdirectories_on_fresh_creation() {
        let dir = scratch();
        let bundle = dir.path().join("bundle");
        fs::create_dir(&bundle).unwrap();
        // Stop at the first subdirectory, before the quota walk.
        fs::write(bundle.join("upper"), b"obstruct").unwrap();

        let protocol: serde_json::Value = serde_json::from_str(include_str!("../protocol.json")).unwrap();
        let request: Request = serde_json::from_value(protocol["examples"]["recreate"].clone()).unwrap();
        let Request::Recreate { env_id: id, expected, .. } = request else { panic!("Expected recreation") };
        let rt = runtime(dir.path(), "*) exit 2;;", RUNSC_LIMIT);
        let workspace = Workspace { kind: expected.workspace.kind, id: expected.workspace.id.clone() };
        let binding = Binding::new(&id, workspace, expected.image_version.clone(), expected.image_kind);
        assert!(rt.create_in_bundle(&id, binding, 4 << 30, 20 << 30, &bundle, Allocation::Fresh).is_err());

        fs::remove_file(bundle.join("upper")).unwrap();
        let config: serde_json::Value = serde_json::from_slice(&fs::read(bundle.join("config.json")).unwrap()).unwrap();
        assert_eq!(config["linux"]["cgroupsPath"], format!("/system.slice/abu-envctl.service/{}", id.get()));
        assert_eq!(environment_status(&id, &bundle, None, &expected).unwrap(), EnvironmentStatus::Missing);
        verify_removal(&id, &bundle, Some(&expected)).unwrap();
    }
}
