use napi_derive::napi;

/// The process on the other end of a Unix domain socket, as the kernel reports it.
#[napi(object)]
pub struct PeerCredentials {
    pub uid: u32,
    pub gid: u32,
    /// Primary and supplementary groups of the peer's user account.
    pub groups: Vec<u32>,
}

#[cfg(target_os = "linux")]
fn peer_ids(fd: i32) -> napi::Result<(u32, u32)> {
    let mut credentials = libc::ucred { pid: 0, uid: 0, gid: 0 };
    let mut length = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: `credentials` and `length` are valid for writes of the sizes passed.
    let status = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut credentials as *mut libc::ucred).cast(),
            &mut length,
        )
    };
    if status != 0 {
        return Err(crate::error(format!("SO_PEERCRED failed: {}", std::io::Error::last_os_error())));
    }
    Ok((credentials.uid, credentials.gid))
}

#[cfg(target_os = "macos")]
fn peer_ids(fd: i32) -> napi::Result<(u32, u32)> {
    let (mut uid, mut gid) = (0, 0);
    // SAFETY: both out pointers are valid for writes.
    if unsafe { libc::getpeereid(fd, &mut uid, &mut gid) } != 0 {
        return Err(crate::error(format!("getpeereid failed: {}", std::io::Error::last_os_error())));
    }
    Ok((uid, gid))
}

// getgrouplist fills `int` entries on macOS and `gid_t` entries elsewhere.
#[cfg(target_os = "macos")]
type GroupId = libc::c_int;
#[cfg(target_os = "macos")]
fn group_id(group: GroupId) -> u32 {
    group as u32
}
#[cfg(all(unix, not(target_os = "macos")))]
type GroupId = libc::gid_t;
#[cfg(all(unix, not(target_os = "macos")))]
fn group_id(group: GroupId) -> u32 {
    group
}

#[cfg(unix)]
fn account_groups(uid: u32, gid: u32) -> napi::Result<Vec<u32>> {
    use std::ffi::CStr;

    let mut buffer = vec![0 as libc::c_char; 16 * 1024];
    // SAFETY: `passwd` is plain data that getpwuid_r fills in.
    let mut entry: libc::passwd = unsafe { std::mem::zeroed() };
    let mut found: *mut libc::passwd = std::ptr::null_mut();
    // SAFETY: every pointer refers to storage that lives for the call.
    let status = unsafe { libc::getpwuid_r(uid, &mut entry, buffer.as_mut_ptr(), buffer.len(), &mut found) };
    if status != 0 {
        return Err(crate::error(format!("getpwuid_r failed: {}", std::io::Error::from_raw_os_error(status))));
    }
    if found.is_null() {
        // A process may run under a uid with no account; it is then only in its own group.
        return Ok(vec![gid]);
    }
    // SAFETY: getpwuid_r succeeded, so `pw_name` points to a NUL-terminated name in `buffer`.
    let name = unsafe { CStr::from_ptr(entry.pw_name) };

    let mut capacity: libc::c_int = 64;
    loop {
        let mut groups: Vec<GroupId> = vec![0; capacity as usize];
        let mut count = capacity;
        // SAFETY: `groups` holds `count` entries; getgrouplist writes at most that many and
        // reports the number it needs in `count`.
        let status = unsafe { libc::getgrouplist(name.as_ptr(), gid as GroupId, groups.as_mut_ptr(), &mut count) };
        if status >= 0 {
            groups.truncate(count as usize);
            return Ok(groups.into_iter().map(group_id).collect());
        }
        capacity = if count > capacity { count } else { capacity * 2 };
        if capacity > 65_536 {
            return Err(crate::error("getgrouplist returned too many groups"));
        }
    }
}

/// Reports who is connected to the Unix domain socket `fd`, for the server's admin socket.
#[cfg(unix)]
#[napi]
pub fn peer_credentials(fd: i32) -> napi::Result<PeerCredentials> {
    let (uid, gid) = peer_ids(fd)?;
    let groups = account_groups(uid, gid)?;
    Ok(PeerCredentials { uid, gid, groups })
}

#[cfg(not(unix))]
#[napi]
pub fn peer_credentials(_fd: i32) -> napi::Result<PeerCredentials> {
    Err(crate::error("Peer credentials are only available on Unix domain sockets"))
}
