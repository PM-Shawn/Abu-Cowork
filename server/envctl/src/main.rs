mod relay;
mod runtime;

use abu_envctl::Request;
#[cfg(target_os = "linux")]
use abu_envctl::group_allowed;
use serde_json::{Value, json};
use std::{fs, io::{self, BufReader, Write}, os::unix::{fs::{FileTypeExt, MetadataExt, PermissionsExt}, net::{UnixListener, UnixStream}}, path::Path, sync::{Arc, Mutex}, thread, time::Duration};

// Each connection accepts one JSON line and returns a u32be-prefixed reply.
// Following a successful exec reply it carries bidirectional envd frames.
fn reply(peer: &mut UnixStream, value: Value) -> io::Result<()> {
    let bytes = serde_json::to_vec(&value)?;
    peer.write_all(&(bytes.len() as u32).to_be_bytes())?;
    peer.write_all(&bytes)
}

#[cfg(target_os = "linux")]
fn authorize(peer: &UnixStream, group: u32) -> io::Result<()> {
    use std::{mem, os::fd::AsRawFd};
    let mut cred = mem::MaybeUninit::<libc::ucred>::uninit();
    let mut size = mem::size_of::<libc::ucred>() as libc::socklen_t;
    if unsafe { libc::getsockopt(peer.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED, cred.as_mut_ptr().cast(), &mut size) } < 0 {
        return Err(io::Error::last_os_error());
    }
    if size as usize != mem::size_of::<libc::ucred>() { return Err(io::Error::other("Invalid peer credentials")); }
    let primary = unsafe { cred.assume_init() }.gid;
    if group_allowed(group, primary, &[]) { return Ok(()); }
    let mut groups = vec![0u32; 65536];
    let mut size = (groups.len() * size_of::<u32>()) as libc::socklen_t;
    if unsafe { libc::getsockopt(peer.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERGROUPS, groups.as_mut_ptr().cast(), &mut size) } < 0 {
        return Err(io::Error::last_os_error());
    }
    groups.truncate(size as usize / size_of::<u32>());
    if !group_allowed(group, primary, &groups) { return Err(io::Error::new(io::ErrorKind::PermissionDenied, "Peer is outside the abu group")); }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn authorize(_: &UnixStream, _: u32) -> io::Result<()> {
    Err(io::Error::new(io::ErrorKind::Unsupported, "envctl requires Linux peer credentials"))
}

fn serve(mut peer: UnixStream, group: u32, runtime: Arc<Mutex<runtime::Runtime>>) -> io::Result<()> {
    authorize(&peer, group)?;
    peer.set_read_timeout(Some(Duration::from_secs(5)))?;
    let outcome = (|| -> io::Result<_> {
        match abu_envctl::read_request(BufReader::with_capacity(1, &mut peer))? {
            Request::Usage { env_id, workspace } => runtime::usage(env_id, workspace),
            Request::GrantAccess { env_id, workspace } => runtime::grant(env_id, workspace),
            request => runtime.lock().unwrap().dispatch(request),
        }
    })();
    match outcome {
        Ok(runtime::Reply::Attach(relay)) => { peer.set_read_timeout(None)?; relay.attach(peer) }
        Ok(runtime::Reply::Done) => reply(&mut peer, json!({"ok":true})),
        Ok(runtime::Reply::Bytes(bytes)) => reply(&mut peer, json!({"ok":true,"bytes":bytes})),
        Ok(runtime::Reply::Usage { bytes, includes_workspace }) => reply(&mut peer, json!({"ok":true,"bytes":bytes,"includesWorkspace":includes_workspace})),
        // A tree a task changed while it was read is worth another attempt.
        Err(error) => reply(&mut peer, json!({"error":error.to_string(),"retryable":abu_envctl::changed_entry(&error)})),
    }
}

fn main() -> io::Result<()> {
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
    let runtime = Arc::new(Mutex::new(runtime::Runtime::default()));
    for peer in listener.incoming() {
        let peer = peer?;
        let runtime = runtime.clone();
        thread::spawn(move || {
            if let Err(error) = serve(peer, group, runtime) { eprintln!("Environment request: {error}"); }
        });
    }
    Ok(())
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
