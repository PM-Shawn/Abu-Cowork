use crate::{files::FileRoot, frames::Frame};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap}, io::{self, Read, Write},
    net::{Shutdown, TcpListener, TcpStream}, os::fd::{AsRawFd, OwnedFd},
    os::unix::{process::{CommandExt, ExitStatusExt}, net::UnixStream},
    path::Path, process::{Child, Command, Stdio},
    sync::{Arc, Mutex, mpsc::{self, SyncSender}},
    thread::{self, JoinHandle},
};

const PROXY: &str = "http://127.0.0.1:3128";
pub fn command_environment(mut env: BTreeMap<String, String>) -> BTreeMap<String, String> {
    for (key, value) in [
        ("HOME", "/home/abu"), ("USER", "abu"), ("LANG", "C.UTF-8"),
        ("PATH", "/home/abu/.local/bin:/opt/venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"),
        ("PLAYWRIGHT_BROWSERS_PATH", "/opt/playwright"), ("NPM_CONFIG_GLOBALCONFIG", "/etc/npmrc"),
    ] {
        env.entry(key.into()).or_insert_with(|| value.into());
    }
    for (key, value) in [("http_proxy", PROXY), ("https_proxy", PROXY), ("all_proxy", PROXY), ("no_proxy", "localhost,127.0.0.1,::1")] {
        env.insert(key.into(), value.into());
        env.insert(key.to_ascii_uppercase(), value.into());
    }
    env.insert("NODE_USE_ENV_PROXY".into(), "1".into());
    env
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Root { Workspace, Home, Skills }
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    Read { root: Root, path: String }, Write { root: Root, path: String },
    List { root: Root, path: String }, Remove { root: Root, path: String },
    Mkdir { root: Root, path: String },
    Rename { root: Root, path: String, to: String }, Digest { root: Root, path: String },
    Exec { cmd: Vec<String>, cwd: String, env: BTreeMap<String, String>, #[serde(default)] stdin: bool },
    Terminate, CloseStdin, Cdp, CloseEgress,
}

type Output<W> = Arc<Mutex<W>>;
struct Tunnel { socket: TcpStream, input: SyncSender<Vec<u8>> }
type Tunnels = Arc<Mutex<HashMap<u32, Tunnel>>>;
type Processes = Arc<Mutex<HashMap<u32, Process>>>;
struct Process { pid: i32, input: Option<SyncSender<Vec<u8>>>, channel: u8 }

fn emit<W: Write>(out: &Output<W>, channel: u8, id: u32, bytes: &[u8]) -> io::Result<()> {
    Frame::send(&mut *out.lock().unwrap(), channel, id, bytes)
}
fn control<W: Write>(out: &Output<W>, id: u32, value: Value) -> io::Result<()> {
    emit(out, 0, id, &serde_json::to_vec(&value)?)
}
fn pump<W: Write>(mut reader: impl Read, out: &Output<W>, channel: u8, id: u32) -> io::Result<()> {
    let mut buf = [0u8; 32768];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 { return Ok(()); }
        emit(out, channel, id, &buf[..n])?;
    }
}

// A sender waits for the written acknowledgement before sending its next chunk.
fn input_stream<W: Write + Send + 'static>(mut writer: impl Write + Send + 'static, out: Output<W>, id: u32) -> SyncSender<Vec<u8>> {
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(2);
    thread::spawn(move || -> io::Result<()> {
        for bytes in rx {
            if let Err(error) = writer.write_all(&bytes) {
                return control(&out, id, json!({"error":error.to_string()}));
            }
            control(&out, id, json!({"written":bytes.len()}))?;
        }
        Ok(())
    });
    tx
}

pub struct Agent<W> {
    workspace: FileRoot, home: FileRoot, skills: FileRoot, out: Output<W>,
    writes: HashMap<u32, (Root, String)>, processes: Processes, tunnels: Tunnels,
    jobs: Vec<JoinHandle<io::Result<()>>>,
}

impl<W: Write + Send + 'static> Agent<W> {
    pub fn with_skills(workspace: &Path, home: &Path, skills: &Path, out: Output<W>) -> io::Result<Self> {
        Ok(Self { workspace: FileRoot::open(workspace)?, home: FileRoot::open(home)?, skills: FileRoot::open(skills)?, out,
            writes: HashMap::new(), processes: Default::default(), tunnels: Default::default(), jobs: vec![] })
    }

    fn root(&self, root: Root) -> &FileRoot {
        match root { Root::Workspace => &self.workspace, Root::Home => &self.home, Root::Skills => &self.skills }
    }

    pub fn control(&mut self, id: u32, bytes: &[u8]) -> io::Result<()> {
        let result = match serde_json::from_slice(bytes)? {
            Request::Read { root, path } => return emit(&self.out, 4, id, &self.root(root).read(&path)?),
            Request::List { root, path } => json!(self.root(root).list(&path)?),
            Request::Digest { root, path } => json!(self.root(root).digest(&path)?),
            Request::Write { root: Root::Skills, .. } | Request::Mkdir { root: Root::Skills, .. } |
            Request::Remove { root: Root::Skills, .. } | Request::Rename { root: Root::Skills, .. } => {
                return Err(io::Error::new(io::ErrorKind::PermissionDenied, "Skills are read-only"));
            }
            Request::Mkdir { root, path } => { self.root(root).mkdir(&path)?; Value::Null }
            Request::Write { root, path } => {
                if self.writes.len() >= 32 || self.writes.contains_key(&id) { return Err(io::Error::other("Write already pending or limit reached")); }
                self.writes.insert(id, (root, path));
                return Ok(());
            }
            Request::Remove { root, path } => { self.root(root).remove(&path)?; Value::Null }
            Request::Rename { root, path, to } => { self.root(root).rename(&path, &to)?; Value::Null }
            Request::Exec { cmd, cwd, env, stdin } => {
                let (exe, args) = cmd.split_first().ok_or_else(|| io::Error::other("Empty command"))?;
                let mut command = Command::new(exe);
                command.args(args).current_dir(cwd).env_clear().envs(command_environment(env));
                self.launch(id, command, stdin, None)?;
                return Ok(());
            }
            Request::Cdp => {
                let (read, child_write) = UnixStream::pair()?;
                let (write, child_read) = UnixStream::pair()?;
                let mut command = Command::new("/usr/local/bin/abu-chromium");
                command.args(["--headless=new", "--remote-debugging-pipe", "--proxy-server=http://127.0.0.1:3128", "--user-data-dir=/home/abu/.chromium"]);
                if cfg!(target_arch = "aarch64") { command.arg("--disable-seccomp-filter-sandbox"); }
                command.env_clear().envs(command_environment(BTreeMap::new()));
                // Reserve two distinct CLOEXEC descriptors above Chromium's protocol descriptors.
                let fd_in = rustix::io::fcntl_dupfd_cloexec(&child_read, 5)?;
                let fd_out = rustix::io::fcntl_dupfd_cloexec(&child_write, 5)?;
                unsafe {
                    command.pre_exec(move || {
                        if libc::dup2(fd_in.as_raw_fd(), 3) < 0 || libc::dup2(fd_out.as_raw_fd(), 4) < 0 {
                            return Err(io::Error::last_os_error());
                        }
                        Ok(())
                    });
                }
                self.launch(id, command, false, Some((read, write)))?;
                return Ok(());
            }
            Request::Terminate => {
                let processes = self.processes.lock().unwrap();
                let process = processes.get(&id).ok_or_else(|| io::Error::other("Unknown command"))?;
                if unsafe { libc::kill(-process.pid, libc::SIGKILL) } < 0 { return Err(io::Error::last_os_error()); }
                Value::Null
            }
            Request::CloseStdin => {
                self.processes.lock().unwrap().get_mut(&id).ok_or_else(|| io::Error::other("Unknown command"))?.input.take();
                Value::Null
            }
            Request::CloseEgress => {
                self.tunnels.lock().unwrap().remove(&id).ok_or_else(|| io::Error::other("Unknown egress connection"))?.socket.shutdown(Shutdown::Both)?;
                Value::Null
            }
        };
        control(&self.out, id, json!({"result":result}))
    }

    pub fn receive(&mut self, frame: Frame) -> io::Result<()> {
        match frame.channel {
            0 => self.control(frame.id, &frame.bytes),
            3 | 5 => {
                let processes = self.processes.lock().unwrap();
                let input = processes.get(&frame.id).filter(|p| p.channel == frame.channel).and_then(|p| p.input.as_ref())
                    .ok_or_else(|| io::Error::other("Unknown input stream"))?;
                input.try_send(frame.bytes).map_err(io::Error::other)
            }
            4 => {
                let (root, path) = self.writes.remove(&frame.id).ok_or_else(|| io::Error::other("Unexpected file payload"))?;
                self.root(root).write(&path, &frame.bytes)?;
                control(&self.out, frame.id, json!({"result":null}))
            }
            6 => {
                self.tunnels.lock().unwrap().get(&frame.id)
                    .ok_or_else(|| io::Error::other("Unknown egress stream"))?.input.try_send(frame.bytes).map_err(io::Error::other)
            }
            _ => Err(io::Error::other("Unexpected input channel")),
        }
    }

    fn launch(&mut self, id: u32, mut command: Command, stdin: bool, cdp: Option<(UnixStream, UnixStream)>) -> io::Result<()> {
        let mut processes = self.processes.lock().unwrap();
        if processes.contains_key(&id) || processes.len() >= 128 { return Err(io::Error::other("Duplicate command or process limit reached")); }
        let mut child = command.process_group(0).stdin(if stdin { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let (input, reader, input_channel): (Option<OwnedFd>, Option<UnixStream>, u8) = match cdp {
            Some((read, write)) => (Some(write.into()), Some(read), 5),
            None => (child.stdin.take().map(Into::into), None, 3),
        };
        let sender = input.map(|fd| input_stream(std::fs::File::from(fd), self.out.clone(), id));
        processes.insert(id, Process { pid: child.id() as i32, input: sender, channel: input_channel });
        drop(processes);
        let out = self.out.clone();
        let table = self.processes.clone();
        self.jobs.push(thread::spawn(move || {
            thread::scope(|scope| -> io::Result<()> {
                let stdout = scope.spawn(|| pump(stdout, &out, 1, id));
                let stderr = scope.spawn(|| pump(stderr, &out, 2, id));
                let browser = reader.map(|r| scope.spawn(|| pump(r, &out, 5, id)));
                // Keep the PID reserved until terminate() can no longer find this command.
                wait_exited(&child)?;
                stdout.join().unwrap()?;
                stderr.join().unwrap()?;
                if let Some(browser) = browser { browser.join().unwrap()?; }
                table.lock().unwrap().remove(&id);
                let status = child.wait()?;
                let exit = status.code().unwrap_or_else(|| 128 + status.signal().unwrap());
                control(&out, id, json!({"exit":exit}))
            })
        }));
        self.collect_jobs()
    }

    fn collect_jobs(&mut self) -> io::Result<()> {
        for job in self.jobs.extract_if(.., |job| job.is_finished()) {
            job.join().unwrap()?;
        }
        Ok(())
    }

    pub fn join_commands(&mut self) {
        for job in self.jobs.drain(..) { job.join().unwrap().unwrap(); }
    }

    pub fn listen_egress(&self, listener: TcpListener) {
        let tunnels = self.tunnels.clone();
        let out = self.out.clone();
        thread::spawn(move || -> io::Result<()> {
            let mut next = 0x8000_0000u32;
            for stream in listener.incoming() {
                let stream = stream?;
                let id = next;
                next = next.checked_add(1).ok_or_else(|| io::Error::other("Egress ID exhausted"))?;
                let mut active = tunnels.lock().unwrap();
                if active.len() >= 128 { continue; }
                let input = input_stream(stream.try_clone()?, out.clone(), id);
                active.insert(id, Tunnel { socket: stream.try_clone()?, input });
                drop(active);
                control(&out, id, json!({"event":"egressOpen"}))?;
                let out = out.clone();
                thread::spawn(move || -> io::Result<()> {
                    pump(stream, &out, 6, id)?;
                    control(&out, id, json!({"event":"egressEnd"}))
                });
            }
            Ok(())
        });
    }
}

fn wait_exited(child: &Child) -> io::Result<()> {
    let mut info = std::mem::MaybeUninit::uninit();
    if unsafe { libc::waitid(libc::P_PID, child.id(), info.as_mut_ptr(), libc::WEXITED | libc::WNOWAIT) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
