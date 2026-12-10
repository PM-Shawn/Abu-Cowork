use serde::{Deserialize, Deserializer, Serialize, de::Error};
use std::{fs::{self, File, OpenOptions}, io, os::unix::fs::{MetadataExt, OpenOptionsExt}, path::Path};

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

pub fn oci_config(env_id: &Id, workspace: &str, skills: &str, envd: &str, total: u64) -> io::Result<serde_json::Value> {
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
            "resources":{"cpu":{"period":100000,"quota":200000},"memory":{"limit":memory_limit(total)?,"swap":memory_limit(total)?},"pids":{"limit":1024}}}
    }))
}
