use super::Occupant;
use std::{
    fs, io,
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
    },
    path::Path,
    ptr,
};
use windows_sys::Win32::{
    Foundation::{ERROR_MORE_DATA, ERROR_SUCCESS},
    Storage::FileSystem::{DELETE, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS},
    System::RestartManager::{
        RmEndSession, RmGetList, RmRegisterResources, RmStartSession, CCH_RM_SESSION_KEY,
        RM_PROCESS_INFO,
    },
};

const BATCH_SIZE: usize = 512;

struct Session(u32);

impl Drop for Session {
    fn drop(&mut self) {
        unsafe { RmEndSession(self.0) };
    }
}

fn check(code: u32) -> io::Result<()> {
    match code {
        ERROR_SUCCESS => Ok(()),
        _ => Err(io::Error::from_raw_os_error(code as i32)),
    }
}

impl Session {
    fn start() -> io::Result<Self> {
        let mut handle = 0;
        let mut key = [0; CCH_RM_SESSION_KEY as usize + 1];
        check(unsafe { RmStartSession(&mut handle, 0, key.as_mut_ptr()) })?;
        Ok(Self(handle))
    }

    fn register(&self, paths: &[Vec<u16>]) -> io::Result<()> {
        // Both the terminated UTF-16 paths and the pointer array outlive the call.
        let names: Vec<_> = paths.iter().map(|s| s.as_ptr()).collect();
        check(unsafe {
            RmRegisterResources(
                self.0,
                names.len() as u32,
                names.as_ptr(),
                0,
                ptr::null(),
                0,
                ptr::null(),
            )
        })
    }

    fn occupants(&self) -> io::Result<Vec<Occupant>> {
        let mut apps = vec![RM_PROCESS_INFO::default(); 8];
        // The list can grow between calls while other processes open files.
        for _ in 0..4 {
            let mut count = apps.len() as u32;
            let mut needed = 0;
            let mut reboot = 0;
            let code = unsafe {
                RmGetList(
                    self.0,
                    &mut needed,
                    &mut count,
                    apps.as_mut_ptr(),
                    &mut reboot,
                )
            };
            if code == ERROR_MORE_DATA && needed as usize > apps.len() {
                apps.resize(needed as usize, RM_PROCESS_INFO::default());
                continue;
            }
            check(code)?;
            if count as usize > apps.len() || needed > count || (count == 0 && reboot != 0) {
                return Err(io::Error::other("无法确认占用进程列表是否完整"));
            }
            return Ok(apps[..count as usize]
                .iter()
                .map(|app| {
                    let name = app.strAppName.split(|&c| c == 0).next().unwrap_or_default();
                    Occupant {
                        pid: app.Process.dwProcessId,
                        name: String::from_utf16_lossy(name),
                    }
                })
                .collect());
        }
        Err(io::Error::other("占用进程列表持续变化"))
    }
}

pub(super) fn inspect(directory: &Path) -> io::Result<Vec<Occupant>> {
    if !directory.is_absolute() {
        return Err(io::Error::other("安装目录必须为绝对路径"));
    }
    let session = Session::start()?;
    let mut dirs = vec![directory.to_owned()];
    let mut directory_error = None;
    let mut paths = Vec::with_capacity(BATCH_SIZE);
    let mut registered = false;
    // RmGetList rejects directories. Register all files, including DLLs and JARs.
    while let Some(dir) = dirs.pop() {
        let metadata = dir.symlink_metadata()?;
        if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(io::Error::other("安装目录已变化"));
        }
        // A shell can lock only a directory. Request delete *access* without
        // FILE_FLAG_DELETE_ON_CLOSE to test sharing without changing any files.
        if let Err(e) = fs::File::options()
            .access_mode(DELETE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(&dir)
        {
            directory_error = Some(e);
        }
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let metadata = entry.metadata()?;
            if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(io::Error::other("安装目录内含重解析点"));
            }
            let path = entry.path();
            if metadata.is_dir() {
                dirs.push(path);
            } else if metadata.is_file() {
                paths.push(path.as_os_str().encode_wide().chain([0]).collect());
                if paths.len() == BATCH_SIZE {
                    session.register(&paths)?;
                    paths.clear();
                    registered = true;
                }
            } else {
                return Err(io::Error::other("无法确认安装目录内的文件类型"));
            }
        }
    }
    if !paths.is_empty() {
        session.register(&paths)?;
    } else if !registered {
        // Even a damaged managed installation must still have its ownership marker.
        return Err(io::Error::other("安装目录为空"));
    }
    let busy = session.occupants()?;
    if let Some(error) = directory_error.filter(|_| busy.is_empty()) {
        return Err(error);
    }
    Ok(busy)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};
    use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

    #[test]
    fn rejects_a_directory_opened_without_delete_sharing() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let lib = root.path().join("lib");
        fs::create_dir(&lib)?;
        fs::write(lib.join("test.jar"), "fixture")?;
        let lock = fs::File::options()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(&lib)?;
        assert!(inspect(root.path()).is_err());
        drop(lock);
        assert!(inspect(root.path())?.is_empty());
        Ok(())
    }

    #[test]
    fn detects_another_process_holding_a_nested_jar() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let lib = root.path().join("Maven 测试").join("lib");
        fs::create_dir_all(&lib)?;
        let file = fs::File::options()
            .write(true)
            .create_new(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(lib.join("maven-core.jar"))?;
        // The child holds the inherited handle until wait() closes its stdin.
        let mut child = Command::new("findstr.exe")
            .arg("test")
            .stdin(Stdio::piped())
            .stdout(file)
            .spawn()?;
        let occupied = inspect(root.path());
        child.wait()?;
        assert!(occupied?.iter().any(|app| app.pid == child.id()));
        assert!(inspect(root.path())?.is_empty());
        Ok(())
    }
}
