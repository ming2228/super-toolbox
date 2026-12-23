use super::Occupant;
use std::{
    ffi::OsStr,
    fs,
    io::{self, BufRead, BufReader, ErrorKind},
    os::unix::{ffi::OsStrExt, fs::MetadataExt},
    path::Path,
};

#[cfg(target_os = "linux")]
pub(super) fn inspect(directory: &Path) -> io::Result<Vec<Occupant>> {
    inspect_proc(Path::new("/proc"), directory, std::process::id())
}

fn inspect_proc(root: &Path, directory: &Path, own_pid: u32) -> io::Result<Vec<Occupant>> {
    let uid = effective_uid(&fs::read(root.join(own_pid.to_string()).join("status"))?)?;
    let mut seen_self = false;
    let mut occupants = Vec::new();
    let mut failure = None;
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        seen_self |= pid == own_pid;
        let process = entry.path();
        match uses_directory(&process, directory) {
            Ok(true) => {
                let name = fs::read(process.join("comm"))
                    .map(|s| String::from_utf8_lossy(&s).trim().to_owned())
                    .unwrap_or_default();
                occupants.push(Occupant { pid, name });
            }
            Ok(false) => {}
            Err(error) => {
                // Keep looking for named holders even if a different process was inaccessible.
                if pid == own_pid || !can_skip(&process, uid, &error) {
                    failure = Some(error);
                }
            }
        }
    }
    if !seen_self {
        return Err(io::Error::other("未能枚举当前进程"));
    }
    if let Some(error) = failure.filter(|_| occupants.is_empty()) {
        return Err(error);
    }
    Ok(occupants)
}

fn effective_uid(status: &[u8]) -> io::Result<u32> {
    String::from_utf8_lossy(status)
        .lines()
        .find_map(|line| line.strip_prefix("Uid:"))
        .and_then(|ids| ids.split_ascii_whitespace().nth(1)?.parse().ok())
        .ok_or_else(|| io::Error::new(ErrorKind::InvalidData, "无法识别进程所属用户"))
}

fn can_skip(process: &Path, uid: u32, error: &io::Error) -> bool {
    // Check after the failure. Missing individual proc files need not mean the process exited.
    let status = match fs::read(process.join("status")) {
        Ok(status) => status,
        // With hidepid=1 the status file itself can be restricted for other users.
        Err(e) if e.kind() == ErrorKind::PermissionDenied && error.kind() == e.kind() => {
            return fs::metadata(process).is_ok_and(|meta| meta.uid() != uid)
        }
        Err(e) => {
            return process.try_exists().is_ok_and(|exists| !exists)
                || e.raw_os_error() == Some(libc::ESRCH)
        }
    };
    if String::from_utf8_lossy(&status).lines().any(|line| {
        line.strip_prefix("State:")
            .is_some_and(|s| s.trim_start().starts_with(['Z', 'X']))
            || line
                .strip_prefix("Kthread:")
                .is_some_and(|s| s.trim() == "1")
    }) {
        return true;
    }
    // procfs may report root ownership for non-dumpable processes. Use their effective UID.
    error.kind() == ErrorKind::PermissionDenied && effective_uid(&status).is_ok_and(|id| id != uid)
}

fn points_inside(link: &Path, directory: &Path) -> io::Result<bool> {
    match fs::read_link(link) {
        Ok(path) => Ok(path.starts_with(directory)),
        // File descriptors can close between enumeration and readlink.
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

fn uses_directory(process: &Path, directory: &Path) -> io::Result<bool> {
    for link in ["exe", "cwd"] {
        if points_inside(&process.join(link), directory)? {
            return Ok(true);
        }
    }
    for fd in fs::read_dir(process.join("fd"))? {
        if points_inside(&fd?.path(), directory)? {
            return Ok(true);
        }
    }

    // A mapped library can outlive its descriptor. Keep paths byte-exact, including spaces.
    let mut maps = BufReader::new(fs::File::open(process.join("maps"))?);
    let mut line = Vec::new();
    while maps.read_until(b'\n', &mut line)? != 0 {
        if let Some(start) = line.iter().position(|&b| b == b'/' || b == b'[') {
            let path = line[start..].strip_suffix(b"\n").unwrap_or(&line[start..]);
            if Path::new(OsStr::from_bytes(path)).starts_with(directory) {
                return Ok(true);
            }
        }
        line.clear();
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{os::unix::fs::symlink, path::PathBuf};

    fn process(root: &Path, pid: u32) -> PathBuf {
        let dir = root.join(pid.to_string());
        fs::create_dir_all(dir.join("fd")).unwrap();
        fs::write(dir.join("status"), "State:\tS\nUid:\t501\t501\t501\t501\n").unwrap();
        fs::write(dir.join("comm"), "java\n").unwrap();
        fs::write(dir.join("maps"), "").unwrap();
        dir
    }

    #[test]
    fn detects_executables_cwd_jars_and_mappings_without_matching_siblings() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let dir = Path::new("/用户/开发 工具");
        symlink("/用户/开发 工具2/java", process(root, 1).join("exe")).unwrap();
        symlink(dir.join("bin/java"), process(root, 2).join("exe")).unwrap();
        symlink(dir, process(root, 3).join("cwd")).unwrap();
        symlink(
            dir.join("lib/maven-core.jar"),
            process(root, 4).join("fd/7"),
        )
        .unwrap();
        fs::write(
            process(root, 5).join("maps"),
            "0010-0020 r-xp 0000 08:04 3   /用户/开发 工具/lib/libjvm.so\n",
        )
        .unwrap();
        let mut holders = inspect_proc(root, dir, 1).unwrap();
        assert!(holders.iter().all(|p| p.name == "java"));
        holders.sort_by_key(|p| p.pid);
        assert_eq!(
            holders.iter().map(|p| p.pid).collect::<Vec<_>>(),
            [2, 3, 4, 5]
        );
    }

    #[test]
    fn distinguishes_incomplete_scans_from_exit_and_foreign_permissions() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let scan = || inspect_proc(root, Path::new("/jdk"), 1);
        assert!(scan().is_err());
        process(root, 1);
        let other = process(root, 2);
        fs::remove_file(other.join("maps")).unwrap();
        assert!(scan().is_err());
        symlink("/jdk/bin/java", process(root, 4).join("exe")).unwrap();
        assert_eq!(scan().unwrap()[0].pid, 4);
        fs::remove_file(root.join("4/exe")).unwrap();
        let denied = io::Error::from(ErrorKind::PermissionDenied);
        assert!(!can_skip(&other, 501, &denied));
        assert!(can_skip(&other, 502, &denied));
        fs::write(other.join("status"), "State:\tZ (zombie)\n").unwrap();
        assert!(scan().unwrap().is_empty());
        assert!(can_skip(&root.join("3"), 501, &denied));
    }
}
