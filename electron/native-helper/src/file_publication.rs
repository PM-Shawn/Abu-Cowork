use crate::error::HelperError;
use crate::file_operation_platform::{self as platform, Access};
use crate::file_publication_platform as publication;
use serde_json::{json, Value};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::sync::Arc;
use std::time::SystemTime;

const MAX_BYTES: usize = 1024 * 1024;
const COPY_CHUNK: usize = 64 * 1024;

fn refused() -> HelperError {
    HelperError::not_executed("file-publication-changed", "The selected destination is unavailable or has changed")
}
fn io_error(error: io::Error) -> HelperError {
    HelperError::not_executed("file-publication-io", format!("File publication failed: {error}"))
}

fn name(value: &str) -> Result<(), HelperError> {
    if value.is_empty() || value.len() > 1024 || value == "." || value == ".."
        || value.chars().any(|c| c.is_control() || c == '/' || c == '\\') {
        return Err(refused());
    }
    #[cfg(target_os = "windows")]
    {
        if value.contains([':', '<', '>', '"', '|', '?', '*']) || value.ends_with(['.', ' ']) {
            return Err(refused());
        }
        let base = value.split('.').next().unwrap_or("").to_uppercase();
        if ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].contains(&base.as_str())
            || ["COM", "LPT"].iter().any(|prefix| base.strip_prefix(prefix)
                .is_some_and(|suffix| matches!(suffix, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"))) {
            return Err(refused());
        }
    }
    Ok(())
}

#[derive(PartialEq, Eq)]
struct Snapshot { identity: String, size: u64, modified: SystemTime, readonly: bool }

fn snapshot(parent: &File, name: &str) -> Result<Option<Snapshot>, HelperError> {
    let file = match platform::relative(parent, name, Access::Attributes, false, None) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io_error(error)),
    };
    let metadata = file.metadata().map_err(io_error)?;
    if !metadata.is_file() || metadata.file_type().is_symlink() { return Err(refused()); }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 { return Err(refused()); }
    }
    Ok(Some(Snapshot { identity: platform::identity(&file).map_err(io_error)?, size: metadata.len(),
        modified: metadata.modified().map_err(io_error)?, readonly: metadata.permissions().readonly() }))
}

/// What the published file holds: bytes sent with the request, or a file the session opened
/// for reading, copied without passing its contents over the helper protocol.
pub(crate) enum Content<'a> {
    Bytes(Vec<u8>),
    File { reader: &'a File, size: u64 },
}

/// Unix permission bits for the published file; Windows keeps its inherited access rules.
fn apply_mode(staging: &File, mode: Option<u32>) -> Result<(), HelperError> {
    let Some(mode) = mode else { return Ok(()) };
    if mode > 0o777 { return Err(refused()); }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        staging.set_permissions(std::fs::Permissions::from_mode(mode)).map_err(io_error)
    }
    #[cfg(not(unix))]
    {
        let _ = staging;
        Err(refused())
    }
}

pub(crate) struct Publication {
    pub(crate) reference: String,
    parent: Arc<File>,
    name: String,
    original: Option<Snapshot>,
}

impl Publication {
    pub(crate) fn new(reference: String, parent: Arc<File>, target: &str) -> Result<Self, HelperError> {
        name(target)?;
        let original = snapshot(&parent, target)?;
        Ok(Self { reference, parent, name: target.to_owned(), original })
    }

    pub(crate) fn describe(&self) -> Value { json!({ "exists": self.original.is_some() }) }

    /// Writes a staging file next to the target and renames it onto the target name. Without
    /// `replace` the rename refuses an existing name; with it, the file must still be the one
    /// that was selected.
    pub(crate) fn write(self, staging_name: &str, content: Content<'_>, replace: bool, mode: Option<u32>,
        validate: impl Fn() -> Result<(), HelperError>) -> Result<Value, HelperError> {
        if matches!(&content, Content::Bytes(bytes) if bytes.len() > MAX_BYTES) || replace != self.original.is_some()
            || staging_name.len() != 80 || !staging_name.starts_with(".abu-cloud-save.")
            || !staging_name[16..].bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()) {
            return Err(refused());
        }
        validate()?;
        if snapshot(&self.parent, &self.name)? != self.original { return Err(refused()); }
        let mut staging = publication::create(&self.parent, staging_name).map_err(io_error)?;
        let staging_identity = platform::identity(&staging).map_err(|error| {
            HelperError::not_executed("file-publication-cleanup", format!(
                "Staging identity lookup failed: {error}; cleanup remains incomplete because ownership cannot be verified"))
        })?;
        let prepared = (|| {
            match &content {
                Content::Bytes(bytes) => {
                    for chunk in bytes.chunks(COPY_CHUNK) {
                        validate()?;
                        staging.write_all(chunk).map_err(io_error)?;
                    }
                }
                Content::File { reader, size } => {
                    let mut source = reader.try_clone().map_err(io_error)?;
                    source.seek(SeekFrom::Start(0)).map_err(io_error)?;
                    let mut buffer = vec![0u8; COPY_CHUNK];
                    let mut copied = 0u64;
                    while copied < *size {
                        validate()?;
                        let limit = (*size - copied).min(COPY_CHUNK as u64) as usize;
                        let count = source.read(&mut buffer[..limit]).map_err(io_error)?;
                        if count == 0 { return Err(refused()); }
                        staging.write_all(&buffer[..count]).map_err(io_error)?;
                        copied += count as u64;
                    }
                    if source.read(&mut buffer[..1]).map_err(io_error)? != 0 { return Err(refused()); }
                }
            }
            apply_mode(&staging, mode)?;
            staging.sync_all().map_err(io_error)?;
            validate()?;
            if snapshot(&self.parent, &self.name)? != self.original { return Err(refused()); }
            publication::verify_staging(&self.parent, staging_name, &staging, &staging_identity).map_err(io_error)?;
            validate()?;
            publication::publish(&self.parent, staging_name, &staging, &self.name, replace).map_err(io_error)
        })();
        if let Err(error) = prepared {
            return match publication::remove(&self.parent, staging_name, &staging, &staging_identity) {
                Ok(()) => Err(error),
                Err(cleanup) => Err(HelperError::not_executed("file-publication-cleanup",
                    format!("{error}; staging cleanup failed: {cleanup}"))),
            };
        }
        publication::sync_parent(&self.parent).map_err(|error| HelperError::dispatched(
            "file-publication-sync", format!("File was published; directory synchronization failed: {error}")))?;
        Ok(json!({ "published": true }))
    }
}
