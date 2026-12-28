use crate::files::FileRoot;
use std::{fs, io, os::unix::{fs::MetadataExt, process::CommandExt}, path::Path, process::Command};

const TASK: u32 = 1000;
const BROWSER: u32 = 1001;
pub const DOWNLOADS: &str = ".abu/browser-downloads";

pub enum Image {
    Task { downloads: FileRoot },
    Connector,
}

// Filesystem credentials are per-thread. Only the request thread accesses FileRoot.
fn file_identity(id: u32) {
    unsafe {
        libc::setfsgid(id);
        libc::setfsuid(id);
        assert_eq!(libc::setfsgid(u32::MAX) as u32, id, "Cannot select filesystem group");
        assert_eq!(libc::setfsuid(u32::MAX) as u32, id, "Cannot select filesystem user");
    }
}

fn child_identity(command: &mut Command, id: u32) {
    unsafe {
        command.pre_exec(move || {
            if id == BROWSER && libc::setgroups(0, std::ptr::null()) < 0 {
                return Err(io::Error::last_os_error());
            }
            if libc::setresgid(id, id, id) < 0 || libc::setresuid(id, id, id) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

impl Image {
    pub fn open() -> io::Result<Self> {
        if unsafe { libc::geteuid() } != 0 {
            return Err(io::Error::other("envd needs its image supervisor identity"));
        }
        let image = match fs::read_to_string("/opt/abu-env-kind")?.trim_end() {
            "task" => {
                file_identity(BROWSER);
                for path in ["/home/abu-browser", "/home/abu-browser/profile", "/home/abu-browser/runtime", "/home/abu-browser/downloads"] {
                    let info = fs::symlink_metadata(path)?;
                    if !info.is_dir() || info.uid() != BROWSER || info.gid() != BROWSER || info.mode() & 0o7777 != 0o700 {
                        return Err(io::Error::other("Invalid private Chromium directory"));
                    }
                }
                Self::Task { downloads: FileRoot::open(Path::new("/home/abu-browser/downloads"))? }
            }
            "connector" => Self::Connector,
            _ => return Err(io::Error::other("Unrecognized environment image")),
        };
        file_identity(TASK);
        Ok(image)
    }

    pub fn home(&self) -> &'static Path {
        Path::new(match self { Self::Task { .. } => "/opt/abu-task/home/abu", Self::Connector => "/home/abu" })
    }

    pub fn command(&self, exe: &str, args: &[String], cwd: &str) -> Command {
        let mut command = match self {
            Self::Task { .. } => {
                let mut command = Command::new("/usr/bin/proot");
                command.args(["-r", "/opt/abu-task", "-b", "/proc", "-b", "/dev", "-b", "/sys",
                    "-b", "/workspace", "-b", "/opt/abu-skills", "-b", "/usr/local/bin/envd",
                    "-b", "/home/abu-browser", "-b", "/opt/playwright",
                    "-b", "/usr/lib:/opt/abu-browser-libs", "-w", cwd, exe]);
                command
            }
            Self::Connector => { let mut command = Command::new(exe); command.current_dir(cwd); command }
        };
        command.args(args);
        child_identity(&mut command, TASK);
        command
    }

    pub fn browser(&self) -> io::Result<Command> {
        if !matches!(self, Self::Task { .. }) { return Err(io::Error::other("Connector image has no browser")); }
        let mut command = Command::new("/usr/local/bin/abu-chromium");
        command.current_dir("/").env_clear().env("HOME", "/home/abu-browser").env("USER", "abu-browser")
            .env("LANG", "C.UTF-8").env("PATH", "/usr/local/bin:/usr/bin:/bin")
            .env("TMPDIR", "/home/abu-browser/runtime").env("XDG_RUNTIME_DIR", "/home/abu-browser/runtime")
            // Shared memory goes to files in TMPDIR: /dev/shm of a container holds 64 MiB, and Chromium ends when it is full.
            .args(["--headless=new", "--remote-debugging-pipe", "--proxy-server=http://127.0.0.1:3128",
                "--user-data-dir=/home/abu-browser/profile", "--disable-dev-shm-usage"]);
        if cfg!(target_arch = "aarch64") { command.arg("--disable-seccomp-filter-sandbox"); }
        child_identity(&mut command, BROWSER);
        Ok(command)
    }

    pub fn downloads<T>(&self, path: &Path, operation: impl FnOnce(&FileRoot, &str) -> io::Result<T>) -> io::Result<T> {
        let Self::Task { downloads } = self else { return Err(io::Error::other("Connector image has no downloads")); };
        let relative = path.to_str().ok_or_else(|| io::Error::other("Invalid download path"))?;
        file_identity(BROWSER);
        let result = operation(downloads, relative);
        file_identity(TASK);
        result
    }
}
