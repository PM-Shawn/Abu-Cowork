use serde::{Deserialize, Deserializer, Serialize, de::Error};
use std::{fs::{self, File, OpenOptions}, io, os::unix::fs::{MetadataExt, OpenOptionsExt}, path::{Path, PathBuf}, time::{SystemTime, UNIX_EPOCH}};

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

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum Request {
    Create { env_id: Id, workspace: Workspace, image_version: Id, image_kind: ImageKind, upper_bytes: u64, memory_bytes: u64 },
    Start { env_id: Id }, Exec { env_id: Id }, Pause { env_id: Id }, Resume { env_id: Id },
    Stop { env_id: Id }, Delete { env_id: Id }, MemoryCurrent { env_id: Id },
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
    use rustix::fs::{openat, Mode, OFlags};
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

/// Deletes a directory tree of any depth and size with a fixed number of open directories:
/// it walks down and back up through one handle and follows no link.
pub fn delete_tree(root: &Path) -> io::Result<()> {
    use rustix::{fs::{AtFlags, CWD, Dir, FileType, Mode, OFlags, openat, statat, unlinkat}, io::Errno};
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mut current = openat(CWD, root, flags, Mode::empty())?;
    let mut depth = 0_usize;
    loop {
        let mut child = None;
        let mut found = false;
        for entry in Dir::read_from(&current)? {
            let entry = entry?;
            let name = entry.file_name();
            if name == c"." || name == c".." { continue; }
            found = true;
            let directory = match entry.file_type() {
                FileType::Unknown => FileType::from_raw_mode(statat(&current, name, AtFlags::SYMLINK_NOFOLLOW)?.st_mode) == FileType::Directory,
                kind => kind == FileType::Directory,
            };
            if !directory { unlinkat(&current, name, AtFlags::empty())?; continue; }
            match unlinkat(&current, name, AtFlags::REMOVEDIR) {
                Ok(()) => (),
                Err(Errno::NOTEMPTY | Errno::EXIST) => { child = Some(openat(&current, name, flags, Mode::empty())?); break; }
                Err(error) => return Err(error.into()),
            }
        }
        match child {
            Some(child) => { current = child; depth += 1; }
            // A directory is left only after a pass that found it empty.
            None if found => (),
            None if depth == 0 => break,
            None => { current = openat(&current, c"..", flags, Mode::empty())?; depth -= 1; }
        }
    }
    drop(current);
    fs::remove_dir(root)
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
        "process":{"terminal":false,"user":{"uid":TASK_UID,"gid":TASK_GID,"additionalGids":[unsafe { libc::getegid() }]},"args":[ENVD_PATH],
            "cwd":"/workspace","env":env,"noNewPrivileges":true,
            "capabilities":{"bounding":[],"effective":[],"permitted":[],"inheritable":[],"ambient":[]}},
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
