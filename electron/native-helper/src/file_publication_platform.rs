use crate::file_operation_platform as platform;
use std::fs::File;
use std::io;

pub(crate) fn verify_staging(parent: &File, name: &str, file: &File, identity: &str) -> io::Result<()> {
    let entry = system::inspect(parent, name)?;
    if !entry.metadata()?.is_file() || entry.metadata()?.file_type().is_symlink()
        || platform::identity(&entry)? != identity || platform::identity(file)? != identity {
        return Err(io::Error::other("Staging file identity changed"));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
mod system {
    use super::*;
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd};

    fn string(value: &str) -> io::Result<CString> {
        CString::new(value).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))
    }
    pub(crate) fn create(parent: &File, name: &str) -> io::Result<File> {
        let name = string(name)?;
        let fd = unsafe { libc::openat(parent.as_raw_fd(), name.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC, 0o600) };
        if fd < 0 { return Err(io::Error::last_os_error()); }
        Ok(unsafe { File::from_raw_fd(fd) })
    }
    pub(crate) fn inspect(parent: &File, name: &str) -> io::Result<File> {
        platform::relative(parent, name, platform::Access::Attributes, false, None)
    }
    pub(crate) fn publish(parent: &File, source: &str, _file: &File, target: &str, replace: bool) -> io::Result<()> {
        let source = string(source)?;
        let target = string(target)?;
        if unsafe { libc::renameatx_np(parent.as_raw_fd(), source.as_ptr(), parent.as_raw_fd(), target.as_ptr(),
            if replace { 0 } else { libc::RENAME_EXCL }) } != 0 { return Err(io::Error::last_os_error()); }
        Ok(())
    }
    pub(crate) fn remove(parent: &File, name: &str, file: &File, identity: &str) -> io::Result<()> {
        verify_staging(parent, name, file, identity)?;
        let name = string(name)?;
        if unsafe { libc::unlinkat(parent.as_raw_fd(), name.as_ptr(), 0) } != 0 { return Err(io::Error::last_os_error()); }
        Ok(())
    }
    pub(crate) fn sync_parent(parent: &File) -> io::Result<()> {
        let fd = unsafe { libc::openat(parent.as_raw_fd(), c".".as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC) };
        if fd < 0 { return Err(io::Error::last_os_error()); }
        let directory = unsafe { File::from_raw_fd(fd) };
        if platform::identity(&directory)? != platform::identity(parent)? {
            return Err(io::Error::other("Publication directory identity changed"));
        }
        directory.sync_all()
    }
}

#[cfg(target_os = "windows")]
mod system {
    use super::*;
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use windows::Wdk::Foundation::OBJECT_ATTRIBUTES;
    use windows::Wdk::Storage::FileSystem::{NtCreateFile, FILE_CREATE, FILE_OPEN, FILE_NON_DIRECTORY_FILE,
        FILE_OPEN_REPARSE_POINT, FILE_SYNCHRONOUS_IO_NONALERT};
    use windows::Win32::Foundation::{BOOLEAN, HANDLE, UNICODE_STRING};
    use windows::Win32::Storage::FileSystem::{SetFileInformationByHandle, FileRenameInfo, FileDispositionInfo,
        FILE_ACCESS_RIGHTS, FILE_FLAGS_AND_ATTRIBUTES, FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE,
        FILE_SHARE_DELETE, FILE_RENAME_INFO, FILE_RENAME_INFO_0, FILE_DISPOSITION_INFO};
    use windows::Win32::System::IO::IO_STATUS_BLOCK;

    fn handle(file: &File) -> HANDLE { HANDLE(file.as_raw_handle()) }
    fn open(parent: &File, name: &str, create: bool) -> io::Result<File> {
        let mut units: Vec<u16> = name.encode_utf16().collect();
        if units.is_empty() || units.contains(&0) || units.len() > 16383 {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        let mut text = UNICODE_STRING { Length: (units.len() * 2) as u16,
            MaximumLength: (units.len() * 2) as u16, Buffer: windows::core::PWSTR(units.as_mut_ptr()) };
        let attributes = OBJECT_ATTRIBUTES { Length: std::mem::size_of::<OBJECT_ATTRIBUTES>() as u32,
            RootDirectory: handle(parent), ObjectName: &mut text,
            Attributes: if platform::sensitive(parent)? { 0 } else { 0x40 }, ..Default::default() };
        let mut output = HANDLE::default();
        let mut status = IO_STATUS_BLOCK::default();
        let access = FILE_READ_ATTRIBUTES.0 | 0x0010_0000 | if create { 0x0001_0002 } else { 0 };
        let result = unsafe { NtCreateFile(&mut output, FILE_ACCESS_RIGHTS(access), &attributes, &mut status,
            None, FILE_FLAGS_AND_ATTRIBUTES(0), FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            if create { FILE_CREATE } else { FILE_OPEN },
            FILE_NON_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT, None, 0) };
        if result.0 < 0 { return Err(io::Error::other(format!("Publication file open failed: {:08x}", result.0 as u32))); }
        Ok(unsafe { File::from_raw_handle(output.0) })
    }
    pub(crate) fn create(parent: &File, name: &str) -> io::Result<File> { open(parent, name, true) }
    pub(crate) fn inspect(parent: &File, name: &str) -> io::Result<File> { open(parent, name, false) }
    pub(crate) fn publish(parent: &File, _source: &str, file: &File, target: &str, replace: bool) -> io::Result<()> {
        let units: Vec<u16> = target.encode_utf16().collect();
        let size = std::mem::offset_of!(FILE_RENAME_INFO, FileName) + (units.len() + 1) * 2;
        let mut allocation = vec![0usize; size.div_ceil(std::mem::size_of::<usize>())];
        let info = allocation.as_mut_ptr().cast::<FILE_RENAME_INFO>();
        unsafe {
            (*info).Anonymous = FILE_RENAME_INFO_0 { ReplaceIfExists: BOOLEAN(u8::from(replace)) };
            (*info).RootDirectory = handle(parent);
            (*info).FileNameLength = (units.len() * 2) as u32;
            std::ptr::copy_nonoverlapping(units.as_ptr(), std::ptr::addr_of_mut!((*info).FileName).cast::<u16>(), units.len());
            SetFileInformationByHandle(handle(file), FileRenameInfo, info.cast(), size as u32)
        }.map_err(io::Error::other)
    }
    pub(crate) fn remove(parent: &File, name: &str, file: &File, identity: &str) -> io::Result<()> {
        verify_staging(parent, name, file, identity)?;
        let info = FILE_DISPOSITION_INFO { DeleteFile: BOOLEAN(1) };
        unsafe { SetFileInformationByHandle(handle(file), FileDispositionInfo,
            &info as *const _ as *const _, std::mem::size_of_val(&info) as u32) }.map_err(io::Error::other)
    }
    // File contents are flushed before the rename. Windows has no general
    // unprivileged equivalent of fsync on a directory handle.
    pub(crate) fn sync_parent(_parent: &File) -> io::Result<()> { Ok(()) }
}

pub(crate) use system::{create, publish, remove, sync_parent};
