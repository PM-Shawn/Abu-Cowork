mod relay;
mod runtime;

use abu_envctl::{EnvLocks, Id, Request};
#[cfg(target_os = "linux")]
use abu_envctl::group_allowed;
use serde_json::{Value, json};
use std::{fs, io::{self, BufReader, Write}, os::unix::{fs::{FileTypeExt, MetadataExt, PermissionsExt}, net::{UnixListener, UnixStream}}, path::Path, sync::Arc, thread, time::Duration};

// Each connection accepts one JSON line and returns a u32be-prefixed reply.
// Following a successful exec reply it carries bidirectional envd frames.
fn reply(peer: &mut UnixStream, value: Value) -> io::Result<()> {
    let bytes = serde_json::to_vec(&value)?;
    peer.write_all(&(bytes.len() as u32).to_be_bytes())?;
    peer.write_all(&bytes)
}

/// Checks that the peer is in the abu group and returns its user ID.
#[cfg(target_os = "linux")]
fn authorize(peer: &UnixStream, group: u32) -> io::Result<u32> {
    use std::{mem, os::fd::AsRawFd};
    let mut cred = mem::MaybeUninit::<libc::ucred>::uninit();
    let mut size = mem::size_of::<libc::ucred>() as libc::socklen_t;
    if unsafe { libc::getsockopt(peer.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED, cred.as_mut_ptr().cast(), &mut size) } < 0 {
        return Err(io::Error::last_os_error());
    }
    if size as usize != mem::size_of::<libc::ucred>() { return Err(io::Error::other("Invalid peer credentials")); }
    let cred = unsafe { cred.assume_init() };
    let primary = cred.gid;
    if group_allowed(group, primary, &[]) { return Ok(cred.uid); }
    let mut groups = vec![0u32; 65536];
    let mut size = (groups.len() * size_of::<u32>()) as libc::socklen_t;
    if unsafe { libc::getsockopt(peer.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERGROUPS, groups.as_mut_ptr().cast(), &mut size) } < 0 {
        return Err(io::Error::last_os_error());
    }
    groups.truncate(size as usize / size_of::<u32>());
    if !group_allowed(group, primary, &groups) { return Err(io::Error::new(io::ErrorKind::PermissionDenied, "Peer is outside the abu group")); }
    Ok(cred.uid)
}

#[cfg(not(target_os = "linux"))]
fn authorize(_: &UnixStream, _: u32) -> io::Result<u32> {
    Err(io::Error::new(io::ErrorKind::Unsupported, "envctl requires Linux peer credentials"))
}

/// Serves one request. Requests for one environment wait for each other; requests for other
/// environments go on meanwhile, whatever runsc call or walk one of them waits for.
fn respond(request: Request, runtime: &runtime::Runtime, locks: &EnvLocks, peer_uid: u32, group: u32) -> io::Result<runtime::Reply> {
    let _environment = request.env_id().map(|id| locks.lock(id));
    match request {
        Request::Usage { env_id, workspace } => runtime::usage(env_id, workspace),
        Request::GrantAccess { env_id, workspace } => runtime::grant(env_id, workspace, group),
        Request::AdoptRestored { workspace } => runtime::adopt(workspace, peer_uid, group),
        Request::AddWorkspaceBytes { env_id, bytes } => runtime::add_workspace_bytes(env_id, bytes, peer_uid),
        request => runtime.dispatch(request),
    }
}

/// Serves one connection. A failure names the environment of the request when it has one.
fn serve(peer: UnixStream, group: u32, runtime: &runtime::Runtime, locks: &EnvLocks) -> Result<(), (Option<Id>, io::Error)> {
    let peer_uid = authorize(&peer, group).map_err(|error| (None, error))?;
    serve_request(peer, peer_uid, group, runtime, locks)
}

/// Reads the request of an authorized peer and answers it.
fn serve_request(mut peer: UnixStream, peer_uid: u32, group: u32, runtime: &runtime::Runtime, locks: &EnvLocks) -> Result<(), (Option<Id>, io::Error)> {
    peer.set_read_timeout(Some(Duration::from_secs(5))).map_err(|error| (None, error))?;
    let request = abu_envctl::read_request(BufReader::with_capacity(1, &mut peer));
    let env = request.as_ref().ok().and_then(Request::env_id).cloned();
    let outcome = request.and_then(|request| respond(request, runtime, locks, peer_uid, group));
    answer(peer, outcome).map_err(|error| (env, error))
}

/// The log line of a connection that failed, with the environment of its request when it has one.
fn request_failure(env: Option<&Id>, error: &io::Error) -> String {
    match env {
        Some(id) => format!("Environment {} request: {error}", id.get()),
        None => format!("Environment request: {error}"),
    }
}

fn answer(mut peer: UnixStream, outcome: io::Result<runtime::Reply>) -> io::Result<()> {
    match outcome {
        Ok(runtime::Reply::Attach(relay)) => { peer.set_read_timeout(None)?; relay.attach(peer) }
        Ok(runtime::Reply::Done) => reply(&mut peer, json!({"ok":true})),
        Ok(runtime::Reply::MissingLayer) => reply(&mut peer, json!({"error":"missingLayer", "retryable":false})),
        Ok(runtime::Reply::Status(status)) => {
            let mut response = serde_json::to_value(status)?;
            response["ok"] = json!(true);
            reply(&mut peer, response)
        }
        Ok(runtime::Reply::Memory(state)) => {
            let mut value = serde_json::to_value(state)?;
            value["ok"] = true.into();
            reply(&mut peer, value)
        }
        Ok(runtime::Reply::Usage { bytes, includes_workspace, initial_workspace_bytes, project_quota }) => reply(&mut peer,
            json!({"ok":true,"bytes":bytes,"includesWorkspace":includes_workspace,"initialWorkspaceBytes":initial_workspace_bytes,"projectQuota":project_quota})),
        // Only a tree a task changed while it was read is worth another attempt.
        Err(error) => reply(&mut peer, json!({"error":error.to_string(),"retryable":abu_envctl::retryable(&error)})),
    }
}

fn main() -> io::Result<()> {
    let mut args = std::env::args_os().skip(1);
    if let Some(arg) = args.next() {
        if arg != "--protocol-version" || args.next().is_some() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "Usage: abu-envctl [--protocol-version]"));
        }
        let protocol: Value = serde_json::from_str(include_str!("../protocol.json"))?;
        let version = protocol["version"].as_u64().ok_or_else(|| io::Error::other("Invalid envctl protocol version"))?;
        println!("{version}");
        return Ok(());
    }
    if !cfg!(target_os = "linux") { return Err(io::Error::other("abu-envctl requires Linux")); }
    let group = unsafe { libc::getgrnam(c"abu".as_ptr()) };
    if group.is_null() || unsafe { libc::geteuid() != 0 || libc::getegid() != (*group).gr_gid } { return Err(io::Error::other("Expected root:abu service identity")); }
    let group = unsafe { (*group).gr_gid };
    runtime::prepare_service()?;
    let parent = Path::new("/run/abu");
    let meta = fs::symlink_metadata(parent)?;
    if !meta.is_dir() || meta.uid() != 0 || meta.gid() != group { return Err(io::Error::other("Invalid socket directory owner")); }
    fs::set_permissions(parent, fs::Permissions::from_mode(0o750))?;
    let path = parent.join("envctl.sock");
    if path.try_exists()? {
        let meta = fs::symlink_metadata(&path)?;
        if !meta.file_type().is_socket() || meta.uid() != 0 { return Err(io::Error::other("Unexpected socket entry")); }
        fs::remove_file(&path)?;
    }
    let listener = UnixListener::bind(&path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o660))?;
    fs::set_permissions(parent, fs::Permissions::from_mode(0o1770))?;
    let runtime = Arc::new(runtime::Runtime::new(runtime::Host::installed()));
    let locks = Arc::new(EnvLocks::default());
    for peer in listener.incoming() {
        let peer = peer?;
        let (runtime, locks) = (runtime.clone(), locks.clone());
        thread::spawn(move || {
            if let Err((env, error)) = serve(peer, group, &runtime, &locks) { eprintln!("{}", request_failure(env.as_ref(), &error)); }
        });
    }
    Ok(())
}

#[cfg(test)]
mod lock_tests {
    use super::*;
    use std::{os::unix::fs::PermissionsExt, sync::{Mutex, Once, atomic::{AtomicBool, Ordering}, mpsc}};

    /// A stand-in for runsc: `start` of the environment `hang` never returns, every other call returns at once.
    fn hanging_runsc(dir: &Path) -> std::path::PathBuf {
        let path = dir.join("runsc");
        fs::write(&path, "#!/bin/sh -e\nfor last; do :; done\nif [ \"$last\" = hang ]; then echo $$ > \"$0.pid\"; : > \"$0.ready\"; exec sleep 600; fi\nexit 0\n").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    // Linux check W15 item 10: a runsc call of one environment that never returns ends at its time
    // limit, and requests for other environments are served meanwhile.
    #[test]
    fn a_runsc_call_that_never_returns_ends_at_its_limit_and_holds_up_no_other_environment() {
        let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
        fs::create_dir_all(&scratch).unwrap();
        let dir = tempfile::tempdir_in(scratch).unwrap();
        let limit = Duration::from_secs(2);
        let watchdog = Duration::from_secs(30);
        let (ready, started) = mpsc::channel();
        let marker = dir.path().join("runsc.ready");
        let notified = Once::new();
        let expired = Arc::new(AtomicBool::new(false));
        let clock = expired.clone();
        let host = runtime::Host {
            runsc: hanging_runsc(dir.path()), cgroup: dir.path().join("cgroup"), limit, log: Arc::new(Mutex::new(io::sink())),
            elapsed: Box::new(move |_| {
                if !notified.is_completed() && marker.try_exists().unwrap() { notified.call_once(|| ready.send(()).unwrap()); }
                if clock.load(Ordering::Acquire) { limit } else { limit - Duration::from_nanos(1) }
            }),
        };
        let (runtime, locks) = (Arc::new(runtime::Runtime::new(host)), Arc::new(EnvLocks::default()));
        let start = |id: &str| serde_json::from_str::<Request>(&format!(r#"{{"op":"start","envId":"{id}"}}"#)).unwrap();
        let (sent, hung) = mpsc::channel();
        let waiting = {
            let (runtime, locks, request) = (runtime.clone(), locks.clone(), start("hang"));
            thread::spawn(move || sent.send(respond(request, &runtime, &locks, 1000, 1000).map(|_| ())).unwrap())
        };
        // Keep the call just inside its limit until both other requests have returned.
        let (done, other) = mpsc::channel();
        let serving = thread::spawn(move || {
            started.recv_timeout(watchdog).unwrap();
            respond(start("other"), &runtime, &locks, 1000, 1000).unwrap();
            let memory = serde_json::from_str::<Request>(r#"{"op":"memoryCurrent","envId":"missing"}"#).unwrap();
            assert!(respond(memory, &runtime, &locks, 1000, 1000).is_err());
            done.send(()).unwrap();
        });
        let served = other.recv_timeout(watchdog);
        let pending = hung.try_recv();
        expired.store(true, Ordering::Release);
        served.unwrap();
        serving.join().unwrap();
        assert!(matches!(pending, Err(mpsc::TryRecvError::Empty)), "{pending:?}");
        let error = hung.recv_timeout(watchdog).unwrap().unwrap_err();
        waiting.join().unwrap();
        assert!(runtime::timed_out(&error), "{error}");
        // The runsc process was ended.
        let pid: i32 = fs::read_to_string(dir.path().join("runsc.pid")).unwrap().trim().parse().unwrap();
        assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
        assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
    }
}

#[cfg(test)]
mod environment_lock_tests {
    use super::*;
    use std::sync::mpsc;

    // Linux check W15 round 8 item 7: a usage or grant request for an environment runs after the
    // request that holds the environment, a delete for one, and never alongside it.
    #[test]
    fn usage_and_grant_for_an_environment_wait_for_the_request_that_holds_it() {
        let runtime = Arc::new(runtime::Runtime::new(runtime::Host::installed()));
        let locks = Arc::new(EnvLocks::default());
        let held: abu_envctl::Id = serde_json::from_str("\"held\"").unwrap();
        for op in ["usage", "grantAccess"] {
            let delete = locks.lock(&held);
            let (sent, answered) = mpsc::channel();
            let waiting = {
                let (runtime, locks) = (runtime.clone(), locks.clone());
                let request = serde_json::from_str::<Request>(&format!(r#"{{"op":"{op}","envId":"held"}}"#)).unwrap();
                thread::spawn(move || sent.send(respond(request, &runtime, &locks, 1000, 1000).map(|_| ()).map_err(|error| error.to_string())).unwrap())
            };
            assert!(answered.recv_timeout(Duration::from_millis(300)).is_err(), "{op} ran while the environment was held");
            drop(delete);
            // The request runs once the environment is free; this host has no environment to read.
            assert!(answered.recv_timeout(Duration::from_secs(10)).unwrap().is_err());
            waiting.join().unwrap();
        }
    }
}

#[cfg(test)]
mod request_log_tests {
    use super::*;

    // Linux check W15 round 11 item 8: a peer that leaves before its answer is written fails the
    // request, and the log line names the environment of the request.
    #[test]
    fn names_the_environment_of_a_request_whose_peer_left() {
        let runtime = runtime::Runtime::new(runtime::Host::installed());
        let locks = EnvLocks::default();
        let held: Id = serde_json::from_str("\"left\"").unwrap();
        thread::scope(|scope| {
            // The environment is held, so the request waits once it was read; its peer leaves meanwhile.
            let holder = locks.lock(&held);
            let (mut client, peer) = UnixStream::pair().unwrap();
            let served = scope.spawn(|| serve_request(peer, 1000, 1000, &runtime, &locks));
            client.write_all(b"{\"op\":\"memoryCurrent\",\"envId\":\"left\"}\n").unwrap();
            thread::sleep(Duration::from_millis(300));
            drop(client);
            drop(holder);
            let (env, error) = served.join().unwrap().unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::BrokenPipe, "{error}");
            assert_eq!(request_failure(env.as_ref(), &error), format!("Environment left request: {error}"));

            // A peer that leaves in the middle of its request names no environment.
            let (mut client, peer) = UnixStream::pair().unwrap();
            let served = scope.spawn(|| serve_request(peer, 1000, 1000, &runtime, &locks));
            client.write_all(b"{\"op\":").unwrap();
            thread::sleep(Duration::from_millis(300));
            drop(client);
            let (env, error) = served.join().unwrap().unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::BrokenPipe, "{error}");
            assert_eq!(request_failure(env.as_ref(), &error), format!("Environment request: {error}"));
        });
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    #[test]
    fn checks_kernel_peer_credentials() {
        let (peer, _client) = UnixStream::pair().unwrap();
        assert!(authorize(&peer, unsafe { libc::getegid() }).is_ok());
        assert!(authorize(&peer, u32::MAX).is_err());
    }
}
