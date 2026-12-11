use envd::{agent::Agent, frames::{Frame, Waiting}};
use std::{fs::File, io::{self, BufReader, BufWriter}, net::TcpListener, os::fd::{AsFd, BorrowedFd}, path::Path, sync::{Arc, Mutex}};

#[cfg(target_os = "linux")]
fn supervise() -> io::Result<()> {
    use std::process::Command;
    // PID 1 owns adopted descendants. The agent handles its own direct children.
    let agent = Command::new("/usr/local/bin/envd").spawn()?.id() as i32;
    loop {
        let mut status = 0;
        let pid = unsafe { libc::waitpid(-1, &mut status, 0) };
        if pid < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted { continue; }
            return Err(err);
        }
        if pid == agent {
            if libc::WIFEXITED(status) { std::process::exit(libc::WEXITSTATUS(status)); }
            std::process::exit(128 + libc::WTERMSIG(status));
        }
    }
}

fn main() -> io::Result<()> {
    #[cfg(target_os = "linux")]
    {
        if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0) } < 0 { return Err(io::Error::last_os_error()); }
        if std::process::id() == 1 { return supervise(); }
    }
    // stdin and stdout are one socket of envctl's, which gVisor imports for stdin first and makes
    // non-blocking on the host as it does; it then reads stdout's flags from that same file
    // description, so envd's stdout is non-blocking (`pkg/sentry/fdimport`, `fsimpl/host` `NewFD`).
    // Frames are read and written through `Waiting`, and never through std's stdin and stdout.
    let descriptor = |fd: BorrowedFd<'_>| fd.try_clone_to_owned().map(File::from);
    let out = Arc::new(Mutex::new(BufWriter::new(Waiting(descriptor(io::stdout().as_fd())?))));
    let mut agent = Agent::with_skills(Path::new("/workspace"), Path::new("/home/abu"), Path::new("/opt/abu-skills"), out.clone())?;
    agent.listen_egress(TcpListener::bind(("127.0.0.1", 3128))?);
    let mut input = BufReader::new(Waiting(descriptor(io::stdin().as_fd())?));
    while let Some(frame) = Frame::read(&mut input)? {
        let id = frame.id;
        if let Err(error) = agent.receive(frame) {
            let bytes = serde_json::to_vec(&serde_json::json!({"error":error.to_string()}))?;
            Frame::send(&mut *out.lock().unwrap(), 0, id, &bytes)?;
        }
    }
    Ok(())
}
