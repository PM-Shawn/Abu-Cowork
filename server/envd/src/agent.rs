use crate::{files::FileRoot, frames::Frame};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap}, io::{self, Read, Write},
    net::{Shutdown, TcpListener, TcpStream}, os::fd::OwnedFd,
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
    Terminate, CloseStdin, Cdp, CloseEgress, Attach, Consumed { channel: u8 },
}

type Output<W> = Arc<Mutex<W>>;
struct Tunnel { socket: TcpStream, input: SyncSender<Vec<u8>> }
type Tunnels = Arc<Mutex<HashMap<u32, Tunnel>>>;
type Processes = Arc<Mutex<HashMap<u32, Process>>>;
struct Process { pid: i32, input: Option<SyncSender<Vec<u8>>>, channel: u8 }

impl Process {
    fn terminate_group(&self) -> io::Result<()> {
        if unsafe { libc::kill(-self.pid, libc::SIGKILL) } < 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::ESRCH) { return Err(error); }
        }
        Ok(())
    }
}

struct Job { id: u32, cdp: bool, thread: JoinHandle<io::Result<()>> }

#[derive(Default)]
struct OutputFlow { senders: Option<HashMap<(u32, u8), SyncSender<()>>> }
impl OutputFlow {
    fn register(&mut self, id: u32, channel: u8) -> Option<mpsc::Receiver<()>> {
        let table = self.senders.as_mut()?;
        let (tx, rx) = mpsc::sync_channel(1);
        table.insert((id, channel), tx);
        Some(rx)
    }
    fn remove(&mut self, id: u32) {
        if let Some(table) = &mut self.senders { table.retain(|(stream, _), _| *stream != id); }
    }
}

fn emit<W: Write>(out: &Output<W>, channel: u8, id: u32, bytes: &[u8]) -> io::Result<()> {
    Frame::send(&mut *out.lock().unwrap(), channel, id, bytes)
}
fn control<W: Write>(out: &Output<W>, id: u32, value: Value) -> io::Result<()> {
    emit(out, 0, id, &serde_json::to_vec(&value)?)
}
fn pump<W: Write>(mut reader: impl Read, out: &Output<W>, channel: u8, id: u32, ack: Option<mpsc::Receiver<()>>) -> io::Result<()> {
    let mut buf = [0u8; 32768];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 { return Ok(()); }
        emit(out, channel, id, &buf[..n])?;
        if let Some(ack) = &ack && ack.recv().is_err() {
            io::copy(&mut reader, &mut io::sink())?;
            return Ok(());
        }
    }
}

// A sender waits for the written acknowledgement before sending its next chunk.
fn input_stream<W: Write + Send + 'static>(mut writer: impl Write + Send + 'static, out: Output<W>, id: u32) -> io::Result<SyncSender<Vec<u8>>> {
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(2);
    thread::Builder::new().spawn(move || -> io::Result<()> {
        for bytes in rx {
            if let Err(error) = writer.write_all(&bytes) {
                return control(&out, id, json!({"error":error.to_string()}));
            }
            control(&out, id, json!({"written":bytes.len()}))?;
        }
        Ok(())
    })?;
    Ok(tx)
}

pub struct Agent<W> {
    workspace: FileRoot, home: FileRoot, skills: FileRoot, out: Output<W>,
    #[cfg(target_os = "linux")]
    image: Option<crate::accounts::Image>,
    writes: HashMap<u32, (Root, String)>, processes: Processes, tunnels: Tunnels,
    jobs: Vec<Job>,
    flow: Arc<Mutex<OutputFlow>>,
}

impl<W: Write + Send + 'static> Agent<W> {
    pub fn with_skills(workspace: &Path, home: &Path, skills: &Path, out: Output<W>) -> io::Result<Self> {
        Ok(Self { workspace: FileRoot::open(workspace)?, home: FileRoot::open(home)?, skills: FileRoot::open(skills)?, out,
            #[cfg(target_os = "linux")]
            image: None,
            writes: HashMap::new(), processes: Default::default(), tunnels: Default::default(), jobs: vec![], flow: Default::default() })
    }

    fn root(&self, root: Root) -> &FileRoot {
        match root { Root::Workspace => &self.workspace, Root::Home => &self.home, Root::Skills => &self.skills }
    }

    #[cfg(target_os = "linux")]
    pub fn installed(out: Output<W>) -> io::Result<Self> {
        let image = crate::accounts::Image::open()?;
        let mut agent = Self::with_skills(Path::new("/workspace"), image.home(), Path::new("/opt/abu-skills"), out)?;
        agent.image = Some(image);
        Ok(agent)
    }

    fn file<T>(&self, root: Root, path: &str, operation: impl FnOnce(&FileRoot, &str) -> io::Result<T>) -> io::Result<T> {
        #[cfg(target_os = "linux")]
        if matches!(root, Root::Home) && let Some(image) = &self.image
            && let Ok(relative) = Path::new(path).strip_prefix(crate::accounts::DOWNLOADS) {
            return image.downloads(relative, operation);
        }
        operation(self.root(root), path)
    }

    fn writable_task_path(&self, root: &Root, path: &str) -> io::Result<()> {
        if matches!(root, Root::Home) && Path::new(path).starts_with(".abu/browser-downloads") {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "Chromium owns the download staging area"));
        }
        Ok(())
    }

    pub fn control(&mut self, id: u32, bytes: &[u8]) -> io::Result<()> {
        let result = match serde_json::from_slice(bytes)? {
            Request::Attach => {
                self.flow.lock().unwrap().senders = Some(HashMap::new());
                self.stop_previous_browsers()?;
                for (_, tunnel) in self.tunnels.lock().unwrap().drain() {
                    tunnel.socket.shutdown(Shutdown::Both)?;
                }
                self.writes.clear();
                Value::Null
            }
            Request::Consumed { channel } => {
                if !matches!(channel, 1 | 2 | 5 | 6) { return Err(io::Error::other("Unexpected output acknowledgement")); }
                let flow = self.flow.lock().unwrap();
                if let Some(sender) = flow.senders.as_ref().and_then(|table| table.get(&(id, channel))) {
                    sender.try_send(()).map_err(io::Error::other)?;
                }
                return Ok(());
            }
            Request::Read { root, path } => return emit(&self.out, 4, id, &self.file(root, &path, FileRoot::read)?),
            Request::List { root, path } => json!(self.file(root, &path, FileRoot::list)?),
            Request::Digest { root, path } => json!(self.file(root, &path, FileRoot::digest)?),
            Request::Write { root: Root::Skills, .. } | Request::Mkdir { root: Root::Skills, .. } |
            Request::Remove { root: Root::Skills, .. } | Request::Rename { root: Root::Skills, .. } => {
                return Err(io::Error::new(io::ErrorKind::PermissionDenied, "Skills are read-only"));
            }
            Request::Mkdir { root, path } => { self.file(root, &path, FileRoot::mkdir)?; Value::Null }
            Request::Write { root, path } => {
                self.writable_task_path(&root, &path)?;
                if self.writes.len() >= 32 || self.writes.contains_key(&id) { return Err(io::Error::other("Write already pending or limit reached")); }
                self.writes.insert(id, (root, path));
                return Ok(());
            }
            Request::Remove { root, path } => { self.file(root, &path, FileRoot::remove)?; Value::Null }
            Request::Rename { root, path, to } => {
                self.writable_task_path(&root, &path)?;
                self.writable_task_path(&root, &to)?;
                self.root(root).rename(&path, &to)?;
                Value::Null
            }
            Request::Exec { cmd, cwd, env, stdin } => {
                let (exe, args) = cmd.split_first().ok_or_else(|| io::Error::other("Empty command"))?;
                let local = || { let mut command = Command::new(exe); command.args(args).current_dir(&cwd); command };
                #[cfg(target_os = "linux")]
                let mut command = self.image.as_ref().map_or_else(local, |image| image.command(exe, args, &cwd));
                #[cfg(not(target_os = "linux"))]
                let mut command = local();
                command.env_clear().envs(command_environment(env));
                #[cfg(target_os = "linux")]
                if matches!(&self.image, Some(crate::accounts::Image::Task { .. })) { command.env("PROOT_NO_SECCOMP", "1"); }
                self.launch(id, command, stdin, None)?;
                return Ok(());
            }
            Request::Cdp => {
                self.launch_browser(id)?;
                return Ok(());
            }
            Request::Terminate => {
                let processes = self.processes.lock().unwrap();
                let process = processes.get(&id).ok_or_else(|| io::Error::other("Unknown command"))?;
                process.terminate_group()?;
                self.flow.lock().unwrap().remove(id);
                Value::Null
            }
            Request::CloseStdin => {
                self.processes.lock().unwrap().get_mut(&id).ok_or_else(|| io::Error::other("Unknown command"))?.input.take();
                Value::Null
            }
            Request::CloseEgress => {
                self.flow.lock().unwrap().remove(id);
                self.tunnels.lock().unwrap().remove(&id).ok_or_else(|| io::Error::other("Unknown egress connection"))?.socket.shutdown(Shutdown::Both)?;
                Value::Null
            }
        };
        control(&self.out, id, json!({"result":result}))
    }

    #[cfg(not(target_os = "linux"))]
    fn launch_browser(&mut self, _id: u32) -> io::Result<()> {
        Err(io::Error::other("Chromium requires the Linux task image"))
    }

    #[cfg(target_os = "linux")]
    fn launch_browser(&mut self, id: u32) -> io::Result<()> {
        use std::os::fd::AsRawFd;
        let mut command = self.image.as_ref().ok_or_else(|| io::Error::other("Missing task image"))?.browser()?;
        let (read, child_write) = UnixStream::pair()?;
        let (write, child_read) = UnixStream::pair()?;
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
        self.launch(id, command, false, Some((read, write)))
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
        self.collect_jobs()?;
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
        let sender = match input.map(|fd| input_stream(std::fs::File::from(fd), self.out.clone(), id)).transpose() {
            Ok(sender) => sender,
            Err(error) => {
                child.kill()?;
                child.wait()?;
                return Err(error);
            }
        };
        processes.insert(id, Process { pid: child.id() as i32, input: sender, channel: input_channel });
        drop(processes);
        let out = self.out.clone();
        let table = self.processes.clone();
        let flow = self.flow.clone();
        let mut credits = flow.lock().unwrap();
        let stdout_ack = credits.register(id, 1);
        let stderr_ack = credits.register(id, 2);
        let browser_ack = reader.as_ref().and_then(|_| credits.register(id, 5));
        drop(credits);
        self.jobs.push(Job { id, cdp: input_channel == 5, thread: thread::spawn(move || {
            let result = thread::scope(|scope| -> io::Result<()> {
                let stdout = scope.spawn(|| pump(stdout, &out, 1, id, stdout_ack));
                let stderr = scope.spawn(|| pump(stderr, &out, 2, id, stderr_ack));
                let browser = reader.map(|r| scope.spawn(|| pump(r, &out, 5, id, browser_ack)));
                // Keep the PID reserved until terminate() can no longer find this command.
                wait_exited(&child)?;
                let outputs = [stdout.join().unwrap(), stderr.join().unwrap(), browser.map_or(Ok(()), |b| b.join().unwrap())];
                table.lock().unwrap().remove(&id);
                flow.lock().unwrap().remove(id);
                let status = child.wait()?;
                for output in outputs { output?; }
                let exit = status.code().unwrap_or_else(|| 128 + status.signal().unwrap());
                control(&out, id, json!({"exit":exit}))
            });
            match result {
                Err(error) => control(&out, id, json!({"error":error.to_string()})),
                Ok(()) => Ok(()),
            }
        }) });
        Ok(())
    }

    fn stop_previous_browsers(&mut self) -> io::Result<()> {
        {
            let mut processes = self.processes.lock().unwrap();
            for process in processes.values_mut().filter(|process| process.channel == 5) {
                process.input.take();
                process.terminate_group()?;
            }
        }
        for job in self.jobs.extract_if(.., |job| job.cdp) { job.thread.join().unwrap()?; }
        Ok(())
    }

    fn collect_jobs(&mut self) -> io::Result<()> {
        for job in self.jobs.extract_if(.., |job| job.thread.is_finished()) {
            if let Err(error) = job.thread.join().unwrap() { control(&self.out, job.id, json!({"error": error.to_string()}))?; }
        }
        Ok(())
    }

    pub fn join_commands(&mut self) {
        for job in self.jobs.drain(..) {
            if let Err(error) = job.thread.join().unwrap() { control(&self.out, job.id, json!({"error":error.to_string()})).unwrap(); }
        }
    }

    pub fn listen_egress(&self, listener: TcpListener) {
        let tunnels = self.tunnels.clone();
        let out = self.out.clone();
        let flow = self.flow.clone();
        thread::spawn(move || -> io::Result<()> {
            let admit = |id| admit_tunnel(&out, id, tunnels.lock().unwrap().len());
            accept_egress(listener.incoming(), &out, admit, TcpStream::try_clone, |id, stream, writer, socket| {
                let mut active = tunnels.lock().unwrap();
                let input = input_stream(writer, out.clone(), id)?;
                let (start, ready) = mpsc::channel();
                let output = out.clone();
                thread::Builder::new().spawn(move || -> io::Result<()> {
                    let Ok(ack) = ready.recv() else { return Ok(()); };
                    let event = match pump(stream, &output, 6, id, ack) {
                        Ok(()) => json!({"event":"egressEnd"}),
                        Err(error) => json!({"event":"egressEnd","error":error.to_string()}),
                    };
                    control(&output, id, event)
                })?;
                active.insert(id, Tunnel { socket, input });
                control(&out, id, json!({"event":"egressOpen"}))?;
                start.send(flow.lock().unwrap().register(id, 6))
                    .map_err(|_| io::Error::other("Egress reader exited during setup"))?;
                Ok(())
            }, || thread::sleep(std::time::Duration::from_millis(100)))
        });
    }
}

fn accept_egress<S, W: Write>(
    incoming: impl Iterator<Item = io::Result<S>>, out: &Output<W>, mut admit: impl FnMut(u32) -> io::Result<bool>,
    mut clone: impl FnMut(&S) -> io::Result<S>,
    mut opened: impl FnMut(u32, S, S, S) -> io::Result<()>, mut delay: impl FnMut(),
) -> io::Result<()> {
    let mut next = 0x8000_0000u32;
    for accepted in incoming {
        let stream = match accepted {
            Ok(stream) => stream,
            Err(error) => {
                if retry_egress(out, 0, &error, &mut delay)? { continue; }
                break;
            }
        };
        let id = next;
        next = next.checked_add(1).ok_or_else(|| io::Error::other("Egress ID exhausted"))?;
        if !admit(id)? { continue; }
        let pair = clone(&stream).and_then(|writer| Ok((writer, clone(&stream)?)));
        if let Err(error) = pair.and_then(|(writer, socket)| opened(id, stream, writer, socket)) {
            retry_egress(out, id, &error, &mut delay)?;
        }
    }
    Ok(())
}

fn admit_tunnel<W: Write>(out: &Output<W>, id: u32, active: usize) -> io::Result<bool> {
    if active < 128 { return Ok(true); }
    control(out, id, json!({"event":"egressRejected","error":"Tunnel limit reached"}))?;
    Ok(false)
}

fn retry_egress<W: Write>(out: &Output<W>, id: u32, error: &io::Error, delay: impl FnOnce()) -> io::Result<bool> {
    let (event, wait, retry) = match error.raw_os_error() {
        Some(libc::EMFILE | libc::ENFILE | libc::ENOBUFS | libc::ENOMEM | libc::EAGAIN) => ("egressResourceWait", true, true),
        _ if id != 0 => ("egressConnectionError", false, true),
        Some(libc::ECONNABORTED | libc::EINTR) => ("egressAcceptRetry", false, true),
        _ => ("egressListenerError", false, false),
    };
    control(out, id, json!({"event":event,"error":error.to_string()}))?;
    if wait { delay(); }
    Ok(retry)
}

fn wait_exited(child: &Child) -> io::Result<()> {
    let mut info = std::mem::MaybeUninit::uninit();
    if unsafe { libc::waitid(libc::P_PID, child.id(), info.as_mut_ptr(), libc::WEXITED | libc::WNOWAIT) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accept_errors_have_explicit_retry_and_notification_behavior() {
        let out = Arc::new(Mutex::new(Vec::new()));
        for code in [libc::EMFILE, libc::ENFILE, libc::ENOBUFS, libc::ENOMEM] {
            let mut waited = false;
            assert!(retry_egress(&out, 0, &io::Error::from_raw_os_error(code), || waited = true).unwrap());
            assert!(waited);
        }
        assert!(retry_egress(&out, 0, &io::Error::from_raw_os_error(libc::ECONNABORTED), || panic!()).unwrap());
        assert!(!retry_egress(&out, 0, &io::Error::from_raw_os_error(libc::EBADF), || panic!()).unwrap());
        assert!(admit_tunnel(&out, 41, 127).unwrap());
        assert!(!admit_tunnel(&out, 42, 128).unwrap());
        let bytes = out.lock().unwrap();
        let mut input = &bytes[..];
        for (id, event) in [(0, "egressResourceWait"); 4].into_iter().chain([
            (0, "egressAcceptRetry"), (0, "egressListenerError"), (42, "egressRejected")
        ]) {
            let frame = Frame::read(&mut input).unwrap().unwrap();
            assert_eq!((frame.channel, frame.id), (0, id));
            assert_eq!(serde_json::from_slice::<Value>(&frame.bytes).unwrap()["event"], event);
        }
        assert!(input.is_empty());
    }

    #[test]
    fn connection_clone_and_accept_errors_leave_the_next_connection_available() {
        use std::cell::Cell;
        let out = Arc::new(Mutex::new(Vec::new()));
        let incoming = [
            Err(io::Error::from_raw_os_error(libc::EINTR)),
            Err(io::Error::from_raw_os_error(libc::ENOBUFS)), Ok(1), Ok(2), Ok(3), Ok(4),
        ];
        let clones = Cell::new(0);
        let mut opened = Vec::new();
        let mut waits = Vec::new();
        accept_egress(incoming.into_iter(), &out, |_| Ok(true), |stream| {
            clones.set(clones.get() + 1);
            match (stream, clones.get()) {
                (1, 1) => Err(io::Error::from_raw_os_error(libc::EMFILE)),
                (2, 3) => Err(io::Error::from_raw_os_error(libc::EINVAL)),
                _ => Ok(*stream),
            }
        }, |id, stream, _, _| {
            if stream == 3 { return Err(io::Error::from_raw_os_error(libc::EAGAIN)); }
            opened.push((id, stream));
            Ok(())
        }, || {
            waits.push(out.lock().unwrap().len());
        }).unwrap();
        assert_eq!(opened, [(0x8000_0003, 4)]);
        let bytes = out.lock().unwrap();
        let mut input = &bytes[..];
        let mut expected_waits = Vec::new();
        for (event, id, waited) in [
            ("egressAcceptRetry", 0, false), ("egressResourceWait", 0, true),
            ("egressResourceWait", 0x8000_0000, true), ("egressConnectionError", 0x8000_0001, false),
            ("egressResourceWait", 0x8000_0002, true),
        ] {
            let frame = Frame::read(&mut input).unwrap().unwrap();
            assert_eq!((frame.channel, frame.id), (0, id));
            assert_eq!(serde_json::from_slice::<Value>(&frame.bytes).unwrap()["event"], event);
            if waited { expected_waits.push(bytes.len() - input.len()); }
        }
        assert!(input.is_empty());
        assert_eq!(waits, expected_waits);
    }

    #[test]
    fn completed_job_errors_keep_the_original_command_id() {
        let out = Arc::new(Mutex::new(Vec::new()));
        let mut agent = Agent::with_skills(Path::new("."), Path::new("."), Path::new("."), out.clone()).unwrap();
        let failed = thread::spawn(|| Err(io::Error::other("old command failed")));
        while !failed.is_finished() { thread::yield_now(); }
        agent.jobs.push(Job { id: 17, cdp: false, thread: failed });
        agent.control(18, br#"{"op":"exec","cmd":["/bin/echo","ok"],"cwd":"/","env":{}}"#).unwrap();
        agent.join_commands();
        let bytes = out.lock().unwrap();
        let mut input = &bytes[..];
        let first = Frame::read(&mut input).unwrap().unwrap();
        assert_eq!(first.id, 17);
        assert_eq!(serde_json::from_slice::<Value>(&first.bytes).unwrap()["error"], "old command failed");
    }

    #[test]
    fn reattachment_waits_for_cdp_children_and_preserves_background_commands() {
        let out = Arc::new(Mutex::new(Vec::new()));
        let mut agent = Agent::with_skills(Path::new("."), Path::new("."), Path::new("."), out.clone()).unwrap();
        agent.control(1, br#"{"op":"attach"}"#).unwrap();
        let (reader, unused) = UnixStream::pair().unwrap();
        drop(unused);
        let (writer, unused) = UnixStream::pair().unwrap();
        drop(unused);
        let mut browser = Command::new("/bin/sleep");
        browser.arg("60");
        agent.launch(2, browser, false, Some((reader, writer))).unwrap();
        agent.control(3, br#"{"op":"exec","cmd":["/bin/cat"],"cwd":"/","env":{},"stdin":true}"#).unwrap();
        agent.control(4, br#"{"op":"attach"}"#).unwrap();
        let browser_running = agent.processes.lock().unwrap().contains_key(&2);
        if browser_running { agent.control(2, br#"{"op":"terminate"}"#).unwrap(); }
        agent.control(3, br#"{"op":"closeStdin"}"#).unwrap();
        agent.join_commands();
        let bytes = out.lock().unwrap();
        let mut input = &bytes[..];
        let mut events = Vec::new();
        while let Some(frame) = Frame::read(&mut input).unwrap() {
            if frame.channel == 0 { events.push((frame.id, serde_json::from_slice::<Value>(&frame.bytes).unwrap())); }
        }
        assert!(!browser_running);
        let exited = events.iter().position(|(id, message)| *id == 2 && message.get("exit").is_some()).unwrap();
        let attached = events.iter().position(|(id, message)| *id == 4 && message.get("result").is_some()).unwrap();
        assert!(exited < attached);
        assert!(events.contains(&(3, json!({"exit":0}))));
    }

    #[test]
    fn output_credit_is_scoped_to_its_channel_and_connection() {
        let mut agent = Agent::with_skills(Path::new("."), Path::new("."), Path::new("."), Arc::new(Mutex::new(Vec::new()))).unwrap();
        agent.control(1, br#"{"op":"attach"}"#).unwrap();
        let first = agent.flow.lock().unwrap().register(2, 1).unwrap();
        let second = agent.flow.lock().unwrap().register(2, 2).unwrap();
        agent.control(2, br#"{"op":"consumed","channel":2}"#).unwrap();
        assert!(first.try_recv().is_err());
        second.try_recv().unwrap();
        assert!(agent.control(2, br#"{"op":"consumed","channel":3}"#).is_err());
        agent.control(3, br#"{"op":"attach"}"#).unwrap();
        assert_eq!(first.recv(), Err(mpsc::RecvError));
    }
}
