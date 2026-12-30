use std::{
    fs::{self, Metadata},
    path::{Component, Path, PathBuf},
    process::Command,
};

const INVALID: &str = "请选择本地普通文件或文件夹，不能使用链接或网络路径";
const UNAVAILABLE: &str = "无法访问文件路径，请检查权限或重新选择";

#[cfg(target_os = "macos")]
fn dialog(directory: bool, json: bool) -> Command {
    let choose = if directory {
        r#"choose folder with prompt "请选择文件夹""#
    } else if json {
        r#"choose file with prompt "请选择 JSON 文件" of type {"public.json"}"#
    } else {
        r#"choose file with prompt "请选择日志文件" of type {"log", "txt"}"#
    };
    let mut cmd = Command::new("/usr/bin/osascript");
    cmd.args([
        "-e",
        &format!(
            "try\nreturn POSIX path of ({choose})\non error number -128\nreturn \"\"\nend try"
        ),
    ]);
    cmd
}

#[cfg(windows)]
fn dialog(directory: bool, json: bool) -> Command {
    use std::os::windows::process::CommandExt;
    let setup = if directory {
        "$d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.ShowNewFolderButton = $false; $prop = 'SelectedPath'"
    } else if json {
        "$d = New-Object System.Windows.Forms.OpenFileDialog; $d.Filter = 'JSON (*.json)|*.json'; $d.DereferenceLinks = $false; $prop = 'FileName'"
    } else {
        "$d = New-Object System.Windows.Forms.OpenFileDialog; $d.Filter = 'Logs (*.log;*.txt)|*.log;*.txt'; $d.DereferenceLinks = $false; $prop = 'FileName'"
    };
    let script = format!(
        r#"
        $ErrorActionPreference = 'Stop'
        Add-Type -AssemblyName System.Windows.Forms
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        {setup}
        if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {{
            [Console]::Write($d.$prop)
        }}
    "#
    );
    let mut cmd = Command::new(
        PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into()))
            .join(r"System32\WindowsPowerShell\v1.0\powershell.exe"),
    );
    cmd.creation_flags(0x08000000).args([
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-Command",
        &script,
    ]);
    cmd
}

#[cfg(not(any(target_os = "macos", windows)))]
fn dialog(directory: bool, json: bool) -> Command {
    let mut cmd = Command::new("/usr/bin/zenity");
    cmd.arg("--file-selection").arg(if directory {
        "--directory"
    } else if json {
        "--file-filter=JSON | *.[Jj][Ss][Oo][Nn]"
    } else {
        "--file-filter=Logs | *.[Ll][Oo][Gg] *.[Tt][Xx][Tt]"
    });
    cmd
}

pub(crate) fn pick(directory: bool) -> Result<Option<PathBuf>, String> {
    let path = select(directory, false)?;
    if let Some(ref root) = path {
        check_selection(root, directory)?;
    }
    Ok(path)
}

pub(crate) fn pick_json() -> Result<Option<PathBuf>, String> {
    select(false, true)
}

pub(crate) fn inspect_json(path: &Path) -> Result<Metadata, String> {
    let meta = inspect(path)?;
    if meta.is_file()
        && path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
    {
        Ok(meta)
    } else {
        Err("请选择 .json 普通文件".into())
    }
}

fn select(directory: bool, json: bool) -> Result<Option<PathBuf>, String> {
    let output = dialog(directory, json)
        .output()
        .map_err(|_| "无法打开系统文件选择器")?;
    #[cfg(not(any(target_os = "macos", windows)))]
    if output.status.code() == Some(1) {
        return Ok(None);
    }
    if !output.status.success() {
        return Err("系统文件选择器运行失败".into());
    }
    let raw = std::str::from_utf8(&output.stdout).map_err(|_| INVALID)?;
    let raw = raw.strip_suffix('\n').unwrap_or(raw);
    if raw.is_empty() {
        return Ok(None);
    }
    Ok(Some(PathBuf::from(raw)))
}

#[cfg(windows)]
fn local(path: &Path) -> bool {
    use std::path::Prefix;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetDriveTypeW(root: *const u16) -> u32;
    }
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return false;
    };
    let Prefix::Disk(letter) = prefix.kind() else {
        return false;
    };
    let drive = [letter as u16, 58, 92, 0];
    // NUL-terminated drive root. Accept removable, fixed, optical and RAM drives.
    matches!(unsafe { GetDriveTypeW(drive.as_ptr()) }, 2 | 3 | 5 | 6)
}

#[cfg(target_os = "macos")]
fn local(path: &Path) -> bool {
    use std::{ffi::CString, mem::MaybeUninit, os::unix::ffi::OsStrExt};
    let Ok(name) = CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    let mut info = MaybeUninit::<libc::statfs>::uninit();
    // statfs initializes the buffer only on success.
    unsafe {
        libc::statfs(name.as_ptr(), info.as_mut_ptr()) == 0
            && info.assume_init().f_flags & libc::MNT_LOCAL as u32 != 0
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
fn local(path: &Path) -> bool {
    use std::{ffi::CString, mem::MaybeUninit, os::unix::ffi::OsStrExt};
    let Ok(name) = CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    let mut info = MaybeUninit::<libc::statfs>::uninit();
    // Linux local disk filesystems and temporary / container volumes.
    unsafe {
        libc::statfs(name.as_ptr(), info.as_mut_ptr()) == 0
            && matches!(
                info.assume_init().f_type as u32,
                0xef53
                    | 0x9123683e
                    | 0x58465342
                    | 0x01021994
                    | 0x794c7630
                    | 0x2fc12fc1
                    | 0x4d44
                    | 0x2011bab0
                    | 0xf2f52010
                    | 0x7366746e
            )
    }
}

fn linked(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        } // FILE_ATTRIBUTE_REPARSE_POINT
    }
    meta.is_symlink()
}

fn log_file(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("log") || ext.eq_ignore_ascii_case("txt"))
}

fn inspect(path: &Path) -> Result<Metadata, String> {
    if !path.is_absolute()
        || path.components().any(|c| matches!(c, Component::ParentDir))
        || path
            .to_str()
            .is_none_or(|s| s.starts_with("//") || s.contains(['\n', '\r', '\0']))
    {
        return Err(INVALID.into());
    }
    #[cfg(windows)]
    if !local(path)
        || path
            .components()
            .any(|c| matches!(c, Component::Normal(name) if name.to_string_lossy().contains(':')))
    {
        return Err(INVALID.into());
    }
    // Check ancestors from the volume root before touching any descendant.
    let mut current = PathBuf::new();
    for part in path.components() {
        current.push(part);
        if !matches!(part, Component::Normal(_)) {
            continue;
        }
        let meta = current.symlink_metadata().map_err(|_| UNAVAILABLE)?;
        if linked(&meta) || !local(&current) {
            return Err(INVALID.into());
        }
        if current == path {
            return Ok(meta);
        }
    }
    Err(INVALID.into())
}

fn check_selection(root: &Path, directory: bool) -> Result<(), String> {
    let meta = inspect(root)?;
    if directory && meta.is_dir() || !directory && meta.is_file() && log_file(root) {
        Ok(())
    } else {
        Err("请选择文件夹或 .log、.txt 普通文件".into())
    }
}

pub(super) fn validate(root: &Path, path: &Path) -> Result<(), String> {
    if !path.starts_with(root) || !log_file(path) || !inspect(path)?.is_file() {
        return Err(INVALID.into());
    }
    Ok(())
}

pub(super) fn list(root: &Path, directory: bool) -> Result<Vec<(String, PathBuf)>, String> {
    check_selection(root, directory)?;
    if !directory {
        return Ok(vec![(
            root.file_name()
                .ok_or(INVALID)?
                .to_string_lossy()
                .into_owned(),
            root.into(),
        )]);
    }
    let mut files = Vec::new();
    let mut pending = vec![root.to_owned()];
    while let Some(dir) = pending.pop() {
        if !inspect(&dir)?.is_dir() {
            return Err(INVALID.into());
        }
        for entry in fs::read_dir(&dir).map_err(|_| UNAVAILABLE)? {
            let entry = entry.map_err(|_| UNAVAILABLE)?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if name.starts_with('.') || name.contains(['\n', '\r']) {
                continue;
            }
            let path = entry.path();
            let meta = entry.metadata().map_err(|_| UNAVAILABLE)?;
            if linked(&meta) {
                continue;
            }
            if meta.is_dir() && local(&path) {
                pending.push(path);
            } else if meta.is_file() && log_file(&path) && local(&path) {
                let relative = path
                    .strip_prefix(root)
                    .map_err(|_| INVALID)?
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy())
                    .collect::<Vec<_>>()
                    .join("/");
                files.push((relative, path));
            }
        }
    }
    files.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn json_picker_uses_macos_uniform_type() {
        let command = dialog(false, true);
        let script = command.get_args().last().unwrap().to_str().unwrap();
        assert!(script.contains(r#"of type {"public.json"}"#));
    }

    #[test]
    fn lists_only_logs_with_relative_names() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        #[cfg(unix)]
        let root = &root.canonicalize().unwrap();
        fs::create_dir(root.join("子目录")).unwrap();
        fs::create_dir(root.join(".cache")).unwrap();
        for name in ["子目录/记录.TxT", "a.LOG", ".cache/b.log", "c.json"] {
            fs::write(root.join(name), []).unwrap();
        }
        let logs = list(root, true).unwrap();
        assert_eq!(
            logs,
            vec![
                ("a.LOG".into(), root.join("a.LOG")),
                ("子目录/记录.TxT".into(), root.join("子目录/记录.TxT"))
            ]
        );
        assert_eq!(list(&logs[0].1, false).unwrap(), logs[..1]);
        assert!(list(&root.join("c.json"), false).is_err());
        assert!(validate(root, &root.join("子目录/../a.LOG")).is_err());
        assert!(validate(&logs[0].1, &logs[1].1).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_links_and_special_files_after_selection() {
        use std::os::unix::{ffi::OsStrExt, fs::symlink};
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        #[cfg(unix)]
        let root = &root.canonicalize().unwrap();
        let dir = root.join("nested");
        fs::create_dir(&dir).unwrap();
        let path = dir.join("a.log");
        fs::write(&path, []).unwrap();
        let fifo = root.join("pipe.log");
        let name = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        symlink(root, root.join("loop")).unwrap();
        symlink(&path, root.join("alias.txt")).unwrap();
        assert_eq!(list(root, true).unwrap().len(), 1);
        assert!(validate(root, &fifo).is_err());
        assert!(validate(root, &path).is_ok());
        fs::rename(&dir, root.join("moved")).unwrap();
        symlink(root.join("moved"), dir).unwrap();
        assert!(validate(root, &path).is_err());
    }
}
