use rustix::fs::{self, AtFlags, Dir, FileType, Mode, OFlags};
use rustix::io::Errno;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path};
use std::sync::atomic::{AtomicU64, Ordering};

pub const MAX_READ: u64 = 64 << 20;
static NEXT_WRITE: AtomicU64 = AtomicU64::new(0);
const DIRECTORY: OFlags = OFlags::RDONLY.union(OFlags::DIRECTORY).union(OFlags::NOFOLLOW).union(OFlags::CLOEXEC);
const READ: OFlags = OFlags::RDONLY.union(OFlags::NONBLOCK).union(OFlags::NOFOLLOW).union(OFlags::CLOEXEC);

pub struct FileRoot(File);

pub struct ReadHandle<'a> {
    root: &'a FileRoot,
    path: &'a str,
    file: File,
}

impl ReadHandle<'_> {
    fn check(&self) -> io::Result<()> {
        let info = self.file.metadata()?;
        let (dir, name) = self.root.parent(self.path)?;
        let current = fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW)?;
        if !info.is_file() || info.nlink() != 1 || info.len() > MAX_READ || !same_file(&current, &info) {
            return Err(denied());
        }
        Ok(())
    }

    pub fn read(self) -> io::Result<Vec<u8>> {
        self.check()?;
        let mut bytes = Vec::new();
        (&self.file).take(MAX_READ + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_READ { return Err(denied()); }
        self.check()?;
        Ok(bytes)
    }
}

#[derive(Serialize)]
pub struct Entry {
    pub name: String,
    pub kind: &'static str,
}

fn denied() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, "Invalid file operation")
}

impl FileRoot {
    pub fn open(path: &Path) -> io::Result<Self> {
        Ok(Self(fs::open(path, DIRECTORY, Mode::empty())?.into()))
    }

    fn directory(&self, path: &Path) -> io::Result<File> {
        #[cfg(target_os = "linux")]
        {
            use rustix::fs::{openat2, ResolveFlags};
            let path = if path.as_os_str().is_empty() { Path::new(".") } else { path };
            if path.components().any(|c| !matches!(c, Component::Normal(_) | Component::CurDir)) {
                return Err(denied());
            }
            Ok(openat2(&self.0, path, DIRECTORY, Mode::empty(), ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS)?.into())
        }
        #[cfg(not(target_os = "linux"))]
        {
        let mut dir = self.0.try_clone()?;
        for component in path.components() {
            match component {
                Component::CurDir => continue,
                Component::Normal(name) => dir = fs::openat(dir, name, DIRECTORY, Mode::empty())?.into(),
                _ => return Err(denied()),
            }
        }
        Ok(dir)
        }
    }

    fn parent<'a>(&self, path: &'a str) -> io::Result<(File, &'a std::ffi::OsStr)> {
        let path = Path::new(path);
        Ok((self.directory(path.parent().ok_or_else(denied)?)?, path.file_name().ok_or_else(denied)?))
    }

    pub fn open_read<'a>(&'a self, path: &'a str) -> io::Result<ReadHandle<'a>> {
        let (dir, name) = self.parent(path)?;
        finish_interrupted_write(&dir, name)?;
        let file = File::from(fs::openat(&dir, name, READ, Mode::empty())?);
        let handle = ReadHandle { root: self, path, file };
        handle.check()?;
        Ok(handle)
    }

    pub fn read(&self, path: &str) -> io::Result<Vec<u8>> {
        self.open_read(path)?.read()
    }

    pub fn digest(&self, path: &str) -> io::Result<String> {
        Ok(format!("{:x}", Sha256::digest(self.read(path)?)))
    }

    fn target(dir: &File, name: &std::ffi::OsStr) -> io::Result<Option<File>> {
        finish_interrupted_write(dir, name)?;
        let stat = match fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(stat) => stat,
            Err(Errno::NOENT) => return Ok(None),
            Err(err) => return Err(err.into()),
        };
        let kind = FileType::from_raw_mode(stat.st_mode);
        if kind != FileType::Directory && !(kind == FileType::RegularFile && stat.st_nlink == 1) {
            return Err(denied());
        }
        let file = File::from(fs::openat(dir, name, READ, Mode::empty())?);
        let info = file.metadata()?;
        if !same_file(&stat, &info) || (info.is_file() && info.nlink() != 1) { return Err(denied()); }
        Ok(Some(file))
    }

    pub fn write(&self, path: &str, bytes: &[u8]) -> io::Result<()> {
        if bytes.len() as u64 > MAX_READ { return Err(denied()); }
        let (dir, name) = self.parent(path)?;
        let original = Self::target(&dir, name)?;
        if let Some(original) = &original && !original.metadata()?.is_file() { return Err(denied()); }
        let temp = format!(".abu-write-{}-{}", std::process::id(), NEXT_WRITE.fetch_add(1, Ordering::Relaxed));
        let flags = OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let mode = if original.is_some() { 0o600 } else { 0o644 };
        let mut file = File::from(fs::openat(&dir, temp.as_str(), flags, Mode::from_bits_truncate(mode))?);
        let guard = TempName { dir: &dir, name: &temp };
        file.write_all(bytes)?;
        if let Some(original) = &original {
            fs::fchmod(&file, Mode::from_bits_truncate((original.metadata()?.mode() & 0o7777) as _))?;
        }
        let metadata = file.metadata()?;
        let current = fs::statat(&dir, temp.as_str(), AtFlags::SYMLINK_NOFOLLOW)?;
        if metadata.nlink() != 1 || !same_file(&current, &metadata) {
            return Err(denied());
        }
        let (current_dir, _) = self.parent(path)?;
        if !same_directory(&dir, &current_dir)? { return Err(denied()); }
        replace_entry(&dir, temp.as_str(), &dir, name, original.as_ref())?;
        std::mem::forget(guard);
        let installed = fs::statat(current_dir, name, AtFlags::SYMLINK_NOFOLLOW)?;
        if !same_file(&installed, &metadata) || installed.st_nlink != 1 {
            return Err(denied());
        }
        Ok(())
    }

    pub fn list(&self, path: &str) -> io::Result<Vec<Entry>> {
        let dir = self.directory(Path::new(path))?;
        let mut result = Vec::new();
        for item in Dir::read_from(&dir)? {
            let item = item?;
            let name = item.file_name().to_str().map_err(|_| denied())?;
            if name == "." || name == ".." { continue; }
            let kind = match item.file_type() {
                FileType::RegularFile => "file",
                FileType::Directory => "directory",
                FileType::Symlink => "symlink",
                _ => "other",
            };
            if result.len() >= 10000 { return Err(io::Error::other("Directory entry limit exceeded")); }
            result.push(Entry { name: name.to_owned(), kind });
        }
        result.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(result)
    }

    pub fn mkdir(&self, path: &str) -> io::Result<()> {
        let mut dir = self.0.try_clone()?;
        let mut relative = std::path::PathBuf::new();
        for component in Path::new(path).components() {
            let Component::Normal(name) = component else { return Err(denied()); };
            if !same_directory(&dir, &self.directory(&relative)?)? { return Err(denied()); }
            match fs::mkdirat(&dir, name, Mode::from_bits_truncate(0o700)) {
                Ok(()) | Err(Errno::EXIST) => (),
                Err(error) => return Err(error.into()),
            }
            relative.push(name);
            let child = File::from(fs::openat(&dir, name, DIRECTORY, Mode::empty())?);
            if !same_directory(&child, &self.directory(&relative)?)? { return Err(denied()); }
            dir = child;
        }
        Ok(())
    }

    pub fn rename(&self, from: &str, to: &str) -> io::Result<()> {
        let (source, old) = self.parent(from)?;
        let (dest, new) = self.parent(to)?;
        let file = Self::target(&source, old)?.ok_or_else(denied)?;
        let previous = Self::target(&dest, new)?;
        replace_entry(&source, old, &dest, new, previous.as_ref())?;
        let installed = fs::statat(dest, new, AtFlags::SYMLINK_NOFOLLOW)?;
        let info = file.metadata()?;
        if !same_file(&installed, &info) || (info.is_file() && info.nlink() != 1) { return Err(denied()); }
        Ok(())
    }

    pub fn remove(&self, path: &str) -> io::Result<()> {
        let (dir, name) = self.parent(path)?;
        let target = Self::target(&dir, name)?.ok_or_else(denied)?;
        let flags = if target.metadata()?.is_dir() { AtFlags::REMOVEDIR } else { AtFlags::empty() };
        // The gVisor gofer mounts still count the name in the metadata of an open file it was removed from.
        Ok(fs::unlinkat(dir, name, flags)?)
    }
}

fn replace_entry(source: &File, old: impl AsRef<std::ffi::OsStr>, dest: &File, new: &std::ffi::OsStr, previous: Option<&File>) -> io::Result<()> {
    let Some(previous) = previous else { return create_entry(source, old.as_ref(), dest, new, KERNEL); };
    let stat = fs::statat(dest, new, AtFlags::SYMLINK_NOFOLLOW)?;
    let info = previous.metadata()?;
    if !same_file(&stat, &info) || (info.is_file() && info.nlink() != 1) { return Err(denied()); }
    Ok(fs::renameat(source, old.as_ref(), dest, new)?)
}

type BindName = fn(&File, &std::ffi::OsStr, &File, &std::ffi::OsStr) -> rustix::io::Result<()>;

// The two calls that give an entry a name only while the name is free.
#[derive(Clone, Copy)]
struct Calls { rename: BindName, link: BindName }
const KERNEL: Calls = Calls {
    rename: rename_noreplace,
    link: |source, old, dest, new| fs::linkat(source, old, dest, new, AtFlags::empty()),
};

fn rename_noreplace(source: &File, old: &std::ffi::OsStr, dest: &File, new: &std::ffi::OsStr) -> rustix::io::Result<()> {
    fs::renameat_with(source, old, dest, new, fs::RenameFlags::NOREPLACE)
}

// Moves a file or a directory to a name that must be free, in one step where the filesystem has
// renameat2(RENAME_NOREPLACE). The gVisor gofer mounts answer EINVAL to that flag; there, and on a
// kernel without the call, linkat(2) and mkdirat(2) bind the name, and both report EEXIST everywhere.
// The gofer mounts also answer EINVAL to linkat(2) for a file that had a second name and lost the
// first one, which is every new file `write` made there. An empty file reserves the name for it.
fn create_entry(source: &File, old: &std::ffi::OsStr, dest: &File, new: &std::ffi::OsStr, calls: Calls) -> io::Result<()> {
    let kind = FileType::from_raw_mode(fs::statat(source, old, AtFlags::SYMLINK_NOFOLLOW)?.st_mode);
    if !matches!(kind, FileType::RegularFile | FileType::Directory) { return Err(denied()); }
    match (calls.rename)(source, old, dest, new) {
        Err(Errno::INVAL | Errno::NOSYS) => (),
        result => return Ok(result?),
    }
    match kind {
        FileType::RegularFile => match (calls.link)(source, old, dest, new) {
            Ok(()) => Ok(fs::unlinkat(source, old, AtFlags::empty())?),
            Err(Errno::INVAL) => {
                let flags = OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC;
                let reserved = File::from(fs::openat(dest, new, flags, Mode::from_bits_truncate(0o600))?);
                if let Err(error) = replace_entry(source, old, dest, new, Some(&reserved)) {
                    let info = reserved.metadata()?;
                    if fs::statat(dest, new, AtFlags::SYMLINK_NOFOLLOW).is_ok_and(|stat| same_file(&stat, &info)) {
                        fs::unlinkat(dest, new, AtFlags::empty())?;
                    }
                    return Err(error);
                }
                Ok(())
            }
            Err(error) => Err(error.into()),
        },
        FileType::Directory => {
            // The new directory reserves the name. rename(2) moves a directory only onto an empty directory.
            fs::mkdirat(dest, new, Mode::from_bits_truncate(0o700))?;
            if let Err(error) = fs::renameat(source, old, dest, new) {
                fs::unlinkat(dest, new, AtFlags::REMOVEDIR)?;
                return Err(error.into());
            }
            Ok(())
        }
        _ => Err(denied()),
    }
}

// A write that stopped between linkat and unlinkat leaves the file under its final name and under
// its temporary name in the same directory. Removing the temporary name completes that write.
fn finish_interrupted_write(dir: &File, name: &std::ffi::OsStr) -> io::Result<()> {
    let linked = |stat: &fs::Stat| FileType::from_raw_mode(stat.st_mode) == FileType::RegularFile && stat.st_nlink == 2;
    let stat = match fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) if linked(&stat) => stat,
        Ok(_) | Err(Errno::NOENT) => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    for item in Dir::read_from(dir)? {
        let item = item?;
        let other = item.file_name();
        if !other.to_bytes().starts_with(b".abu-write-") || other.to_bytes() == name.as_encoded_bytes() { continue; }
        let candidate = fs::statat(dir, other, AtFlags::SYMLINK_NOFOLLOW)?;
        if linked(&candidate) && candidate.st_ino == stat.st_ino && candidate.st_dev == stat.st_dev {
            return Ok(fs::unlinkat(dir, other, AtFlags::empty())?);
        }
    }
    Ok(())
}

fn same_directory(first: &File, second: &File) -> io::Result<bool> {
    let a = first.metadata()?;
    let b = second.metadata()?;
    Ok(a.dev() == b.dev() && a.ino() == b.ino())
}

fn same_file(stat: &fs::Stat, info: &std::fs::Metadata) -> bool {
    #[cfg(target_os = "linux")]
    let device = stat.st_dev;
    #[cfg(not(target_os = "linux"))]
    let device = stat.st_dev as u64;
    stat.st_ino == info.ino() && device == info.dev()
}

struct TempName<'a> { dir: &'a File, name: &'a str }
impl Drop for TempName<'_> {
    fn drop(&mut self) { let _ = fs::unlinkat(self.dir, self.name, AtFlags::empty()); }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;
    use std::path::PathBuf;

    fn fixture() -> (tempfile::TempDir, File, PathBuf) {
        let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
        std::fs::create_dir_all(&scratch).unwrap();
        let fixture = tempfile::tempdir_in(scratch).unwrap();
        let dir = File::from(fs::open(fixture.path(), DIRECTORY, Mode::empty()).unwrap());
        let path = fixture.path().to_owned();
        (fixture, dir, path)
    }

    // The kernel's calls, the two answers of a filesystem that lacks RENAME_NOREPLACE, and a gVisor
    // gofer mount that refuses to link the file as well.
    fn strategies() -> [(&'static str, Calls); 4] {
        let refused: BindName = |_, _, _, _| Err(Errno::INVAL);
        [
            ("kernel", KERNEL),
            ("EINVAL", Calls { rename: refused, ..KERNEL }),
            ("ENOSYS", Calls { rename: |_, _, _, _| Err(Errno::NOSYS), ..KERNEL }),
            ("no link", Calls { rename: refused, link: refused }),
        ]
    }

    // The destination appears after the caller found the name free.
    #[test]
    fn a_new_file_name_never_replaces_an_entry_created_meanwhile() {
        for (strategy, calls) in strategies() {
            let (_fixture, dir, path) = fixture();
            std::fs::write(path.join("source"), b"moved").unwrap();
            std::fs::write(path.join("taken"), b"kept").unwrap();
            std::fs::create_dir(path.join("taken-dir")).unwrap();
            for taken in ["taken", "taken-dir"] {
                let error = create_entry(&dir, OsStr::new("source"), &dir, OsStr::new(taken), calls).unwrap_err();
                assert_eq!(error.kind(), io::ErrorKind::AlreadyExists, "{strategy} {taken}");
            }
            assert_eq!(std::fs::read(path.join("taken")).unwrap(), b"kept");
            assert_eq!(std::fs::metadata(path.join("source")).unwrap().nlink(), 1);
            create_entry(&dir, OsStr::new("source"), &dir, OsStr::new("free"), calls).unwrap();
            assert_eq!(std::fs::read(path.join("free")).unwrap(), b"moved", "{strategy}");
            assert_eq!(std::fs::metadata(path.join("free")).unwrap().nlink(), 1);
            assert!(std::fs::symlink_metadata(path.join("source")).is_err());
        }
    }

    #[test]
    fn a_new_directory_name_never_replaces_an_entry_created_meanwhile() {
        for (strategy, calls) in strategies() {
            let (_fixture, dir, path) = fixture();
            std::fs::create_dir(path.join("source")).unwrap();
            std::fs::write(path.join("source/inside"), b"moved").unwrap();
            std::fs::write(path.join("taken"), b"kept").unwrap();
            std::fs::create_dir(path.join("taken-dir")).unwrap();
            for taken in ["taken", "taken-dir"] {
                let error = create_entry(&dir, OsStr::new("source"), &dir, OsStr::new(taken), calls).unwrap_err();
                assert_eq!(error.kind(), io::ErrorKind::AlreadyExists, "{strategy} {taken}");
            }
            assert_eq!(std::fs::read(path.join("taken")).unwrap(), b"kept");
            assert!(std::fs::read_dir(path.join("taken-dir")).unwrap().next().is_none());
            create_entry(&dir, OsStr::new("source"), &dir, OsStr::new("free"), calls).unwrap();
            assert_eq!(std::fs::read(path.join("free/inside")).unwrap(), b"moved", "{strategy}");
            assert!(std::fs::symlink_metadata(path.join("source")).is_err());
        }
    }

    #[test]
    fn only_a_filesystem_without_noreplace_takes_the_link_path() {
        let (_fixture, dir, path) = fixture();
        std::fs::write(path.join("source"), b"kept").unwrap();
        let error = create_entry(&dir, OsStr::new("source"), &dir, OsStr::new("free"),
            Calls { rename: |_, _, _, _| Err(Errno::ACCESS), ..KERNEL }).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        assert!(std::fs::symlink_metadata(path.join("free")).is_err());
        assert_eq!(std::fs::read(path.join("source")).unwrap(), b"kept");
    }

    #[test]
    fn a_failed_file_move_releases_the_reserved_name() {
        let (_fixture, dir, path) = fixture();
        std::fs::write(path.join("source"), b"moved").unwrap();
        // The file leaves between the refused link and the rename.
        let calls = Calls {
            rename: |_, _, _, _| Err(Errno::INVAL),
            link: |source, old, _, _| { fs::unlinkat(source, old, AtFlags::empty())?; Err(Errno::INVAL) },
        };
        let error = create_entry(&dir, OsStr::new("source"), &dir, OsStr::new("free"), calls).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
        assert!(std::fs::symlink_metadata(path.join("free")).is_err());
    }

    #[test]
    fn a_failed_directory_move_releases_the_reserved_name() {
        for (strategy, calls) in strategies() {
            let (_fixture, dir, path) = fixture();
            std::fs::create_dir(path.join("source")).unwrap();
            let inside = File::from(fs::open(path.join("source"), DIRECTORY, Mode::empty()).unwrap());
            assert!(create_entry(&dir, OsStr::new("source"), &inside, OsStr::new("nested"), calls).is_err(), "{strategy}");
            assert!(std::fs::read_dir(path.join("source")).unwrap().next().is_none(), "{strategy}");
        }
    }

    #[test]
    fn a_symbolic_link_is_not_moved_to_a_new_name() {
        for (strategy, calls) in strategies() {
            let (_fixture, dir, path) = fixture();
            std::os::unix::fs::symlink("/etc", path.join("link")).unwrap();
            let error = create_entry(&dir, OsStr::new("link"), &dir, OsStr::new("free"), calls).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::PermissionDenied, "{strategy}");
            assert!(std::fs::symlink_metadata(path.join("free")).is_err());
        }
    }

    // envd stopped between linkat and unlinkat: the file has its final name and the temporary one.
    #[test]
    fn a_write_interrupted_after_its_link_leaves_a_readable_file() {
        let (_fixture, _dir, path) = fixture();
        let root = FileRoot::open(&path).unwrap();
        std::fs::create_dir(path.join("sub")).unwrap();
        std::fs::write(path.join("sub/report"), b"complete").unwrap();
        std::fs::hard_link(path.join("sub/report"), path.join("sub/.abu-write-7-3")).unwrap();
        assert_eq!(root.read("sub/report").unwrap(), b"complete");
        assert!(std::fs::symlink_metadata(path.join("sub/.abu-write-7-3")).is_err());
        assert_eq!(std::fs::metadata(path.join("sub/report")).unwrap().nlink(), 1);

        std::fs::hard_link(path.join("sub/report"), path.join("sub/.abu-write-7-4")).unwrap();
        root.write("sub/report", b"replaced").unwrap();
        assert_eq!(root.read("sub/report").unwrap(), b"replaced");
        assert!(std::fs::symlink_metadata(path.join("sub/.abu-write-7-4")).is_err());
    }

    #[test]
    fn a_second_name_that_is_no_temporary_name_of_the_same_directory_stays_denied() {
        let (_fixture, _dir, path) = fixture();
        let root = FileRoot::open(&path).unwrap();
        std::fs::create_dir(path.join("sub")).unwrap();
        for other in ["sub/copy", ".abu-write-7-3"] {
            std::fs::write(path.join("sub/report"), b"linked").unwrap();
            std::fs::hard_link(path.join("sub/report"), path.join(other)).unwrap();
            assert_eq!(root.read("sub/report").unwrap_err().kind(), io::ErrorKind::PermissionDenied, "{other}");
            assert_eq!(std::fs::read(path.join(other)).unwrap(), b"linked");
            std::fs::remove_file(path.join(other)).unwrap();
        }
        // A temporary name of another file is left alone.
        std::fs::write(path.join("sub/.abu-write-7-5"), b"other").unwrap();
        std::fs::hard_link(path.join("sub/report"), path.join("sub/copy")).unwrap();
        assert!(root.read("sub/report").is_err());
        assert_eq!(std::fs::read(path.join("sub/.abu-write-7-5")).unwrap(), b"other");
    }
}
