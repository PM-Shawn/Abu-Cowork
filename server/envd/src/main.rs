use envd::{agent::Agent, frames::Frame, stream::Stream};
use std::{io::{self, BufReader, BufWriter}, net::TcpListener, os::fd::AsFd, sync::{Arc, Mutex}};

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
    }
    let mut args = std::env::args_os().skip(1);
    match (args.next(), args.next()) {
        (None, _) => {}
        (Some(arg), None) if arg == "own-root" => return envd::root::own_root(),
        _ => return Err(io::Error::other("Unexpected arguments")),
    }
    #[cfg(target_os = "linux")]
    if std::process::id() == 1 { return supervise(); }
    // Frames go through Stream, which waits out EAGAIN, so no frame is cut short or interleaved.
    let out = Arc::new(Mutex::new(BufWriter::new(Stream::new(io::stdout().as_fd().try_clone_to_owned()?))));
    #[cfg(target_os = "linux")]
    let mut agent = Agent::installed(out.clone())?;
    #[cfg(not(target_os = "linux"))]
    use std::path::Path;
    #[cfg(not(target_os = "linux"))]
    let mut agent = Agent::with_skills(Path::new("/workspace"), Path::new("/home/abu"), Path::new("/opt/abu-skills"), out.clone())?;
    agent.listen_egress(TcpListener::bind(("127.0.0.1", 3128))?);
    let mut input = BufReader::new(Stream::new(io::stdin().as_fd().try_clone_to_owned()?));
    while let Some(frame) = Frame::read(&mut input)? {
        let id = frame.id;
        if let Err(error) = agent.receive(frame) {
            let bytes = serde_json::to_vec(&serde_json::json!({"error":error.to_string()}))?;
            Frame::send(&mut *out.lock().unwrap(), 0, id, &bytes)?;
        }
    }
    Ok(())
}
