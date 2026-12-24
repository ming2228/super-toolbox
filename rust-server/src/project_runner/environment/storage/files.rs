//! Only regular files and directories produced by the installers are portable.
// Never follow links, including Windows junctions, while measuring or copying.
use super::*;
use std::{
    collections::BTreeMap,
    io::{Read, Write},
};

const INVALID: &str = "安装目录含链接、特殊文件或无法读取，无法安全迁移";
const WRITE: &str = "写入迁移文件失败，请检查服务端目录权限和剩余空间";
const SPACE: &str = "无法检查目标磁盘可用空间";

#[cfg(unix)]
pub(super) fn available(directory: &Path) -> Result<u64, String> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(directory.as_os_str().as_bytes()).map_err(|_| SPACE)?;
    let mut info = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: path is NUL terminated, and statvfs initializes info on success.
    let info = unsafe {
        if libc::statvfs(path.as_ptr(), info.as_mut_ptr()) != 0 {
            return Err(SPACE.into());
        }
        info.assume_init()
    };
    Ok((info.f_bavail as u64).saturating_mul(info.f_frsize as u64))
}

#[cfg(windows)]
pub(super) fn available(directory: &Path) -> Result<u64, String> {
    use std::{os::windows::ffi::OsStrExt, ptr::null_mut};
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let path: Vec<_> = directory.as_os_str().encode_wide().chain([0]).collect();
    let mut bytes = 0;
    // SAFETY: path is NUL terminated, bytes is writable, the other outputs are optional.
    if unsafe { GetDiskFreeSpaceExW(path.as_ptr(), &mut bytes, null_mut(), null_mut()) } == 0 {
        return Err(SPACE.into());
    }
    Ok(bytes)
}

fn walk(
    root: &Path,
    mut visit: impl FnMut(&Path, &fs::Metadata) -> Result<(), String>,
) -> Result<(), String> {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    #[cfg(unix)]
    let device = root.symlink_metadata().map_err(|_| INVALID)?.dev();
    let mut pending = vec![root.to_owned()];
    while let Some(path) = pending.pop() {
        let metadata = path.symlink_metadata().map_err(|_| INVALID)?;
        #[cfg(windows)]
        let reparse = {
            use std::os::windows::fs::MetadataExt;
            metadata.file_attributes()
                & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
                != 0
        };
        #[cfg(not(windows))]
        let reparse = false;
        if reparse || (!metadata.is_dir() && !metadata.is_file()) {
            return Err(INVALID.into());
        }
        #[cfg(unix)]
        if metadata.dev() != device {
            return Err(INVALID.into());
        }
        if path != root {
            visit(&path, &metadata)?;
        }
        if metadata.is_dir() {
            let entries = fs::read_dir(&path).map_err(|_| INVALID)?;
            for entry in entries {
                pending.push(entry.map_err(|_| INVALID)?.path());
            }
        }
    }
    Ok(())
}

// Portable Git has many command aliases backed by one executable. Count and
// copy each linked file just once, recreating the links *inside* the new tree.
type FileId = (u64, u64);
#[cfg(unix)]
fn linked_file(_: &Path, metadata: &fs::Metadata) -> Option<FileId> {
    use std::os::unix::fs::MetadataExt;
    (metadata.nlink() > 1).then(|| (metadata.dev() as u64, metadata.ino()))
}

#[cfg(windows)]
fn linked_file(path: &Path, _: &fs::Metadata) -> Option<FileId> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let file = open(path).ok()?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: file stays open until the call returns, and info is writable.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
        || info.nNumberOfLinks <= 1
    {
        return None;
    }
    Some((
        info.dwVolumeSerialNumber as u64,
        (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    ))
}

pub(super) fn measure(root: &Path) -> Result<u64, String> {
    let mut bytes = 0u64;
    let mut seen = BTreeSet::new();
    walk(root, |path, m| {
        if m.is_file() && linked_file(path, m).is_none_or(|id| seen.insert(id)) {
            bytes = bytes.checked_add(m.len()).ok_or(INVALID)?;
        }
        Ok(())
    })?;
    Ok(bytes)
}

fn open(path: &Path) -> Result<fs::File, String> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path).map_err(|_| INVALID)?;
    if !file.metadata().is_ok_and(|m| m.is_file()) {
        return Err(INVALID.into());
    }
    Ok(file)
}

pub(super) fn copy(
    item: &Item,
    stage: &Path,
    mut report: impl FnMut(u64) -> Result<(), String>,
) -> Result<(), String> {
    let mut buf = vec![0; 256 * 1024];
    let mut bytes = 0u64;
    let mut links = BTreeMap::new();
    walk(&item.directory, |path, metadata| {
        report(bytes)?;
        let to = stage.join(path.strip_prefix(&item.directory).map_err(|_| INVALID)?);
        if metadata.is_dir() {
            return fs::create_dir(to).map_err(|_| WRITE.into());
        }
        if let Some(id) = linked_file(path, metadata) {
            if let Some(first) = links.get(&id) {
                return fs::hard_link(first, &to)
                    .map_err(|_| "目标磁盘无法保留工具的硬链接".into());
            }
            links.insert(id, to.clone());
        }
        let mut source = open(path)?;
        let mut dest = fs::File::create_new(&to).map_err(|_| WRITE)?;
        loop {
            let n = source.read(&mut buf).map_err(|_| INVALID)?;
            if n == 0 {
                break;
            }
            bytes = bytes
                .checked_add(n as u64)
                .filter(|b| *b <= item.bytes)
                .ok_or(CHANGED)?;
            dest.write_all(&buf[..n]).map_err(|_| WRITE)?;
            report(bytes)?;
        }
        dest.set_permissions(metadata.permissions())
            .map_err(|_| WRITE.into())
    })?;
    if bytes != item.bytes {
        return Err(CHANGED.into());
    }
    Ok(())
}

// Compare the complete trees, including unexpected additions. The transaction
// marker belongs to this transfer and is only present at the destination.
pub(super) fn verify(
    item: &Item,
    stamp: &str,
    mut tick: impl FnMut() -> Result<(), String>,
) -> Result<(), String> {
    let mut paths = BTreeSet::new();
    let mut compared = BTreeSet::new();
    let mut left = vec![0; 256 * 1024];
    let mut right = vec![0; left.len()];
    walk(&item.directory, |path, metadata| {
        tick()?;
        let name = path.strip_prefix(&item.directory).map_err(|_| INVALID)?;
        let to = item.destination.join(name);
        let other = to.symlink_metadata().map_err(|_| CHANGED)?;
        paths.insert(name.to_owned());
        if metadata.is_dir() && other.is_dir() {
            return Ok(());
        }
        if !metadata.is_file() || !other.is_file() || metadata.len() != other.len() {
            return Err(CHANGED.into());
        }
        if let Some(pair) = linked_file(path, metadata).zip(linked_file(&to, &other)) {
            if !compared.insert(pair) {
                return Ok(());
            }
        }
        let mut a = open(path)?;
        let mut b = open(&to)?;
        loop {
            let n = a.read(&mut left).map_err(|_| INVALID)?;
            if n == 0 {
                break;
            }
            b.read_exact(&mut right[..n]).map_err(|_| CHANGED)?;
            if left[..n] != right[..n] {
                return Err(CHANGED.into());
            }
            tick()?;
        }
        Ok(())
    })?;
    paths.insert(stamp.into());
    walk(&item.destination, |path, _| {
        if !paths.remove(path.strip_prefix(&item.destination).map_err(|_| INVALID)?) {
            return Err(CHANGED.into());
        }
        Ok(())
    })?;
    if !paths.is_empty() {
        return Err(CHANGED.into());
    }
    Ok(())
}
