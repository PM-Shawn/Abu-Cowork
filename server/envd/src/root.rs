use std::{ffi::{CStr, OsStr}, io, os::unix::{ffi::OsStrExt, fs::MetadataExt}, path::Path};

pub const TASK_UID: u32 = 1000;
pub const TASK_GID: u32 = 1000;

/// Gives `/` to the task user. Docker creates the root directory of a container itself, owned by
/// root; the Docker driver runs `envd own-root` as root once after each start, before any task
/// command. It changes `/` and nothing else, and fails unless `/` then belongs to the task user.
pub fn own_root() -> io::Result<()> {
    own(c"/", TASK_UID, TASK_GID)
}

fn own(path: &CStr, uid: u32, gid: u32) -> io::Result<()> {
    if unsafe { libc::lchown(path.as_ptr(), uid, gid) } != 0 { return Err(io::Error::last_os_error()); }
    check_owner(Path::new(OsStr::from_bytes(path.to_bytes())), uid, gid)
}

fn check_owner(path: &Path, uid: u32, gid: u32) -> io::Result<()> {
    let meta = std::fs::symlink_metadata(path)?;
    if meta.uid() != uid || meta.gid() != gid {
        return Err(io::Error::other(format!("{} belongs to {}:{}", path.display(), meta.uid(), meta.gid())));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::CString;

    #[test]
    fn owns_a_directory_and_reads_the_owner_back() {
        let dir = tempfile::tempdir().unwrap();
        let meta = std::fs::metadata(dir.path()).unwrap();
        let path = CString::new(dir.path().as_os_str().as_bytes()).unwrap();
        own(&path, meta.uid(), meta.gid()).unwrap();
    }

    #[test]
    fn refuses_an_owner_other_than_the_one_requested() {
        let dir = tempfile::tempdir().unwrap();
        let meta = std::fs::metadata(dir.path()).unwrap();
        let error = check_owner(dir.path(), meta.uid() + 1, meta.gid()).unwrap_err();
        assert!(error.to_string().contains(&format!("belongs to {}:{}", meta.uid(), meta.gid())));
    }

    #[test]
    fn changes_a_link_itself_and_reports_a_missing_path() {
        let dir = tempfile::tempdir().unwrap();
        let meta = std::fs::metadata(dir.path()).unwrap();
        std::os::unix::fs::symlink("/nonexistent-target", dir.path().join("link")).unwrap();
        let link = CString::new(dir.path().join("link").as_os_str().as_bytes()).unwrap();
        own(&link, meta.uid(), meta.gid()).unwrap();
        let missing = CString::new(dir.path().join("missing").as_os_str().as_bytes()).unwrap();
        assert_eq!(own(&missing, meta.uid(), meta.gid()).unwrap_err().kind(), io::ErrorKind::NotFound);
    }
}
