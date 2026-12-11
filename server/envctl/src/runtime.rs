use abu_envctl::{Id, Request, Workspace, checked_directory, oci_config};
use crate::relay::Relay;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, fs::{self, File, Permissions}, io, os::{fd::{AsRawFd, OwnedFd}, unix::{fs::{MetadataExt, PermissionsExt}, net::UnixStream}}, path::{Path, PathBuf}, process::{Command, Stdio}, sync::Arc};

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

fn configure_quota(bundle: &Path, upper_bytes: u64) -> io::Result<()> {
    let bytes = run(command("/usr/bin/findmnt").args(["--json", "--output", "TARGET,OPTIONS,FSTYPE", "--target"]).arg(bundle))?;
    let info: FindMount = serde_json::from_slice(&bytes)?;
    let [fs] = info.filesystems.as_slice() else { return Err(io::Error::other("Ambiguous filesystem")); };
    if !fs.options.split(',').any(|option| matches!(option, "prjquota" | "pquota")) { return Ok(()); }
    if !matches!(fs.fstype.as_str(), "ext4" | "xfs") { return Err(io::Error::other("Unsupported project quota filesystem")); }
    let marker = bundle.join("project-id");
    let project: u32 = if marker.try_exists()? {
        serde_json::from_slice(&std::fs::read(&marker)?)?
    } else {
        // Allocate from the service's reserved project range under the lifecycle mutex.
        let counter = Path::new(DATA).join("envs/.next-project");
        let id: u32 = if counter.try_exists()? { serde_json::from_slice(&std::fs::read(&counter)?)? } else { 0x4000_0000 };
        let next = id.checked_add(1).ok_or_else(|| io::Error::other("Project IDs exhausted"))?;
        persist(&counter, &serde_json::to_vec(&next)?)?;
        persist(&marker, &serde_json::to_vec(&id)?)?;
        id
    };
    let id = project.to_string();
    run(command("/usr/sbin/setquota").args(["-P", &id, "0", &upper_bytes.div_ceil(1024).to_string(), "0", "0"]).arg(&fs.target))?;
    for subdir in ["upper", "work"] {
        run(command("/usr/bin/chattr").args(["-p", &id, "+P"]).arg(bundle.join(subdir)))?;
    }
    Ok(())
}

fn persist(path: &Path, bytes: &[u8]) -> io::Result<()> {
    use std::io::Write;
    let staging = path.with_extension("pending");
    let mut file = File::create(&staging)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    fs::rename(staging, path)?;
    File::open(path.parent().unwrap())?.sync_all()
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
struct Binding { workspace: Workspace, image: Id }
struct Live { relay: Arc<Relay> }
#[derive(Default)]
pub struct Runtime { live: HashMap<Id, Live> }
pub enum Reply { Done, Attach(Arc<Relay>), Bytes(u64) }

/// Measures disk use as root, so folders a task made private to its own account are included.
/// It runs outside the lifecycle mutex: reading a large tree must not hold up other environments.
pub fn usage(env_id: Option<Id>, workspace: Option<Workspace>) -> io::Result<Reply> {
    let data = Path::new(DATA);
    let bytes = match (env_id, workspace) {
        (Some(id), None) => {
            let bundle = checked_directory(&data.join("envs"), id.get())?;
            let project = bundle_path(&id).join("project-id");
            if project.try_exists()? {
                // The project quota also charges files that were deleted while a task keeps them open.
                project_usage(&bundle_path(&id), serde_json::from_slice(&fs::read(project)?)?)?
            } else {
                abu_envctl::allocated_bytes(File::from(rustix::fs::openat(&bundle, "upper",
                    rustix::fs::OFlags::RDONLY | rustix::fs::OFlags::DIRECTORY | rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::CLOEXEC,
                    rustix::fs::Mode::empty())?))?
            }
        }
        (None, Some(workspace)) => {
            let base = data.join(workspace.kind.directory());
            if base.canonicalize()? != base { return Err(io::Error::other("Invalid workspace base")); }
            abu_envctl::allocated_bytes(checked_directory(&base, workspace.id.get())?)?
        }
        _ => return Err(io::Error::other("Usage needs either an environment or a workspace")),
    };
    Ok(Reply::Bytes(bytes))
}

fn bundle_path(id: &Id) -> PathBuf { Path::new(DATA).join("envs").join(id.get()) }

#[cfg(target_os = "linux")]
fn project_usage(bundle: &Path, project: u32) -> io::Result<u64> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    const PRJQUOTA: libc::c_int = 2;
    #[derive(Deserialize)]
    struct Sources { filesystems: Vec<Source> }
    #[derive(Deserialize)]
    struct Source { source: PathBuf }
    let bytes = run(command("/usr/bin/findmnt").args(["--json", "--output", "SOURCE", "--target"]).arg(bundle))?;
    let info: Sources = serde_json::from_slice(&bytes)?;
    let [fs] = info.filesystems.as_slice() else { return Err(io::Error::other("Ambiguous filesystem")); };
    let device = CString::new(fs.source.as_os_str().as_bytes())?;
    let mut quota: libc::dqblk = unsafe { std::mem::zeroed() };
    let id = libc::c_int::try_from(project).map_err(io::Error::other)?;
    if unsafe { libc::quotactl(libc::QCMD(libc::Q_GETQUOTA, PRJQUOTA), device.as_ptr(), id, (&raw mut quota).cast()) } < 0 {
        return Err(io::Error::last_os_error());
    }
    if quota.dqb_valid & libc::QIF_SPACE == 0 { return Err(io::Error::other("Project quota reported no space usage")); }
    Ok(quota.dqb_curspace)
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
    pub fn dispatch(&mut self, request: Request) -> io::Result<Reply> {
        match request {
            Request::Create { env_id, workspace, image_version, memory_bytes, upper_bytes } => {
                let pages = unsafe { libc::sysconf(libc::_SC_PHYS_PAGES) };
                let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
                if pages <= 0 || page_size <= 0 { return Err(io::Error::other("Cannot determine host memory")); }
                let total = pages as u64 * page_size as u64;
                abu_envctl::validate_limits(total, memory_bytes, upper_bytes)?;
                self.create(env_id, Binding { workspace, image: image_version }, total, upper_bytes)?;
            }
            Request::Exec { env_id } => return Ok(Reply::Attach(self.live.get(&env_id).ok_or_else(|| io::Error::other("Environment has no live streams"))?.relay.clone())),
            Request::MemoryCurrent { env_id } => {
                if !self.live.contains_key(&env_id) { return Err(io::Error::other("Unknown live environment")); }
                let value = fs::read_to_string(Path::new(CGROUP).join(env_id.get()).join("memory.current"))?;
                return Ok(Reply::Bytes(value.trim().parse().map_err(io::Error::other)?));
            }
            Request::Usage { env_id, workspace } => return usage(env_id, workspace),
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

    fn create(&mut self, id: Id, binding: Binding, total: u64, upper_bytes: u64) -> io::Result<()> {
        let data = Path::new(DATA);
        let bundle = data.join("envs").join(id.get());
        if self.live.contains_key(&id) || Self::exists(&id)? { return Err(io::Error::other("Environment already exists")); }
        let fresh = !bundle.try_exists()?;
        ensure_directory(&bundle)?;
        let result = self.create_in_bundle(&id, binding, total, upper_bytes, &bundle, fresh);
        if result.is_err() && fresh { self.remove(&id, true)?; }
        result
    }

    fn create_in_bundle(&mut self, id: &Id, binding: Binding, total: u64, upper_bytes: u64, bundle: &Path, fresh: bool) -> io::Result<()> {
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
        configure_quota(bundle, upper_bytes)?;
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
        Ok(())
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
