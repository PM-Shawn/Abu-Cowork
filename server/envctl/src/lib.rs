use rustix::fs::{FileType, Mode, OFlags, RawMode, Stat, fstat, openat};
use serde::{Deserialize, Deserializer, Serialize, de::Error};
use std::{
    collections::HashSet, ffi::{CStr, CString}, fmt, fs::{self, File, OpenOptions}, io,
    os::{fd::{AsFd, BorrowedFd, OwnedFd}, unix::fs::{MetadataExt, OpenOptionsExt}}, path::{Path, PathBuf}, sync::{Condvar, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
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

/// The root file system an environment starts from: `images/<version>/<kind>-rootfs`.
/// Tasks run in the task image, connector probes in the connector image of the same version.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ImageKind { Task, Connector }
impl ImageKind {
    pub fn rootfs(self) -> &'static str {
        match self { Self::Task => "task-rootfs", Self::Connector => "connector-rootfs" }
    }
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExpectedEnvironment {
    pub workspace: Workspace, pub image_version: Id, pub image_kind: ImageKind,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnvironmentLimits {
    pub cpus: u32, pub pids: u32, pub memory_bytes: u64, pub upper_bytes: u64,
}

#[derive(Debug)]
pub struct IsolatedAccounts;

impl<'de> Deserialize<'de> for IsolatedAccounts {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        if bool::deserialize(deserializer)? { Ok(Self) }
        else { Err(D::Error::custom("Isolated task and browser accounts are required")) }
    }
}

/// A request of the daemon. `server/envctl/protocol.json` numbers the requests and replies: a
/// change the daemon relies on raises it, and a release that needs a higher number than the
/// installed abu-envctl's is installed only by the install command. Protocol 3 requires status and
/// recreation over the original layer, and `isolatedAccounts` on exec.
#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum Request {
    Create { env_id: Id, workspace: Workspace, image_version: Id, image_kind: ImageKind, upper_bytes: u64, memory_bytes: u64 },
    Recreate { env_id: Id, expected: ExpectedEnvironment, limits: EnvironmentLimits },
    Status { env_id: Id, expected: ExpectedEnvironment },
    Start { env_id: Id }, Exec { env_id: Id, isolated_accounts: IsolatedAccounts }, Pause { env_id: Id }, Resume { env_id: Id },
    Stop { env_id: Id }, Delete { env_id: Id, expected: Option<ExpectedEnvironment> }, MemoryCurrent { env_id: Id },
    /// Disk use of an environment's writable layer (`envId`) or of a task folder (`workspace`).
    Usage { env_id: Option<Id>, workspace: Option<Workspace> },
    /// Gives the abu group what the task account has in an environment's writable layer or a task folder.
    GrantAccess { env_id: Option<Id>, workspace: Option<Workspace> },
    /// Hands what a restore wrote in a task or cloud folder from the daemon's account to the task account.
    AdoptRestored { workspace: Workspace },
    /// The daemon put `bytes` of the user's files in the task folder of an environment with a
    /// project quota; the project's limit grows by as much.
    AddWorkspaceBytes { env_id: Id, bytes: u64 },
}

impl Request {
    /// The environment the request changes or reads, whose lock it holds.
    pub fn env_id(&self) -> Option<&Id> {
        match self {
            Self::Create { env_id, .. } | Self::Start { env_id } | Self::Exec { env_id, .. } | Self::Pause { env_id }
            | Self::Resume { env_id } | Self::Stop { env_id } | Self::Delete { env_id, .. } | Self::MemoryCurrent { env_id }
            | Self::Status { env_id, .. } | Self::Recreate { env_id, .. } | Self::AddWorkspaceBytes { env_id, .. } => Some(env_id),
            Self::Usage { env_id, .. } | Self::GrantAccess { env_id, .. } => env_id.as_ref(),
            Self::AdoptRestored { .. } => None,
        }
    }
}

/// One lock per environment: a long request for one environment holds up no other.
#[derive(Default)]
pub struct EnvLocks { held: Mutex<HashSet<Id>>, released: Condvar }

pub struct EnvGuard<'a> { locks: &'a EnvLocks, id: Id }

impl EnvLocks {
    pub fn lock(&self, id: &Id) -> EnvGuard<'_> {
        let mut held = self.held.lock().unwrap();
        while held.contains(id) { held = self.released.wait(held).unwrap(); }
        held.insert(id.clone());
        EnvGuard { locks: self, id: id.clone() }
    }
}

impl Drop for EnvGuard<'_> {
    fn drop(&mut self) {
        self.locks.held.lock().unwrap().remove(&self.id);
        self.locks.released.notify_all();
    }
}

/// A task removed the entry, or replaced it with another type, while a walk read the tree.
/// Opening a link with O_NOFOLLOW fails with ELOOP, and with O_DIRECTORY also with ENOTDIR.
pub fn changed_entry(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ENOTDIR | libc::ELOOP))
}

/// A transient failure of a tree walk or cleanup of a verified, reclaimed environment.
#[derive(Debug)]
struct Retryable(io::Error);

impl fmt::Display for Retryable {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result { self.0.fmt(formatter) }
}

impl std::error::Error for Retryable {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> { Some(&self.0) }
}

pub fn retryable_error(error: io::Error) -> io::Error {
    io::Error::new(error.kind(), Retryable(error))
}

pub fn retryable(error: &io::Error) -> bool {
    error.get_ref().is_some_and(|inner| inner.is::<Retryable>())
}

fn skip_changed<T>(result: rustix::io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if changed_entry(&error.into()) => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn same_entry(a: &Stat, b: &Stat) -> bool { a.st_dev == b.st_dev && a.st_ino == b.st_ino }

fn is_directory(stat: &Stat) -> bool { matches!(FileType::from_raw_mode(stat.st_mode), FileType::Directory) }

/// An entry of a tree walk. Directories and regular files come with a descriptor opened without
/// any effect on them; links, FIFOs, sockets and devices come with none.
pub enum Entry<'a> { Directory(BorrowedFd<'a>), File(BorrowedFd<'a>), Other }

enum Opened { Directory(OwnedFd), File(OwnedFd), Other }

/// Opens the entry `name` of `directory`. On Linux it is opened with O_PATH, which reads nothing
/// and opens no FIFO or device, and checked with fstat; a directory is then opened for reading.
/// An entry that vanished gives `None`.
#[cfg(target_os = "linux")]
fn open_entry(directory: BorrowedFd<'_>, name: &CStr) -> io::Result<Option<(Opened, Stat)>> {
    let Some(fd) = skip_changed(openat(directory, name, OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC, Mode::empty()))? else { return Ok(None) };
    let stat = fstat(&fd)?;
    Ok(Some((match FileType::from_raw_mode(stat.st_mode) {
        FileType::Directory => Opened::Directory(readable_directory(&fd)?),
        FileType::RegularFile => Opened::File(fd),
        _ => Opened::Other,
    }, stat)))
}

/// The O_PATH descriptor is opened again for reading through its /proc entry, a link the kernel
/// resolves to exactly the directory the descriptor holds.
#[cfg(target_os = "linux")]
fn readable_directory(fd: &OwnedFd) -> io::Result<OwnedFd> {
    use rustix::fs::CWD;
    Ok(openat(CWD, format!("/proc/self/fd/{}", fd.as_raw_fd()), OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC, Mode::empty())?)
}

// macOS has no O_PATH. Development machines only: the type is checked before the entry is opened,
// and a FIFO swapped in meanwhile is opened without blocking and then skipped.
#[cfg(not(target_os = "linux"))]
fn open_entry(directory: BorrowedFd<'_>, name: &CStr) -> io::Result<Option<(Opened, Stat)>> {
    use rustix::fs::{AtFlags, statat};
    let Some(seen) = skip_changed(statat(directory, name, AtFlags::SYMLINK_NOFOLLOW))? else { return Ok(None) };
    let flags = match FileType::from_raw_mode(seen.st_mode) {
        FileType::Directory => OFlags::DIRECTORY,
        FileType::RegularFile => OFlags::NONBLOCK,
        _ => return Ok(Some((Opened::Other, seen))),
    };
    let Some(fd) = skip_changed(openat(directory, name, flags | OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC, Mode::empty()))? else { return Ok(None) };
    // APFS fails fstat with ENOENT once the directory is removed.
    let Some(stat) = skip_changed(fstat(&fd))? else { return Ok(None) };
    Ok(match FileType::from_raw_mode(stat.st_mode) {
        FileType::Directory => Some((Opened::Directory(fd), stat)),
        FileType::RegularFile => Some((Opened::File(fd), stat)),
        _ => None,
    })
}

/// The names in a directory; `None` for a directory a task removed after it was opened.
fn read_names(directory: BorrowedFd<'_>) -> io::Result<Option<Vec<CString>>> {
    let Some(entries) = skip_changed(rustix::fs::Dir::read_from(directory))? else { return Ok(None) };
    let mut names = Vec::new();
    for entry in entries {
        let Some(entry) = skip_changed(entry)? else { break };
        let name = entry.file_name();
        if name != c"." && name != c".." { names.push(name.to_owned()); }
    }
    Ok(Some(names))
}

/// A directory the walk is in: its name in the directory above, what fstat showed when it was
/// opened, and the names it held then that are still to be visited.
struct Level { name: CString, stat: Stat, names: Vec<CString>, next: usize }

const DIRECTORY_ONLY: OFlags = OFlags::RDONLY.union(OFlags::DIRECTORY).union(OFlags::NOFOLLOW).union(OFlags::CLOEXEC);

/// Opens the directory of the deepest level again after the walk finished the level below it
/// (`child`): through "..", or, when a task moved a directory meanwhile, down from the root along
/// the names of the levels, each checked against what fstat showed before. The levels that cannot
/// be reached again that way are dropped with the names they still held.
fn reopen(root: &OwnedFd, child: OwnedFd, levels: &mut Vec<Level>) -> io::Result<Option<OwnedFd>> {
    // A directory that was removed meanwhile matches nothing: APFS fails fstat with ENOENT then.
    let matches = |fd: &OwnedFd, expected: &Stat| -> io::Result<bool> {
        Ok(skip_changed(fstat(fd))?.is_some_and(|stat| same_entry(&stat, expected)))
    };
    if let Some(parent) = skip_changed(openat(&child, c"..", DIRECTORY_ONLY, Mode::empty()))?
        && matches(&parent, &levels.last().unwrap().stat)? { return Ok(Some(parent)); }
    drop(child);
    let mut current: Option<OwnedFd> = None;
    for depth in 1..levels.len() {
        let above = current.as_ref().unwrap_or(root);
        match skip_changed(openat(above, levels[depth].name.as_c_str(), DIRECTORY_ONLY, Mode::empty()))? {
            Some(fd) if matches(&fd, &levels[depth].stat)? => current = Some(fd),
            _ => {
                levels.truncate(depth);
                return Ok(current);
            }
        }
    }
    Ok(current)
}

/// Visits every entry under `root` on the root's filesystem through descriptors, depth first, with
/// a fixed number of descriptors open whatever the width and depth of the tree. Each directory's
/// names are read when it is entered; a directory is entered through the descriptor of the one
/// above it and left through "..", so a task that swaps a directory for a link never moves the walk
/// outside the tree.
///
/// Entries a task writes, removes or replaces while the tree is walked are visited as the walk finds
/// them: one that vanished or changed type before it was opened, or a directory removed before its
/// names were read, is passed over. A task that moves away a directory the walk is below can leave
/// it unable to return there, and the names that level still held unvisited. The tree is then walked
/// again at once, `start` giving each walk its state, three walks in all; after that the error is
/// `retryable`. A task that moves a directory not yet visited to where the walk has been can still
/// make one walk miss it.
pub fn walk_tree<S>(root: File, mut start: impl FnMut() -> S, mut visit: impl FnMut(&mut S, &Entry, &Stat) -> io::Result<()>) -> io::Result<S> {
    const WALKS: usize = 3;
    let root = OwnedFd::from(root);
    let top = fstat(&root)?;
    if !is_directory(&top) { return Err(io::Error::other("Expected a directory")); }
    for walks in 1.. {
        let mut state = start();
        let walked = walk(&root, top, &mut |entry, stat| visit(&mut state, entry, stat));
        let changed = match walked {
            Ok(true) => return Ok(state),
            Ok(false) => io::Error::other("A task moved away a directory the walk could not return to"),
            Err(error) if changed_entry(&error) => error,
            Err(error) => return Err(error),
        };
        if walks == WALKS { return Err(retryable_error(changed)); }
    }
    unreachable!()
}

/// Walks the tree once; `Ok(false)` when it could not return to a directory (see `walk_tree`).
fn walk(root: &OwnedFd, top: Stat, visit: &mut impl FnMut(&Entry, &Stat) -> io::Result<()>) -> io::Result<bool> {
    visit(&Entry::Directory(root.as_fd()), &top)?;
    let Some(names) = read_names(root.as_fd())? else { return Ok(true) };
    let mut levels = vec![Level { name: CString::default(), stat: top, names, next: 0 }];
    let mut whole = true;
    // The directory of the deepest level; `None` while that is the root.
    let mut current: Option<OwnedFd> = None;
    while let Some(level) = levels.last_mut() {
        if level.next == level.names.len() {
            levels.pop();
            current = match (levels.len(), current.take()) {
                (0 | 1, _) | (_, None) => None,
                (depth, Some(child)) => {
                    let parent = reopen(root, child, &mut levels)?;
                    whole &= levels.len() == depth;
                    parent
                }
            };
            continue;
        }
        let name = std::mem::take(&mut level.names[level.next]);
        level.next += 1;
        let directory = current.as_ref().unwrap_or(root).as_fd();
        let Some((opened, stat)) = open_entry(directory, &name)? else { continue };
        if stat.st_dev != top.st_dev { continue; }
        match opened {
            Opened::Other => visit(&Entry::Other, &stat)?,
            Opened::File(fd) => visit(&Entry::File(fd.as_fd()), &stat)?,
            Opened::Directory(fd) => {
                visit(&Entry::Directory(fd.as_fd()), &stat)?;
                let Some(names) = read_names(fd.as_fd())? else { continue };
                levels.push(Level { name, stat, names, next: 0 });
                current = Some(fd);
            }
        }
    }
    Ok(whole)
}

/// The ID of the mount a directory is on (Linux 5.8 and later), which tells a bind mount from the
/// directory it sits in.
#[cfg(target_os = "linux")]
fn mount_id(directory: BorrowedFd<'_>) -> io::Result<Option<u64>> {
    use rustix::fs::{AtFlags, StatxFlags, statx};
    let found = statx(directory, c"", AtFlags::EMPTY_PATH, StatxFlags::MNT_ID)?;
    if found.stx_mask & StatxFlags::MNT_ID.bits() == 0 { return Err(io::Error::other("The kernel reports no mount ID")); }
    Ok(Some(found.stx_mnt_id))
}

// macOS has no bind mounts; another filesystem has another device number.
#[cfg(not(target_os = "linux"))]
fn mount_id(_: BorrowedFd<'_>) -> io::Result<Option<u64>> { Ok(None) }

/// Removes the directory at `path` with everything under it, as `walk_tree` reads a tree: a level
/// at a time on the heap, with a fixed number of descriptors open whatever the depth and width of
/// the tree, through `*at` calls that never follow a link. A link is removed as itself. A directory
/// a task moved meanwhile is an error, since the environment's processes have ended before its
/// tree goes. So is a mount inside the tree, which is never entered: one of another filesystem has
/// another device number, and a bind mount from the same filesystem another mount ID.
pub fn remove_tree(path: &Path) -> io::Result<()> {
    use rustix::fs::{AtFlags, statat, unlinkat};
    let parent = File::open(path.parent().ok_or_else(|| io::Error::other("Expected a directory below another"))?)?;
    let top_name = CString::new(path.file_name().ok_or_else(|| io::Error::other("Expected a named directory"))?.as_encoded_bytes())?;
    let root = openat(&parent, &top_name, DIRECTORY_ONLY, Mode::empty())?;
    let top = fstat(&root)?;
    let top_mount = mount_id(root.as_fd())?;
    let names = read_names(root.as_fd())?.ok_or_else(|| io::Error::other("Directory vanished before its removal"))?;
    let mut levels = vec![Level { name: CString::default(), stat: top, names, next: 0 }];
    // The directory of the deepest level; `None` while that is the root.
    let mut current: Option<OwnedFd> = None;
    while let Some(level) = levels.last_mut() {
        if level.next == level.names.len() {
            let removed = levels.pop().unwrap();
            let Some(child) = current.take() else { break };
            let depth = levels.len();
            if depth > 1 {
                current = reopen(&root, child, &mut levels)?;
                if levels.len() != depth { return Err(io::Error::other("A directory moved while its tree was removed")); }
            }
            unlinkat(current.as_ref().unwrap_or(&root), &removed.name, AtFlags::REMOVEDIR)?;
            continue;
        }
        let name = std::mem::take(&mut level.names[level.next]);
        level.next += 1;
        let directory = current.as_ref().unwrap_or(&root);
        let Some(stat) = skip_changed(statat(directory, &name, AtFlags::SYMLINK_NOFOLLOW))? else { continue };
        if !is_directory(&stat) {
            skip_changed(unlinkat(directory, &name, AtFlags::empty()))?;
            continue;
        }
        if stat.st_dev != top.st_dev { return Err(io::Error::other("A filesystem is mounted inside the tree")); }
        let opened = openat(directory, &name, DIRECTORY_ONLY, Mode::empty())?;
        let stat = fstat(&opened)?;
        if stat.st_dev != top.st_dev || mount_id(opened.as_fd())? != top_mount {
            return Err(io::Error::other("A filesystem is mounted inside the tree"));
        }
        let names = read_names(opened.as_fd())?.ok_or_else(|| io::Error::other("Directory vanished before its removal"))?;
        levels.push(Level { name, stat, names, next: 0 });
        current = Some(opened);
    }
    drop(root);
    Ok(unlinkat(&parent, &top_name, AtFlags::REMOVEDIR)?)
}

/// Gives an entry from `walk_tree`, as `stat` shows it, the owner (when given), the group and then
/// the mode through its descriptor. A change of owner or group can clear setuid and setgid bits,
/// which the mode puts back as given. An entry that has them already is left untouched, so its
/// change time stays and nothing watching it sees a change.
fn change(entry: &Entry, stat: &Stat, owner: Option<u32>, group: u32, mode: RawMode) -> io::Result<()> {
    use rustix::fs::{Gid, Uid, fchmod, fchown};
    let owned = owner.is_none_or(|uid| stat.st_uid == uid) && stat.st_gid == group;
    if owned && stat.st_mode & 0o7777 == mode { return Ok(()); }
    let (owner, group, mode) = (owner.map(Uid::from_raw), Some(Gid::from_raw(group)), Mode::from_raw_mode(mode));
    match entry {
        Entry::Directory(fd) => {
            if !owned { fchown(fd, owner, group)?; }
            fchmod(fd, mode)?;
        }
        // An O_PATH descriptor takes neither fchown nor fchmod. AT_EMPTY_PATH and its /proc entry
        // name exactly the opened file.
        #[cfg(target_os = "linux")]
        Entry::File(fd) => {
            if !owned { rustix::fs::chownat(fd, c"", owner, group, rustix::fs::AtFlags::EMPTY_PATH)?; }
            rustix::fs::chmod(format!("/proc/self/fd/{}", fd.as_raw_fd()), mode)?;
        }
        #[cfg(not(target_os = "linux"))]
        Entry::File(fd) => {
            if !owned { fchown(fd, owner, group)?; }
            fchmod(fd, mode)?;
        }
        Entry::Other => return Err(io::Error::other("Expected a directory or a regular file")),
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
    use rustix::{fs::open, ioctl::{Getter, Setter, ioctl, opcode}};
    const FS_XFLAG_PROJINHERIT: u32 = 0x200;
    walk_tree(root, || (), |_, entry, _| {
        let reopened;
        let fd = match entry {
            Entry::Directory(fd) => *fd,
            // The ioctl takes no O_PATH descriptor; fstat showed a regular file, so this opens that file.
            Entry::File(fd) => {
                reopened = open(format!("/proc/self/fd/{}", fd.as_raw_fd()), OFlags::RDONLY | OFlags::CLOEXEC, Mode::empty())?;
                reopened.as_fd()
            }
            Entry::Other => return Ok(()),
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

/// Gives the abu group what the task account has: every directory the task account owns gets the
/// abu group, g+rwx and setgid, every regular file it owns the abu group and g+rw. A task may have
/// given its entries its own group, or moved them in from a folder with another group. Owners
/// stay; setuid and setgid bits of files are dropped; links, FIFOs, sockets and devices are
/// neither opened nor changed.
pub fn grant_access(root: File, task_uid: u32, abu_gid: u32) -> io::Result<()> {
    walk_tree(root, || (), |_, entry, stat| {
        if stat.st_uid != task_uid { return Ok(()); }
        match entry {
            Entry::Directory(_) => change(entry, stat, None, abu_gid, (stat.st_mode & 0o1777) | 0o2070),
            Entry::File(_) => change(entry, stat, None, abu_gid, (stat.st_mode & 0o777) | 0o060),
            Entry::Other => Ok(()),
        }
    })
}

/// A restore writes task and cloud folders as the daemon's account; this hands every directory and
/// regular file that account owns to the task account and the abu group, modes as they are, so
/// tasks may change modes and times of what they get back.
pub fn adopt_restored(root: File, server_uid: u32, task_uid: u32, abu_gid: u32) -> io::Result<()> {
    walk_tree(root, || (), |_, entry, stat| {
        if stat.st_uid != server_uid || matches!(entry, Entry::Other) { return Ok(()); }
        change(entry, stat, Some(task_uid), abu_gid, stat.st_mode & 0o7777)
    })
}

/// The hard limit of an environment's project quota in KiB: its writable layer, plus what its task
/// folder held when the environment was created, which the project also charges.
pub fn project_limit_kib(upper_bytes: u64, initial_workspace_bytes: u64) -> u64 {
    upper_bytes.saturating_add(initial_workspace_bytes).div_ceil(1024)
}

/// Replaces the file at `path` with `bytes`; a reader finds the old contents or the new ones.
pub fn persist(path: &Path, bytes: &[u8]) -> io::Result<()> {
    use std::io::Write;
    let staging = path.with_extension("pending");
    let mut file = File::create(&staging)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    fs::rename(staging, path)?;
    File::open(path.parent().unwrap())?.sync_all()
}

fn read_marker<T: serde::de::DeserializeOwned>(path: &Path) -> io::Result<T> {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}

/// Records an environment's project quota in its bundle: the room of its writable layer
/// (`upper-bytes`), what its task folder held when it was first created (`workspace-bytes`, which
/// `measure` gives once, so an environment created again after a restart keeps it), and the
/// project itself (`project-id`) last, so a usage request that finds the project finds the rest.
/// Returns the task folder bytes the limit adds to the writable layer's room.
pub fn record_project(bundle: &Path, project: u32, upper_bytes: u64, measure: impl FnOnce() -> io::Result<u64>) -> io::Result<u64> {
    persist(&bundle.join("upper-bytes"), &serde_json::to_vec(&upper_bytes)?)?;
    let marker = bundle.join("workspace-bytes");
    let initial = if marker.try_exists()? {
        read_marker(&marker)?
    } else {
        let bytes = measure()?;
        persist(&marker, &serde_json::to_vec(&bytes)?)?;
        bytes
    };
    let id = bundle.join("project-id");
    if !id.try_exists()? { persist(&id, &serde_json::to_vec(&project)?)?; }
    Ok(initial)
}

/// Adds `bytes` the daemon put in an environment's task folder to what the folder counts for the
/// limit. Returns the room of the writable layer and the task folder bytes of the new limit.
pub fn add_workspace_bytes(bundle: &Path, bytes: u64) -> io::Result<(u64, u64)> {
    if !bundle.join("project-id").try_exists()? { return Err(io::Error::other("Environment has no project quota")); }
    let upper = read_marker(&bundle.join("upper-bytes"))?;
    let marker = bundle.join("workspace-bytes");
    let total = read_marker::<u64>(&marker)?.checked_add(bytes).ok_or_else(|| io::Error::other("Task folder size overflows"))?;
    persist(&marker, &serde_json::to_vec(&total)?)?;
    Ok((upper, total))
}

/// Restored files are handed over and uploads reported by the daemon's own account only: neither
/// root nor the task account.
pub fn server_peer(peer_uid: u32) -> io::Result<()> {
    if peer_uid == 0 || peer_uid == TASK_UID {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "Only the server account sends this request"));
    }
    Ok(())
}

/// Allocated bytes (`st_blocks * 512`) of the tree under `root` on its filesystem, counting each
/// inode once; links are not followed. A task changing the tree meanwhile is handled as
/// `walk_tree` describes.
pub fn allocated_bytes(root: File) -> io::Result<u64> {
    let (_, total) = walk_tree(root, || (HashSet::new(), 0), |(seen, total), _, stat| {
        if seen.insert(stat.st_ino) { *total += stat.st_blocks as u64 * 512; }
        Ok(())
    })?;
    Ok(total)
}

/// The `abu` account of the task image. It runs every process of an environment.
pub const TASK_UID: u32 = 1000;
pub const TASK_GID: u32 = 1000;
/// The agent of an environment. Every start mounts the installed, root-owned program here read-only,
/// over whatever the task left at this path in its own root file system.
pub const ENVD_PATH: &str = "/usr/local/bin/envd";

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

/// Fixed memory cap (1 GiB) for a connector environment.
pub const CONNECTOR_MEMORY_LIMIT: u64 = 1 << 30;

pub fn limits_for(image_kind: ImageKind, total: u64) -> io::Result<(u64, i64)> {
    let task_memory = memory_limit(total)?;
    match image_kind {
        ImageKind::Task => Ok((task_memory, 200_000)),
        ImageKind::Connector => Ok((CONNECTOR_MEMORY_LIMIT, 100_000)),
    }
}

pub fn validate_limits(image_kind: ImageKind, total: u64, memory: u64, upper: u64) -> io::Result<()> {
    let (expected_memory, _) = limits_for(image_kind, total)?;
    if memory != expected_memory { return Err(io::Error::other("Incorrect memory limit")); }
    if !((64 << 20)..=(20 << 30)).contains(&upper) { return Err(io::Error::other("Invalid upper directory quota")); }
    Ok(())
}

pub fn checked_directory(base: &Path, name: &str) -> io::Result<File> {
    if !valid(name) { return Err(io::Error::other("Invalid directory identifier")); }
    let parent = OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW).open(base)?;
    let expected = base.canonicalize()?.join(name);
    if expected.canonicalize()? != expected { return Err(io::Error::other("Directory path changed")); }
    let opened = File::from(openat(&parent, name, OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC, Mode::empty())?);
    let pinned = opened.metadata()?;
    let current = fs::symlink_metadata(expected)?;
    if !current.is_dir() || pinned.dev() != current.dev() || pinned.ino() != current.ino() {
        return Err(io::Error::other("Directory identity changed"));
    }
    Ok(opened)
}

/// Moves `entry` into `dir` under a name no entry there has and returns that name. The caller
/// holds both directories still, and the move costs the same whatever lies below `entry`.
pub fn set_aside(entry: &Path, dir: &Path, prefix: &str) -> io::Result<PathBuf> {
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map_err(io::Error::other)?.as_nanos();
    for attempt in 0..16 {
        let spare = dir.join(format!("{prefix}{stamp}-{attempt}"));
        match fs::symlink_metadata(&spare) {
            Ok(_) => continue,
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
        }
        fs::rename(entry, &spare)?;
        return Ok(spare);
    }
    Err(io::Error::other(format!("No spare name in {}", dir.display())))
}


/// Usage and limits of one environment, read from its cgroup directory.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CgroupState {
    pub bytes: u64,
    pub memory_max: String,
    pub cpu_max: String,
    pub pids_max: String,
    pub oom_kills: u64,
}

pub fn cgroup_state(cgroup: &Path) -> io::Result<CgroupState> {
    let read = |name: &str| Ok::<_, io::Error>(fs::read_to_string(cgroup.join(name))?.trim().to_owned());
    let events = read("memory.events")?;
    let oom_kills = events.lines().find_map(|line| line.strip_prefix("oom_kill "))
        .ok_or_else(|| io::Error::other("Missing oom_kill counter"))?;
    Ok(CgroupState {
        bytes: read("memory.current")?.parse().map_err(io::Error::other)?,
        memory_max: read("memory.max")?,
        cpu_max: read("cpu.max")?,
        pids_max: read("pids.max")?,
        oom_kills: oom_kills.parse().map_err(io::Error::other)?,
    })
}

pub fn memory_limit(total: u64) -> io::Result<u64> {
    if total <= 1 << 30 { return Err(io::Error::other("Insufficient host memory")); }
    Ok((total - (1 << 30)).min(4 << 30))
}

/// How many files each process of a task may hold open at once, as `RLIMIT_NOFILE` in the bundle,
/// which runsc applies in the sandbox (`runsc/boot/limits.go` `createLimitSet`). The limit counts
/// per process: a task that starts several processes can hold more files in all. An open regular
/// file holds a host descriptor in the environment's own sandbox and gofer processes, whose limit
/// is the service's 65536; a task that reaches it makes only its own environment fail to open
/// files, since every other environment has processes of its own, and the environment's lock and
/// `cgroup.kill` end them all. Ordinary development work holds far fewer files open than this.
pub const TASK_OPEN_FILES: u64 = 8192;

pub fn oci_config(env_id: &Id, workspace: &str, skills: &str, envd: &str, image_kind: ImageKind, total: u64) -> io::Result<serde_json::Value> {
    let (memory, cpu_quota) = limits_for(image_kind, total)?;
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
        "process":{"terminal":false,"user":{"uid":0,"gid":0,"additionalGids":[unsafe { libc::getegid() }]},"args":[ENVD_PATH],
            "cwd":"/","env":env,"noNewPrivileges":true,
            "rlimits":[{"type":"RLIMIT_NOFILE","hard":TASK_OPEN_FILES,"soft":TASK_OPEN_FILES}],
            "capabilities":{"bounding":["CAP_SETUID","CAP_SETGID","CAP_KILL"],"effective":["CAP_SETUID","CAP_SETGID","CAP_KILL"],
                "permitted":["CAP_SETUID","CAP_SETGID","CAP_KILL"],"inheritable":[],"ambient":[]}},
        "mounts":[
            {"destination":"/proc","type":"proc","source":"proc","options":["nosuid","noexec","nodev"]},
            {"destination":"/dev","type":"tmpfs","source":"tmpfs","options":["nosuid","mode=755","size=65536k"]},
            {"destination":"/dev/shm","type":"tmpfs","source":"shm","options":["nosuid","noexec","nodev","mode=1777","size=65536k"]},
            {"destination":"/dev/pts","type":"devpts","source":"devpts","options":["nosuid","noexec","newinstance","ptmxmode=0666","mode=0620"]},
            {"destination":"/sys","type":"sysfs","source":"sysfs","options":["ro","nosuid","noexec","nodev"]},
            {"destination":"/workspace","type":"bind","source":workspace,"options":["bind","rw","nosuid","nodev"]},
            {"destination":"/opt/abu-skills","type":"bind","source":skills,"options":["bind","ro","nosuid","nodev"]},
            {"destination":ENVD_PATH,"type":"bind","source":envd,"options":["bind","ro","nosuid","nodev"]}
        ],
        "linux":{"namespaces":[{"type":"pid"},{"type":"mount"},{"type":"ipc"},{"type":"uts"},{"type":"network"}],
            "cgroupsPath":format!("/system.slice/abu-envctl.service/{}",env_id.get()),
            "resources":{"cpu":{"period":100000,"quota":cpu_quota},"memory":{"limit":memory,"swap":memory},"pids":{"limit":1024}}}
    }))
}
