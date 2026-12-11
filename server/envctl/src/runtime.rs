use abu_envctl::{Id, Kind, Request, TASK_UID, Workspace, checked_directory, oci_config, persist};
use crate::relay::Relay;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, fs::{self, File, Permissions}, io, os::{fd::{AsRawFd, OwnedFd}, unix::{fs::{MetadataExt, PermissionsExt}, net::UnixStream}}, path::{Path, PathBuf}, process::{Command, Stdio}, sync::{Arc, Mutex}};

const DATA: &str = "/var/lib/abu";
// Only the root installer can replace the executable used by this service.
const RUNSC: &str = "/opt/abu/bin/runsc";
const STATE: &str = "/run/abu-envctl/runsc";
const CGROUP: &str = "/sys/fs/cgroup/system.slice/abu-envctl.service";

fn command(exe: &str) -> Command {
    let mut command = Command::new(exe);
    command.env_clear().env("PATH", "/usr/sbin:/usr/bin:/sbin:/bin").env("LC_ALL", "C");
    command
}

fn run(cmd: &mut Command) -> io::Result<Vec<u8>> {
    let result = cmd.output()?;
    if !result.status.success() { return Err(io::Error::other(format!("{}: {}", result.status, String::from_utf8_lossy(&result.stderr)))); }
    Ok(result.stdout)
}

fn runsc() -> Command {
    let mut cmd = command(RUNSC);
    cmd.args(["--root", STATE, "--platform=systrap", "--network=none", "--overlay2=none"]);
    cmd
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
    match command("/usr/bin/mountpoint").arg("--quiet").arg(path).status()?.code() {
        Some(0) => Ok(true), Some(32) => Ok(false), _ => Err(io::Error::other("Cannot inspect mountpoint")),
    }
}

#[derive(Deserialize)]
struct FindMount { filesystems: Vec<Filesystem> }
#[derive(Deserialize)]
struct Filesystem { target: PathBuf, options: String, fstype: String }

/// With project quotas, the writable layer and the task folder (`workspace`; a shared cloud folder
/// is counted on its own) share one project, so the quota limits and measures both together.
/// This part allocates the project under the lifecycle mutex; `Quota::apply` walks the task folder
/// under the environment's own lock.
fn prepare_quota(bundle: &Path, upper_bytes: u64, workspace: Option<&File>, fresh: bool) -> io::Result<Option<Quota>> {
    let Some(target) = project_filesystem(bundle)? else { return Ok(None) };
    let marker = bundle.join("project-id");
    // A new project is recorded in the bundle by `Quota::apply`, after the task folder's size.
    let project: u32 = if marker.try_exists()? {
        serde_json::from_slice(&std::fs::read(&marker)?)?
    } else {
        // Allocate from the service's reserved project range under the lifecycle mutex.
        let counter = Path::new(DATA).join("envs/.next-project");
        let id: u32 = if counter.try_exists()? { serde_json::from_slice(&std::fs::read(&counter)?)? } else { 0x4000_0000 };
        let next = id.checked_add(1).ok_or_else(|| io::Error::other("Project IDs exhausted"))?;
        persist(&counter, &serde_json::to_vec(&next)?)?;
        id
    };
    for subdir in ["upper", "work"] {
        run(command("/usr/bin/chattr").args(["-p", &project.to_string(), "+P"]).arg(bundle.join(subdir)))?;
    }
    Ok(Some(Quota {
        bundle: bundle.to_path_buf(), target, project, upper_bytes, fresh,
        workspace: workspace.map(File::try_clone).transpose()?,
    }))
}

/// The mount point of the filesystem that holds `bundle`, when it keeps project quotas.
fn project_filesystem(bundle: &Path) -> io::Result<Option<PathBuf>> {
    let bytes = run(command("/usr/bin/findmnt").args(["--json", "--output", "TARGET,OPTIONS,FSTYPE", "--target"]).arg(bundle))?;
    let info: FindMount = serde_json::from_slice(&bytes)?;
    let [fs] = info.filesystems.as_slice() else { return Err(io::Error::other("Ambiguous filesystem")); };
    if !fs.options.split(',').any(|option| matches!(option, "prjquota" | "pquota")) { return Ok(None); }
    if !matches!(fs.fstype.as_str(), "ext4" | "xfs") { return Err(io::Error::other("Unsupported project quota filesystem")); }
    Ok(Some(fs.target.clone()))
}

fn set_project_limit(target: &Path, project: u32, upper_bytes: u64, workspace_bytes: u64) -> io::Result<()> {
    let limit = abu_envctl::project_limit_kib(upper_bytes, workspace_bytes).to_string();
    run(command("/usr/sbin/setquota").args(["-P", &project.to_string(), "0", &limit, "0", "0"]).arg(target))?;
    Ok(())
}

/// The project quota of an environment that `Runtime::create` set up and that still waits for its
/// limit and its task folder.
pub struct Quota { bundle: PathBuf, target: PathBuf, project: u32, upper_bytes: u64, workspace: Option<File>, fresh: bool }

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

/// Creates an environment. Its directories, mounts and sandbox are made under the lifecycle mutex;
/// its task folder, which can be large, is walked under the environment's own lock only, which the
/// caller holds, so other environments go on meanwhile.
pub fn create(runtime: &Mutex<Runtime>, env_id: Id, workspace: Workspace, image_version: Id, upper_bytes: u64, memory_bytes: u64) -> io::Result<Reply> {
    let pages = unsafe { libc::sysconf(libc::_SC_PHYS_PAGES) };
    let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    if pages <= 0 || page_size <= 0 { return Err(io::Error::other("Cannot determine host memory")); }
    let total = pages as u64 * page_size as u64;
    abu_envctl::validate_limits(total, memory_bytes, upper_bytes)?;
    let quota = runtime.lock().unwrap().create(env_id.clone(), Binding { workspace, image: image_version }, total, upper_bytes)?;
    let Some(quota) = quota else { return Ok(Reply::Done) };
    let fresh = quota.fresh;
    if let Err(error) = quota.apply() {
        runtime.lock().unwrap().remove(&env_id, fresh).map_err(|cleanup| io::Error::other(format!("{error}; environment cleanup: {cleanup}")))?;
        return Err(error);
    }
    Ok(Reply::Done)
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
#[derive(Default)]
pub struct Runtime { live: HashMap<Id, Live> }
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
    let bytes = run(command("/usr/bin/findmnt").args(["--json", "--output", "SOURCE", "--target"]).arg(bundle))?;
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
    /// Lifecycle requests that run under the lifecycle mutex; `create`, `usage`, `grant` and
    /// `adopt` take it themselves where they need it.
    pub fn dispatch(&mut self, request: Request) -> io::Result<Reply> {
        match request {
            Request::Create { .. } | Request::Usage { .. } | Request::GrantAccess { .. } | Request::AdoptRestored { .. }
            | Request::AddWorkspaceBytes { .. } => {
                return Err(io::Error::other("Request is served outside the lifecycle mutex"));
            }
            Request::Exec { env_id } => return Ok(Reply::Attach(self.live.get(&env_id).ok_or_else(|| io::Error::other("Environment has no live streams"))?.relay.clone())),
            Request::MemoryCurrent { env_id } => {
                if !self.live.contains_key(&env_id) { return Err(io::Error::other("Unknown live environment")); }
                let value = fs::read_to_string(Path::new(CGROUP).join(env_id.get()).join("memory.current"))?;
                return Ok(Reply::Bytes(value.trim().parse().map_err(io::Error::other)?));
            }
            Request::Start { env_id } => { run(runsc().args(["start", env_id.get()]))?; }
            Request::Pause { env_id } => { run(runsc().args(["pause", env_id.get()]))?; }
            Request::Resume { env_id } => { run(runsc().args(["resume", env_id.get()]))?; }
            Request::Stop { env_id } => self.remove(&env_id, false)?,
            Request::Delete { env_id } => self.remove(&env_id, true)?,
        }
        Ok(Reply::Done)
    }

    fn exists(id: &Id) -> io::Result<bool> {
        #[derive(Deserialize)]
        struct Container { id: String }
        let list = run(runsc().args(["list", "--format=json"]))?;
        let containers: Option<Vec<Container>> = serde_json::from_slice(&list)?;
        Ok(containers.into_iter().flatten().any(|entry| entry.id == id.get()))
    }

    fn create(&mut self, id: Id, binding: Binding, total: u64, upper_bytes: u64) -> io::Result<Option<Quota>> {
        let data = Path::new(DATA);
        let bundle = data.join("envs").join(id.get());
        if self.live.contains_key(&id) || Self::exists(&id)? { return Err(io::Error::other("Environment already exists")); }
        let fresh = !bundle.try_exists()?;
        ensure_directory(&bundle)?;
        let result = self.create_in_bundle(&id, binding, total, upper_bytes, &bundle, fresh);
        if result.is_err() && fresh { self.remove(&id, true)?; }
        result
    }

    fn create_in_bundle(&mut self, id: &Id, binding: Binding, total: u64, upper_bytes: u64, bundle: &Path, fresh: bool) -> io::Result<Option<Quota>> {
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
        let quota = prepare_quota(bundle, upper_bytes, (binding.workspace.kind != Kind::CloudFolder).then_some(&workspace), fresh)?;
        let fd_path = |file: &File| format!("/proc/{}/fd/{}", std::process::id(), file.as_raw_fd());
        let workspace_mount = bundle.join("workspace-mount");
        let skills_mount = bundle.join("skills-mount");
        let config = oci_config(id, workspace_mount.to_str().unwrap(), skills_mount.to_str().unwrap(), total)?;
        persist(&bundle.join("config.json"), &serde_json::to_vec(&config)?)?;
        let options = format!("lowerdir={},upperdir={}/upper,workdir={}/work", lower.display(), bundle.display(), bundle.display());
        let (host, guest) = UnixStream::pair()?;
        let relay = Arc::new(Relay::new(host)?);
        let mut cmd = runsc();
        cmd.arg("create").arg("--bundle").arg(bundle).arg(id.get())
            .stdin(Stdio::from(OwnedFd::from(guest.try_clone()?))).stdout(Stdio::from(OwnedFd::from(guest))).stderr(Stdio::inherit());
        let created = (|| -> io::Result<()> {
            for (source, dest) in [(&workspace, &workspace_mount), (&skills, &skills_mount)] {
                run(command("/usr/bin/mount").args(["--no-canonicalize", "--bind"]).arg(fd_path(source)).arg(dest))?;
            }
            run(command("/usr/bin/mount").args(["-t","overlay","-o",&options,"overlay"]).arg(&merged))?;
            let root = fs::metadata(&merged)?;
            if root.uid() != 0 || root.gid() != 0 || root.mode() & 0o7777 != 0o755 {
                return Err(io::Error::other("Invalid overlay root ownership or permissions"));
            }
            if !cmd.status()?.success() { return Err(io::Error::other("runsc create failed")); }
            if !restoring { persist(&saved, &serde_json::to_vec(&binding)?)?; }
            Ok(())
        })();
        if let Err(error) = created {
            if !fresh { self.remove(id, false).map_err(|cleanup| io::Error::other(format!("{error}; environment cleanup: {cleanup}")))?; }
            return Err(error);
        }
        self.live.insert(id.clone(), Live { relay });
        Ok(quota)
    }

    fn remove(&mut self, id: &Id, destroy: bool) -> io::Result<()> {
        let bundle = Path::new(DATA).join("envs").join(id.get());
        protected(&bundle)?;
        if Self::exists(id)? { run(runsc().args(["delete", "--force", id.get()]))?; }
        self.live.remove(id);
        for leaf in ["merged", "skills-mount", "workspace-mount"] {
            let path = bundle.join(leaf);
            if path.try_exists()? && mounted(&path)? { run(command("/usr/bin/umount").arg(&path))?; }
        }
        if destroy { fs::remove_dir_all(bundle)?; }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn memory_read_requires_a_live_environment() {
        let request = serde_json::from_str(r#"{"op":"memoryCurrent","envId":"missing"}"#).unwrap();
        assert!(Runtime::default().dispatch(request).is_err());
    }
}
