use abu_envctl::{Id, Kind, Request, TASK_UID, Workspace, checked_directory, oci_config, persist};
use crate::relay::Relay;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, fmt, fs::{self, File, Permissions}, io::{self, Read}, os::{fd::{AsRawFd, OwnedFd}, unix::{fs::{MetadataExt, PermissionsExt}, net::UnixStream}}, path::{Path, PathBuf}, process::{Child, Command, ExitStatus, Stdio}, sync::{Arc, Mutex}, thread, time::{Duration, Instant}};

const DATA: &str = "/var/lib/abu";
// Only the root installer can replace the executable used by this service.
const RUNSC: &str = "/opt/abu/bin/runsc";
const STATE: &str = "/run/abu-envctl/runsc";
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
const POLL: Duration = Duration::from_millis(10);

/// The runsc executable, the cgroup that holds the environments' cgroups, and how long a runsc
/// call may take.
pub struct Host { pub runsc: PathBuf, pub cgroup: PathBuf, pub limit: Duration }

impl Host {
    pub fn installed() -> Self { Self { runsc: RUNSC.into(), cgroup: CGROUP.into(), limit: RUNSC_LIMIT } }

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

pub fn timed_out(error: &io::Error) -> bool { error.get_ref().is_some_and(|inner| inner.is::<TimedOut>()) }

/// Waits for `child` for at most `limit`; past it, ends the process with SIGKILL.
fn finish(mut child: Child, limit: Duration, program: &Command) -> io::Result<ExitStatus> {
    let started = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? { return Ok(status); }
        if started.elapsed() >= limit {
            child.kill()?;
            child.wait()?;
            let name = Path::new(program.get_program()).file_name().unwrap_or_default().to_string_lossy();
            let args: Vec<_> = program.get_args().map(|arg| arg.to_string_lossy()).collect();
            let call = args.iter().rev().take(3).rev().map(|arg| arg.as_ref()).collect::<Vec<_>>().join(" ");
            return Err(io::Error::new(io::ErrorKind::TimedOut, TimedOut(format!("{name} {call} did not finish within {} s and was ended", limit.as_secs()))));
        }
        thread::sleep(POLL);
    }
}

/// Runs `cmd` for at most `limit` and returns its output. A process that outlives the limit is
/// ended, and its output is no longer waited for.
fn run(cmd: &mut Command, limit: Duration) -> io::Result<Vec<u8>> {
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    let reader = |pipe: Option<Box<dyn Read + Send>>| thread::spawn(move || -> io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        pipe.unwrap().read_to_end(&mut bytes)?;
        Ok(bytes)
    });
    let stdout = reader(child.stdout.take().map(|pipe| Box::new(pipe) as Box<dyn Read + Send>));
    let stderr = reader(child.stderr.take().map(|pipe| Box::new(pipe) as Box<dyn Read + Send>));
    let status = finish(child, limit, cmd)?;
    let (stdout, stderr) = (stdout.join().unwrap()?, stderr.join().unwrap()?);
    if !status.success() { return Err(io::Error::other(format!("{status}: {}", String::from_utf8_lossy(&stderr)))); }
    Ok(stdout)
}

fn protected(dir: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(dir)?;
    if dir.canonicalize()? != dir || !metadata.is_dir() || metadata.uid() != 0 || metadata.mode() & 0o022 != 0 {
        return Err(io::Error::other(format!("Expected root-controlled directory: {}", dir.display())));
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

fn mounted(path: &Path) -> io::Result<bool> {
    let mut cmd = command("/usr/bin/mountpoint");
    cmd.arg("--quiet").arg(path).stdin(Stdio::null());
    match finish(cmd.spawn()?, TOOL_LIMIT, &cmd)?.code() {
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
struct Binding { workspace: Workspace, image: Id }
struct Live { relay: Arc<Relay> }

/// The environments. A request for an environment holds that environment's lock (`EnvLocks`) for
/// all its steps, runsc calls and walks included, so requests for other environments go on
/// meanwhile. The mutexes here guard only what all environments share, and no external process
/// runs while one is held: `live`, the streams of the running environments, and `projects`, the
/// counter of quota projects.
pub struct Runtime { host: Host, live: Mutex<HashMap<Id, Live>>, projects: Mutex<()> }
pub enum Reply { Done, Attach(Arc<Relay>), Bytes(u64), Usage { bytes: u64, includes_workspace: bool, initial_workspace_bytes: u64 } }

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
/// It runs outside the lifecycle mutex: reading a large tree must not hold up other environments.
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
            });
        }
    }
    Ok(Reply::Usage { bytes: abu_envctl::allocated_bytes(open_target(&target)?)?, includes_workspace: false, initial_workspace_bytes: 0 })
}

/// Lets the daemon, which runs as abu without capabilities, read and write what the task account
/// made private: see `grant_access`. Like `usage`, it runs outside the lifecycle mutex.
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

pub fn prepare_service() -> io::Result<()> {
    for dir in ["/opt", "/opt/abu", DATA] { protected_entries(Path::new(dir))?; }
    protected(Path::new("/opt/abu/bin"))?;
    let runtime = fs::symlink_metadata(RUNSC)?;
    if !runtime.is_file() || runtime.uid() != 0 || runtime.mode() & 0o022 != 0 {
        return Err(io::Error::other("Expected a root-controlled runsc executable"));
    }
    for dir in ["/var/lib/abu/envs", "/var/lib/abu/images", "/run/abu-envctl"] { protected(Path::new(dir))?; }
    ensure_directory(Path::new(STATE))?;
    let cgroup = Path::new(CGROUP);
    let manager = cgroup.join(".manager");
    if !manager.try_exists()? { fs::create_dir(&manager)?; }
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
            Request::Create { env_id, workspace, image_version, upper_bytes, memory_bytes } =>
                self.create(env_id, Binding { workspace, image: image_version }, upper_bytes, memory_bytes)?,
            Request::Exec { env_id } => {
                let live = self.live.lock().unwrap();
                return Ok(Reply::Attach(live.get(&env_id).ok_or_else(|| io::Error::other("Environment has no live streams"))?.relay.clone()));
            }
            Request::MemoryCurrent { env_id } => {
                if !self.live.lock().unwrap().contains_key(&env_id) { return Err(io::Error::other("Unknown live environment")); }
                let value = fs::read_to_string(self.host.cgroup.join(env_id.get()).join("memory.current"))?;
                return Ok(Reply::Bytes(value.trim().parse().map_err(io::Error::other)?));
            }
            Request::Start { env_id } => { run(self.host.runsc().args(["start", env_id.get()]), self.host.limit)?; }
            Request::Pause { env_id } => { run(self.host.runsc().args(["pause", env_id.get()]), self.host.limit)?; }
            Request::Resume { env_id } => { run(self.host.runsc().args(["resume", env_id.get()]), self.host.limit)?; }
            Request::Stop { env_id } => self.remove(&env_id, false)?,
            Request::Delete { env_id } => self.remove(&env_id, true)?,
        }
        Ok(Reply::Done)
    }

    fn exists(&self, id: &Id) -> io::Result<bool> {
        #[derive(Deserialize)]
        struct Container { id: String }
        let list = run(self.host.runsc().args(["list", "--format=json"]), self.host.limit)?;
        let containers: Option<Vec<Container>> = serde_json::from_slice(&list)?;
        Ok(containers.into_iter().flatten().any(|entry| entry.id == id.get()))
    }

    /// Creates an environment and walks its task folder, which can be large, for its quota.
    fn create(&self, id: Id, binding: Binding, upper_bytes: u64, memory_bytes: u64) -> io::Result<()> {
        let pages = unsafe { libc::sysconf(libc::_SC_PHYS_PAGES) };
        let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
        if pages <= 0 || page_size <= 0 { return Err(io::Error::other("Cannot determine host memory")); }
        let total = pages as u64 * page_size as u64;
        abu_envctl::validate_limits(total, memory_bytes, upper_bytes)?;
        let bundle = Path::new(DATA).join("envs").join(id.get());
        if self.live.lock().unwrap().contains_key(&id) || self.exists(&id)? { return Err(io::Error::other("Environment already exists")); }
        let fresh = !bundle.try_exists()?;
        ensure_directory(&bundle)?;
        let result = self.create_in_bundle(&id, binding, total, upper_bytes, &bundle, fresh);
        if result.is_err() && fresh { self.remove(&id, true)?; }
        let Some(quota) = result? else { return Ok(()) };
        if let Err(error) = quota.apply() {
            self.remove(&id, fresh).map_err(|cleanup| io::Error::other(format!("{error}; environment cleanup: {cleanup}")))?;
            return Err(error);
        }
        Ok(())
    }

    fn create_in_bundle(&self, id: &Id, binding: Binding, total: u64, upper_bytes: u64, bundle: &Path, fresh: bool) -> io::Result<Option<Quota>> {
        let data = Path::new(DATA);
        let saved = bundle.join("binding.json");
        let restoring = saved.try_exists()?;
        if restoring && serde_json::from_slice::<Binding>(&fs::read(&saved)?)? != binding {
            return Err(io::Error::other("Environment binding changed"));
        }
        for subdir in ["upper", "work", "merged", "workspace-mount", "skills-mount"] {
            let path = bundle.join(subdir);
            if path.try_exists()? && mounted(&path)? { return Err(io::Error::other("Environment is already mounted")); }
            ensure_directory(&path)?;
        }
        let merged = bundle.join("merged");
        let upper = bundle.join("upper");
        std::os::unix::fs::chown(&upper, Some(0), Some(0))?;
        fs::set_permissions(upper, Permissions::from_mode(0o755))?;
        fs::set_permissions(bundle.join("work"), Permissions::from_mode(0o700))?;
        let workspace_base = data.join(binding.workspace.kind.directory());
        if workspace_base.canonicalize()? != workspace_base { return Err(io::Error::other("Invalid workspace base")); }
        let workspace = checked_directory(&workspace_base, binding.workspace.id.get())?;
        let skills_path = bundle.join("skills");
        if !skills_path.try_exists()? { fs::create_dir(&skills_path)?; }
        let skills = checked_directory(bundle, "skills")?;
        skills.set_permissions(Permissions::from_mode(0o770))?;
        fs::set_permissions(bundle, Permissions::from_mode(0o710))?;
        let image = data.join("images").join(binding.image.get());
        protected(&image)?;
        let lower = image.join("task-rootfs");
        protected(&lower)?;
        let quota = prepare_quota(&self.projects, bundle, upper_bytes, (binding.workspace.kind != Kind::CloudFolder).then_some(&workspace))?;
        let fd_path = |file: &File| format!("/proc/{}/fd/{}", std::process::id(), file.as_raw_fd());
        let workspace_mount = bundle.join("workspace-mount");
        let skills_mount = bundle.join("skills-mount");
        let config = oci_config(id, workspace_mount.to_str().unwrap(), skills_mount.to_str().unwrap(), total)?;
        persist(&bundle.join("config.json"), &serde_json::to_vec(&config)?)?;
        let options = format!("lowerdir={},upperdir={}/upper,workdir={}/work", lower.display(), bundle.display(), bundle.display());
        let (host, guest) = UnixStream::pair()?;
        let relay = Arc::new(Relay::new(host)?);
        let mut cmd = self.host.runsc();
        cmd.arg("create").arg("--bundle").arg(bundle).arg(id.get())
            .stdin(Stdio::from(OwnedFd::from(guest.try_clone()?))).stdout(Stdio::from(OwnedFd::from(guest))).stderr(Stdio::inherit());
        let created = (|| -> io::Result<()> {
            for (source, dest) in [(&workspace, &workspace_mount), (&skills, &skills_mount)] {
                run(command("/usr/bin/mount").args(["--no-canonicalize", "--bind"]).arg(fd_path(source)).arg(dest), TOOL_LIMIT)?;
            }
            run(command("/usr/bin/mount").args(["-t","overlay","-o",&options,"overlay"]).arg(&merged), TOOL_LIMIT)?;
            let root = fs::metadata(&merged)?;
            if root.uid() != 0 || root.gid() != 0 || root.mode() & 0o7777 != 0o755 {
                return Err(io::Error::other("Invalid overlay root ownership or permissions"));
            }
            if !finish(cmd.spawn()?, self.host.limit, &cmd)?.success() { return Err(io::Error::other("runsc create failed")); }
            if !restoring { persist(&saved, &serde_json::to_vec(&binding)?)?; }
            Ok(())
        })();
        if let Err(error) = created {
            if !fresh { self.remove(id, false).map_err(|cleanup| io::Error::other(format!("{error}; environment cleanup: {cleanup}")))?; }
            return Err(error);
        }
        self.live.lock().unwrap().insert(id.clone(), Live { relay });
        Ok(quota)
    }

    /// Deletes the environment's sandbox. A sandbox that stopped answering leaves `runsc delete`
    /// waiting for it: past the time limit, every process of the environment, the sandbox and its
    /// gofer included, is ended through its cgroup, which runsc puts both in, and the sandbox is
    /// deleted again.
    pub(crate) fn end_sandbox(&self, id: &Id) -> io::Result<()> {
        if !self.exists(id)? { return Ok(()); }
        let delete = || run(self.host.runsc().args(["delete", "--force", id.get()]), self.host.limit);
        match delete() {
            Err(error) if timed_out(&error) => {
                self.kill_processes(id).map_err(|kill| io::Error::other(format!("{error}; ending its processes: {kill}")))?;
                delete()?;
            }
            result => { result?; }
        }
        Ok(())
    }

    /// Ends every process in the environment's cgroup and waits until the cgroup is empty.
    fn kill_processes(&self, id: &Id) -> io::Result<()> {
        let cgroup = self.host.cgroup.join(id.get());
        fs::write(cgroup.join("cgroup.kill"), "1")?;
        let started = Instant::now();
        while !fs::read_to_string(cgroup.join("cgroup.events"))?.lines().any(|line| line == "populated 0") {
            if started.elapsed() >= KILL_LIMIT {
                return Err(io::Error::other(format!("Environment processes still ran {} s after cgroup.kill", KILL_LIMIT.as_secs())));
            }
            thread::sleep(POLL);
        }
        Ok(())
    }

    /// Stops the environment and, with `destroy`, removes its bundle: the writable layer with
    /// everything the task left in it, a level at a time (`remove_tree`).
    fn remove(&self, id: &Id, destroy: bool) -> io::Result<()> {
        let bundle = Path::new(DATA).join("envs").join(id.get());
        protected(&bundle)?;
        self.end_sandbox(id)?;
        self.live.lock().unwrap().remove(id);
        for leaf in ["merged", "skills-mount", "workspace-mount"] {
            let path = bundle.join(leaf);
            if path.try_exists()? && mounted(&path)? { run(command("/usr/bin/umount").arg(&path), TOOL_LIMIT)?; }
        }
        if destroy { abu_envctl::remove_tree(&bundle)?; }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn memory_read_requires_a_live_environment() {
        let request = serde_json::from_str(r#"{"op":"memoryCurrent","envId":"missing"}"#).unwrap();
        assert!(Runtime::new(Host::installed()).dispatch(request).is_err());
    }

    // Linux check W15 item 10: the sentry keeps no host descriptor per file it walks.
    #[test]
    fn runs_the_sandbox_without_direct_filesystem_access() {
        let host = Host::installed();
        let command = host.runsc();
        let args: Vec<_> = command.get_args().map(|arg| arg.to_str().unwrap()).collect();
        assert!(args.contains(&"--directfs=false"), "{args:?}");
    }

    // Linux check W15 item 10: `runsc delete` of a sandbox that stopped answering never returns. Its
    // processes are ended through the environment's cgroup, and the second delete finds them gone.
    #[test]
    fn a_delete_that_never_returns_ends_the_environment_through_its_cgroup_and_deletes_again() {
        use std::os::unix::fs::PermissionsExt;
        let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
        fs::create_dir_all(&scratch).unwrap();
        let dir = tempfile::tempdir_in(scratch).unwrap();
        let root = dir.path();
        let runsc = root.join("runsc");
        fs::write(&runsc, format!(concat!(
            "#!/bin/sh\n",
            "for arg; do case \"$arg\" in list) echo '[{{\"id\":\"stuck\"}}]'; exit 0;; esac; done\n",
            "echo \"$*\" >> {root}/calls\n",
            "if [ -e {root}/killed ]; then exit 0; fi\n",
            "exec sleep 600\n"), root = root.display())).unwrap();
        fs::set_permissions(&runsc, fs::Permissions::from_mode(0o755)).unwrap();
        // The cgroup filesystem: the kernel empties the cgroup once `cgroup.kill` is written.
        let cgroup = root.join("cgroup/stuck");
        fs::create_dir_all(&cgroup).unwrap();
        fs::write(cgroup.join("cgroup.events"), "populated 1\nfrozen 0\n").unwrap();
        let kernel = {
            let (cgroup, killed) = (cgroup.clone(), root.join("killed"));
            std::thread::spawn(move || {
                while fs::read_to_string(cgroup.join("cgroup.kill")).is_err() { std::thread::sleep(Duration::from_millis(10)); }
                fs::write(&killed, "").unwrap();
                fs::write(cgroup.join("cgroup.events"), "populated 0\nfrozen 0\n").unwrap();
            })
        };
        let runtime = Runtime::new(Host { runsc, cgroup: root.join("cgroup"), limit: Duration::from_secs(1) });
        let id: Id = serde_json::from_str("\"stuck\"").unwrap();
        runtime.end_sandbox(&id).unwrap();
        kernel.join().unwrap();
        assert_eq!(fs::read_to_string(cgroup.join("cgroup.kill")).unwrap(), "1");
        let calls = fs::read_to_string(root.join("calls")).unwrap();
        assert_eq!(calls.lines().filter(|line| line.ends_with("delete --force stuck")).count(), 2, "{calls}");
    }
}
