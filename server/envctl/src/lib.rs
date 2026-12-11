use serde::{Deserialize, Deserializer, Serialize, de::Error};
use std::{ffi::CStr, fs::{self, File, OpenOptions}, io, os::{fd::OwnedFd, unix::fs::{MetadataExt, OpenOptionsExt}}, path::Path};
#[cfg(target_os = "linux")]
use std::os::fd::AsRawFd;

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
pub struct Id(String);
impl Id {
    pub fn get(&self) -> &str { &self.0 }
}
fn valid(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && !value.starts_with('-')
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}
impl<'de> Deserialize<'de> for Id {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let value = String::deserialize(d)?;
        if !valid(&value) { return Err(D::Error::custom("Invalid identifier")); }
        Ok(Self(value))
    }
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Kind { Upload, CloudFolder, Empty }
impl Kind {
    pub fn directory(self) -> &'static str {
        match self { Self::Upload | Self::Empty => "workspaces", Self::CloudFolder => "cloud-folders" }
    }
}
#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Workspace { pub kind: Kind, pub id: Id }

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum Request {
    Create { env_id: Id, workspace: Workspace, image_version: Id, upper_bytes: u64, memory_bytes: u64 },
    Start { env_id: Id }, Exec { env_id: Id }, Pause { env_id: Id }, Resume { env_id: Id },
    Stop { env_id: Id }, Delete { env_id: Id }, MemoryCurrent { env_id: Id },
    /// Disk use of an environment's writable layer (`envId`) or of a task folder (`workspace`).
    Usage { env_id: Option<Id>, workspace: Option<Workspace> },
    /// Gives the abu group what the task account has in an environment's writable layer or a task folder.
    GrantAccess { env_id: Option<Id>, workspace: Option<Workspace> },
}

/// The account tasks run as inside an environment.
pub const TASK_UID: u32 = 1000;

/// A task removed the entry, or replaced it with another type, while a walk read the tree.
/// Opening a link with O_NOFOLLOW fails with ELOOP, and with O_DIRECTORY also with ENOTDIR.
pub fn changed_entry(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ENOTDIR | libc::ELOOP))
}

fn skip_changed<T>(result: rustix::io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if changed_entry(&error.into()) => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// An entry of a tree walk, opened without any effect on it.
pub enum Entry { Directory(OwnedFd), File(OwnedFd) }

/// Opens the directory or regular file `name` in `directory`. On Linux the file is opened with
/// O_PATH, which reads nothing and opens no FIFO or device; the descriptor is then checked with
/// fstat. Links, FIFOs, sockets and devices give `None`, as does an entry that vanished.
fn open_entry(directory: &OwnedFd, name: &CStr) -> io::Result<Option<(Entry, rustix::fs::Stat)>> {
    let Some(fd) = open_without_effect(directory, name)? else { return Ok(None) };
    let stat = rustix::fs::fstat(&fd)?;
    Ok(match stat.st_mode & libc::S_IFMT as rustix::fs::RawMode {
        mode if mode == libc::S_IFDIR as rustix::fs::RawMode => Some((Entry::Directory(readable_directory(fd)?), stat)),
        mode if mode == libc::S_IFREG as rustix::fs::RawMode => Some((Entry::File(fd), stat)),
        _ => None,
    })
}

#[cfg(target_os = "linux")]
fn open_without_effect(directory: &OwnedFd, name: &CStr) -> io::Result<Option<OwnedFd>> {
    use rustix::fs::{Mode, OFlags, openat};
    skip_changed(openat(directory, name, OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC, Mode::empty()))
}

/// The O_PATH descriptor is opened again for reading through its /proc entry, a link the kernel
/// resolves to exactly the directory the descriptor holds.
#[cfg(target_os = "linux")]
fn readable_directory(fd: OwnedFd) -> io::Result<OwnedFd> {
    use rustix::fs::{CWD, Mode, OFlags, openat};
    Ok(openat(CWD, format!("/proc/self/fd/{}", fd.as_raw_fd()), OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC, Mode::empty())?)
}

// macOS has no O_PATH. Development machines only: the type is checked before the entry is opened,
// and a FIFO swapped in meanwhile is opened without blocking and then skipped.
#[cfg(not(target_os = "linux"))]
fn open_without_effect(directory: &OwnedFd, name: &CStr) -> io::Result<Option<OwnedFd>> {
    use rustix::fs::{AtFlags, Mode, OFlags, openat, statat};
    let Some(stat) = skip_changed(statat(directory, name, AtFlags::SYMLINK_NOFOLLOW))? else { return Ok(None) };
    let kind = stat.st_mode & libc::S_IFMT as rustix::fs::RawMode;
    let flags = if kind == libc::S_IFDIR as rustix::fs::RawMode { OFlags::DIRECTORY }
        else if kind == libc::S_IFREG as rustix::fs::RawMode { OFlags::NONBLOCK }
        else { return Ok(None) };
    skip_changed(openat(directory, name, flags | OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC, Mode::empty()))
}

#[cfg(not(target_os = "linux"))]
fn readable_directory(fd: OwnedFd) -> io::Result<OwnedFd> { Ok(fd) }

/// Visits every directory and regular file under `root` through descriptors. Directories are read
/// through the descriptor they were opened with, so a task that swaps one of them for a link never
/// moves the walk outside the tree. Entries that vanish or change type are skipped.
pub fn walk_tree(root: File, mut visit: impl FnMut(&Entry, &rustix::fs::Stat) -> io::Result<()>) -> io::Result<()> {
    use rustix::fs::{Dir, fstat};
    let root = OwnedFd::from(root);
    let stat = fstat(&root)?;
    if stat.st_mode & libc::S_IFMT as rustix::fs::RawMode != libc::S_IFDIR as rustix::fs::RawMode {
        return Err(io::Error::other("Expected a directory"));
    }
    let mut pending = vec![(Entry::Directory(root), stat)];
    while let Some((entry, stat)) = pending.pop() {
        visit(&entry, &stat)?;
        let Entry::Directory(directory) = entry else { continue };
        // A directory a task removed after it was opened holds nothing more.
        let Some(entries) = skip_changed(Dir::read_from(&directory))? else { continue };
        for name in entries {
            let Some(name) = skip_changed(name)? else { break };
            let name = name.file_name();
            if name == c"." || name == c".." { continue; }
            if let Some(child) = open_entry(&directory, name)? { pending.push(child); }
        }
    }
    Ok(())
}

/// Changes a mode through the descriptor of an entry from `walk_tree`.
fn set_mode(entry: &Entry, mode: u32) -> io::Result<()> {
    let mode = rustix::fs::Mode::from_raw_mode(mode as rustix::fs::RawMode);
    match entry {
        Entry::Directory(fd) => rustix::fs::fchmod(fd, mode)?,
        // An O_PATH descriptor takes no fchmod; its /proc entry names exactly the opened file.
        #[cfg(target_os = "linux")]
        Entry::File(fd) => rustix::fs::chmod(format!("/proc/self/fd/{}", fd.as_raw_fd()), mode)?,
        #[cfg(not(target_os = "linux"))]
        Entry::File(fd) => rustix::fs::fchmod(fd, mode)?,
    }
    Ok(())
}

/// `struct fsxattr` of linux/fs.h. The kernel fills it and gets it back with two fields changed.
#[cfg(target_os = "linux")]
#[repr(C)]
#[derive(Clone, Copy)]
#[allow(dead_code)]
struct FsXattr { xflags: u32, extsize: u32, nextents: u32, projid: u32, cowextsize: u32, pad: [u8; 8] }

/// Puts every directory and regular file under `root` in a quota project, and marks directories
/// to pass the project on to what is created in them later.
#[cfg(target_os = "linux")]
pub fn assign_project(root: File, project: u32) -> io::Result<()> {
    use rustix::{fs::{Mode, OFlags, open}, ioctl::{Getter, Setter, ioctl, opcode}};
    const FS_XFLAG_PROJINHERIT: u32 = 0x200;
    walk_tree(root, |entry, _| {
        let reopened;
        let fd = match entry {
            Entry::Directory(fd) => fd,
            // The ioctl takes no O_PATH descriptor; fstat showed a regular file, so this opens that file.
            Entry::File(fd) => {
                reopened = open(format!("/proc/self/fd/{}", fd.as_raw_fd()), OFlags::RDONLY | OFlags::CLOEXEC, Mode::empty())?;
                &reopened
            }
        };
        let mut attributes = unsafe { ioctl(fd, Getter::<{ opcode::read::<FsXattr>(b'X', 31) }, FsXattr>::new())? };
        attributes.projid = project;
        if let Entry::Directory(_) = entry { attributes.xflags |= FS_XFLAG_PROJINHERIT; }
        unsafe { ioctl(fd, Setter::<{ opcode::write::<FsXattr>(b'X', 32) }, FsXattr>::new(attributes))? };
        Ok(())
    })
}

/// Bytes the quota project uses on the filesystem of `device`, including files that were deleted
/// while a task keeps them open.
#[cfg(target_os = "linux")]
pub fn project_space(device: &Path, project: u32) -> io::Result<u64> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    const PRJQUOTA: libc::c_int = 2;
    let device = CString::new(device.as_os_str().as_bytes())?;
    let mut quota: libc::dqblk = unsafe { std::mem::zeroed() };
    let id = libc::c_int::try_from(project).map_err(io::Error::other)?;
    if unsafe { libc::quotactl(libc::QCMD(libc::Q_GETQUOTA, PRJQUOTA), device.as_ptr(), id, (&raw mut quota).cast()) } < 0 {
        return Err(io::Error::last_os_error());
    }
    if quota.dqb_valid & libc::QIF_SPACE == 0 { return Err(io::Error::other("Project quota reported no space usage")); }
    Ok(quota.dqb_curspace)
}

/// Gives the abu group what the task account has: every directory the task account owns gets
/// g+rwx and setgid, every regular file it owns g+rw. Owners stay; links, FIFOs, sockets and
/// devices are neither opened nor changed.
pub fn grant_access(root: File, task_uid: u32) -> io::Result<()> {
    walk_tree(root, |entry, stat| {
        if stat.st_uid != task_uid { return Ok(()); }
        let mode = stat.st_mode as u32 & 0o7777;
        set_mode(entry, mode | match entry { Entry::Directory(_) => 0o2070, Entry::File(_) => 0o060 })
    })
}

/// Allocated bytes (`st_blocks * 512`) of the tree under `root` on its filesystem, counting each
/// inode once. Entries a task removes while the tree is read are skipped; links are not followed.
pub fn allocated_bytes(root: File) -> io::Result<u64> {
    use rustix::fs::{AtFlags, Dir, Mode, OFlags, fstat, openat, statat};
    use std::{collections::HashSet, ffi::CString, os::fd::OwnedFd, rc::Rc};
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let root = OwnedFd::from(root);
    let top = fstat(&root)?;
    if top.st_mode & libc::S_IFMT != libc::S_IFDIR { return Err(io::Error::other("Expected a directory")); }
    let mut seen = HashSet::from([top.st_ino]);
    let mut total = top.st_blocks as u64 * 512;
    // A directory stays open only while names below it wait, so open descriptors follow the depth.
    let mut pending: Vec<(Rc<OwnedFd>, CString)> = Vec::new();
    let mut visit = |directory: Rc<OwnedFd>, pending: &mut Vec<(Rc<OwnedFd>, CString)>| -> io::Result<()> {
        // A directory a task removed after it was opened holds nothing more.
        let Some(entries) = skip_changed(Dir::read_from(&*directory))? else { return Ok(()) };
        for entry in entries {
            let Some(entry) = skip_changed(entry)? else { return Ok(()) };
            let name = entry.file_name();
            if name == c"." || name == c".." { continue; }
            let Some(stat) = skip_changed(statat(&*directory, name, AtFlags::SYMLINK_NOFOLLOW))? else { continue };
            if stat.st_dev != top.st_dev || !seen.insert(stat.st_ino) { continue; }
            total += stat.st_blocks as u64 * 512;
            if stat.st_mode & libc::S_IFMT == libc::S_IFDIR { pending.push((directory.clone(), name.to_owned())); }
        }
        Ok(())
    };
    visit(Rc::new(root), &mut pending)?;
    while let Some((parent, name)) = pending.pop() {
        // The directory may have become a link or another type of entry since it was listed.
        if let Some(child) = skip_changed(openat(&*parent, name.as_c_str(), flags, Mode::empty()))? { visit(Rc::new(child), &mut pending)?; }
    }
    Ok(total)
}

pub fn group_allowed(abu_gid: u32, primary: u32, supplementary: &[u32]) -> bool {
    primary == abu_gid || supplementary.contains(&abu_gid)
}

pub fn read_request(reader: impl io::BufRead) -> io::Result<Request> {
    use io::BufRead;
    let mut bytes = Vec::new();
    reader.take(4097).read_until(b'\n', &mut bytes)?;
    if bytes.pop() != Some(b'\n') || bytes.is_empty() { return Err(io::Error::other("Invalid request line")); }
    Ok(serde_json::from_slice(&bytes)?)
}

pub fn validate_limits(total: u64, memory: u64, upper: u64) -> io::Result<()> {
    if memory != memory_limit(total)? { return Err(io::Error::other("Incorrect memory limit")); }
    if !((64 << 20)..=(20 << 30)).contains(&upper) { return Err(io::Error::other("Invalid upper directory quota")); }
    Ok(())
}

pub fn checked_directory(base: &Path, name: &str) -> io::Result<File> {
    if !valid(name) { return Err(io::Error::other("Invalid directory identifier")); }
    let parent = OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW).open(base)?;
    let expected = base.canonicalize()?.join(name);
    if expected.canonicalize()? != expected { return Err(io::Error::other("Directory path changed")); }
    use rustix::fs::{openat, Mode, OFlags};
    let opened = File::from(openat(&parent, name, OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC, Mode::empty())?);
    let pinned = opened.metadata()?;
    let current = fs::symlink_metadata(expected)?;
    if !current.is_dir() || pinned.dev() != current.dev() || pinned.ino() != current.ino() {
        return Err(io::Error::other("Directory identity changed"));
    }
    Ok(opened)
}

pub fn memory_limit(total: u64) -> io::Result<u64> {
    if total <= 1 << 30 { return Err(io::Error::other("Insufficient host memory")); }
    Ok((total - (1 << 30)).min(4 << 30))
}

pub fn oci_config(env_id: &Id, workspace: &str, skills: &str, total: u64) -> io::Result<serde_json::Value> {
    let mut env = vec!["HOME=/home/abu".to_string(), "USER=abu".into(), "LANG=C.UTF-8".into(),
        "PATH=/home/abu/.local/bin:/opt/venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin".into(),
        "NPM_CONFIG_GLOBALCONFIG=/etc/npmrc".into(), "NODE_USE_ENV_PROXY=1".into(), "PLAYWRIGHT_BROWSERS_PATH=/opt/playwright".into()];
    for (key, value) in [("http_proxy","http://127.0.0.1:3128"),("https_proxy","http://127.0.0.1:3128"),
        ("all_proxy","http://127.0.0.1:3128"),("no_proxy","localhost,127.0.0.1,::1")] {
        env.push(format!("{key}={value}"));
        env.push(format!("{}={value}", key.to_ascii_uppercase()));
    }
    Ok(serde_json::json!({
        "ociVersion":"1.0.2", "root":{"path":"merged","readonly":false},
        "process":{"terminal":false,"user":{"uid":TASK_UID,"gid":1000,"additionalGids":[unsafe { libc::getegid() }]},"args":["/usr/local/bin/envd"],
            "cwd":"/workspace","env":env,"noNewPrivileges":true,
            "capabilities":{"bounding":[],"effective":[],"permitted":[],"inheritable":[],"ambient":[]}},
        "mounts":[
            {"destination":"/proc","type":"proc","source":"proc","options":["nosuid","noexec","nodev"]},
            {"destination":"/dev","type":"tmpfs","source":"tmpfs","options":["nosuid","mode=755","size=65536k"]},
            {"destination":"/dev/shm","type":"tmpfs","source":"shm","options":["nosuid","noexec","nodev","mode=1777","size=65536k"]},
            {"destination":"/dev/pts","type":"devpts","source":"devpts","options":["nosuid","noexec","newinstance","ptmxmode=0666","mode=0620"]},
            {"destination":"/sys","type":"sysfs","source":"sysfs","options":["ro","nosuid","noexec","nodev"]},
            {"destination":"/workspace","type":"bind","source":workspace,"options":["bind","rw","nosuid","nodev"]},
            {"destination":"/opt/abu-skills","type":"bind","source":skills,"options":["bind","ro","nosuid","nodev"]}
        ],
        "linux":{"namespaces":[{"type":"pid"},{"type":"mount"},{"type":"ipc"},{"type":"uts"},{"type":"network"}],
            "cgroupsPath":format!("/system.slice/abu-envctl.service/{}",env_id.get()),
            "resources":{"cpu":{"period":100000,"quota":200000},"memory":{"limit":memory_limit(total)?,"swap":memory_limit(total)?},"pids":{"limit":1024}}}
    }))
}
