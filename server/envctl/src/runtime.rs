use abu_envctl::{CgroupState, Id, ImageKind, Request, TASK_GID, TASK_UID, Workspace, cgroup_state, checked_directory, delete_tree, oci_config, set_aside};
use crate::relay::Relay;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, fs::{self, File, Permissions}, io, os::{fd::{AsRawFd, OwnedFd}, unix::{fs::{MetadataExt, PermissionsExt}, net::UnixStream}}, path::{Path, PathBuf}, process::{Command, Stdio}, sync::Arc, thread};

const DATA: &str = "/var/lib/abu";
// Only the root installer can replace the executable used by this service.
const RUNSC: &str = "/opt/abu/bin/runsc";
const STATE: &str = "/run/abu-envctl/runsc";
// Bundles of deleted environments wait here, on the file system of the bundles, for their deletion.
// An environment identifier holds no dot, so no bundle takes this name.
const REMOVED: &str = "/var/lib/abu/envs/.removed";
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
fn ensure_task_root(path: &Path, uid: u32, gid: u32) -> io::Result<()> {
    if !path.try_exists()? { fs::create_dir(path)?; }
    if path.canonicalize()? != path || !fs::symlink_metadata(path)?.is_dir() {
        return Err(io::Error::other(format!("Expected a directory: {}", path.display())));
    }
    std::os::unix::fs::lchown(path, Some(uid), Some(gid))?;
    fs::set_permissions(path, Permissions::from_mode(0o755))
}

// The places the runtime mounts on, relative to the environment's root directory, and whether each is a file.
const MOUNT_POINTS: [(&str, bool); 3] = [("workspace", false), ("opt/abu-skills", false), ("usr/local/bin/envd", true)];
const REPLACED_PREFIX: &str = ".abu-replaced-";

// The task owns its root file system and can leave a link or another kind of entry where a mount
// belongs. Each step of the path becomes a real directory of that file system again, and the last
// one the directory or file the mount covers. An entry of another kind moves to a spare name beside
// it and stays the task's, so the cost is the same whatever the task put below it. No process of
// the environment runs during creation, and no step follows a link, so every change stays inside
// the mounted root.
fn restore_mount_point(root: &Path, relative: &str, file: bool, uid: u32, gid: u32) -> io::Result<()> {
    let mut path = root.to_owned();
    let mut parts = relative.split('/').peekable();
    while let Some(part) = parts.next() {
        path.push(part);
        let directory = parts.peek().is_some() || !file;
        match fs::symlink_metadata(&path) {
            Ok(found) if found.is_dir() == directory && (directory || found.is_file()) => continue,
            Ok(_) => { set_aside(&path, path.parent().unwrap(), REPLACED_PREFIX)?; }
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
        }
        if directory { fs::create_dir(&path)?; } else { File::create_new(&path)?; }
        std::os::unix::fs::lchown(&path, Some(uid), Some(gid))?;
        fs::set_permissions(&path, Permissions::from_mode(0o755))?;
    }
    Ok(())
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
struct Binding { workspace: Workspace, image: Id, image_kind: ImageKind }
struct Live { relay: Arc<Relay> }
#[derive(Default)]
pub struct Runtime { live: HashMap<Id, Live> }
pub enum Reply { Done, Attach(Arc<Relay>), Memory(CgroupState) }

// Deleting a bundle takes as long as the task's files are many, so it runs on its own thread,
// apart from the requests of other environments. What a stopped service leaves is deleted at its next start.
fn discard(removed: PathBuf) {
    thread::spawn(move || delete_tree(&removed).expect("Deleting a removed environment directory"));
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
    for entry in fs::read_dir(REMOVED)? { discard(entry?.path()); }
    let cgroup = Path::new(CGROUP);
    let manager = cgroup.join(".manager");
    if !manager.try_exists()? { fs::create_dir(&manager)?; }
    fs::write(manager.join("cgroup.procs"), std::process::id().to_string())?;
    fs::write(cgroup.join("cgroup.subtree_control"), "+cpu +memory +pids")
}

impl Runtime {
    pub fn dispatch(&mut self, request: Request) -> io::Result<Reply> {
        match request {
            Request::Create { env_id, workspace, image_version, image_kind, memory_bytes, upper_bytes } => {
                let pages = unsafe { libc::sysconf(libc::_SC_PHYS_PAGES) };
                let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
                if pages <= 0 || page_size <= 0 { return Err(io::Error::other("Cannot determine host memory")); }
                let total = pages as u64 * page_size as u64;
                abu_envctl::validate_limits(image_kind, total, memory_bytes, upper_bytes)?;
                self.create(env_id, Binding { workspace, image: image_version, image_kind }, total, upper_bytes)?;
            }
            Request::Exec { env_id } => return Ok(Reply::Attach(self.live.get(&env_id).ok_or_else(|| io::Error::other("Environment has no live streams"))?.relay.clone())),
            Request::MemoryCurrent { env_id } => {
                if !self.live.contains_key(&env_id) { return Err(io::Error::other("Unknown live environment")); }
                return Ok(Reply::Memory(cgroup_state(&Path::new(CGROUP).join(env_id.get()))?));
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
            if subdir == "upper" { ensure_task_root(&path, TASK_UID, TASK_GID)?; } else { ensure_directory(&path)?; }
        }
        let merged = bundle.join("merged");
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
        let lower = image.join(binding.image_kind.rootfs());
        protected(&lower)?;
        let envd = image.join("envd");
        installed_program(&envd, 0)?;
        configure_quota(bundle, upper_bytes)?;
        let fd_path = |file: &File| format!("/proc/{}/fd/{}", std::process::id(), file.as_raw_fd());
        let workspace_mount = bundle.join("workspace-mount");
        let skills_mount = bundle.join("skills-mount");
        let config = oci_config(id, workspace_mount.to_str().unwrap(), skills_mount.to_str().unwrap(), envd.to_str().unwrap(), binding.image_kind, total)?;
        persist(&bundle.join("config.json"), &serde_json::to_vec(&config)?)?;
        let options = overlay_options(&lower, bundle);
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
            if !is_task_root(&fs::metadata(&merged)?, TASK_UID, TASK_GID) {
                return Err(io::Error::other("Invalid overlay root ownership or permissions"));
            }
            for (relative, file) in MOUNT_POINTS { restore_mount_point(&merged, relative, file, TASK_UID, TASK_GID)?; }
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
        if destroy { discard(set_aside(&bundle, Path::new(REMOVED), &format!("{}.", id.get()))?); }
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
            ensure_task_root(&upper, uid, gid).unwrap();
            let root = fs::metadata(&upper).unwrap();
            assert!(is_task_root(&root, uid, gid));
            assert!(!is_task_root(&root, uid + 1, gid) && !is_task_root(&root, uid, gid + 1));
            fs::set_permissions(&upper, Permissions::from_mode(mode)).unwrap();
            assert!(!is_task_root(&fs::metadata(&upper).unwrap(), uid, gid));
        }
        assert!(protected(&upper).is_err());
        let link = fixture.path().join("link");
        std::os::unix::fs::symlink(&upper, &link).unwrap();
        assert!(ensure_task_root(&link, uid, gid).is_err());
        let file = fixture.path().join("file");
        fs::write(&file, b"").unwrap();
        assert!(ensure_task_root(&file, uid, gid).is_err());
    }
}
