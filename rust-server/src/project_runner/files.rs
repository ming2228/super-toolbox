// The caller supplies a canonical trusted project root. Only the three JSON
// locations below participate in the snapshot. Never clean the directory.
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::{ErrorKind, Read, Write},
    path::Path,
};

pub(super) type Files = BTreeMap<String, Vec<u8>>;
const DIR: &str = ".super-toolbox";
const PROJECT: &str = "project.json";
const LOCAL: &str = "local/overrides.json";
const IGNORE: &str = ".gitignore";
const MAX_RUNS: usize = 256;
const MAX_FILE: usize = 1024 * 1024;
const MAX_TOTAL: usize = 8 * MAX_FILE;
const INVALID: &str = "运行配置路径无效，请检查目录、文件类型和符号链接";
const READ: &str = "无法读取项目运行配置";
const WRITE: &str = "无法写入项目运行配置";
const CONFLICT: &str = "项目运行配置已在外部修改，请刷新后重试";
const LIMIT: &str = "运行配置超限，最多 256 个运行项，单文件 1 MiB，合计 8 MiB";

pub(super) fn exists(path: &Path, directory: bool) -> Result<bool, String> {
    let meta = match path.symlink_metadata() {
        Ok(meta) => meta,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err(READ.into()),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(INVALID.into());
        }
    }
    if !(if directory {
        meta.is_dir()
    } else {
        meta.is_file()
    }) || path.canonicalize().map_err(|_| INVALID)? != path
    {
        return Err(INVALID.into());
    }
    Ok(true)
}

fn check_name(name: &str) -> Result<(), String> {
    if name == PROJECT || name == LOCAL {
        return Ok(());
    }
    let file = name.strip_prefix("run/").ok_or(INVALID)?;
    if !file.ends_with(".json") || file.contains(['/', '\\', ':', '\0']) {
        return Err(INVALID.into());
    }
    Ok(())
}

fn load(path: &Path) -> Result<Option<Vec<u8>>, String> {
    if !exists(path, false)? {
        return Ok(None);
    }
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.read(true).open(path).map_err(|_| READ)?;
    let meta = file.metadata().map_err(|_| READ)?;
    if !meta.is_file() || !exists(path, false)? {
        return Err(INVALID.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return Err(INVALID.into());
        }
    }
    let mut data = Vec::new();
    file.take(MAX_FILE as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|_| READ)?;
    if data.len() > MAX_FILE {
        return Err(LIMIT.into());
    }
    Ok(Some(data))
}

pub(super) fn read(root: &Path) -> Result<Files, String> {
    let base = root.join(DIR);
    let mut files = Files::new();
    if !exists(root, true)? {
        return Err(INVALID.into());
    }
    if !exists(&base, true)? {
        return Ok(files);
    }
    let mut total = 0;
    let mut include = |name: &str| -> Result<(), String> {
        check_name(name)?;
        if let Some(bytes) = load(&base.join(name))? {
            total += bytes.len();
            if total > MAX_TOTAL {
                return Err(LIMIT.into());
            }
            files.insert(name.to_owned(), bytes);
        }
        Ok(())
    };
    include(PROJECT)?;
    if exists(&base.join("local"), true)? {
        include(LOCAL)?;
    }
    let run = base.join("run");
    if exists(&run, true)? {
        let mut count = 0;
        for item in fs::read_dir(run).map_err(|_| READ)? {
            let name = item.map_err(|_| READ)?.file_name();
            if !name.as_encoded_bytes().ends_with(b".json") {
                continue;
            }
            count += 1;
            if count > MAX_RUNS {
                return Err(LIMIT.into());
            }
            include(&format!("run/{}", name.to_str().ok_or(INVALID)?))?;
        }
    }
    Ok(files)
}

fn ensure_dir(path: &Path) -> Result<(), String> {
    if !exists(path, true)? {
        fs::create_dir(path).map_err(|_| WRITE)?;
        if !exists(path, true)? {
            return Err(INVALID.into());
        }
    }
    Ok(())
}

// Recheck each target immediately before publishing, including during rollback.
// A third party's subsequent edit must not be undone by our recovery path.
fn replace(base: &Path, name: &str, old: Option<&[u8]>, new: Option<&[u8]>) -> Result<(), String> {
    let path = base.join(name);
    let parent = path.parent().ok_or(INVALID)?;
    if !exists(base, true)? {
        return Err(CONFLICT.into());
    }
    ensure_dir(parent)?;
    let staged = if let Some(bytes) = new {
        let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(|_| WRITE)?;
        tmp.write_all(bytes)
            .and_then(|_| tmp.as_file().sync_all())
            .map_err(|_| WRITE)?;
        Some(tmp)
    } else {
        None
    };
    if !exists(base, true)? || !exists(parent, true)? || load(&path)?.as_deref() != old {
        return Err(CONFLICT.into());
    }
    match staged {
        Some(tmp) if old.is_none() => {
            tmp.persist_noclobber(path).map_err(|_| WRITE)?;
        }
        Some(tmp) => {
            tmp.persist(path).map_err(|_| WRITE)?;
        }
        None => fs::remove_file(path).map_err(|_| WRITE)?,
    }
    Ok(())
}

fn ignore_rules(old: &Option<Vec<u8>>) -> Result<Vec<u8>, String> {
    let mut rules = old.clone().unwrap_or_default();
    for rule in [b"/local/".as_slice(), b"/logs/"] {
        if !rules
            .split(|&b| b == b'\n')
            .any(|line| line.strip_suffix(b"\r").unwrap_or(line) == rule)
        {
            if !rules.is_empty() && !rules.ends_with(b"\n") {
                rules.push(b'\n');
            }
            rules.extend_from_slice(rule);
            rules.push(b'\n');
        }
    }
    if rules.len() > MAX_FILE {
        return Err(LIMIT.into());
    }
    Ok(rules)
}

pub(super) fn ignore_logs(root: &Path) -> Result<(), String> {
    if !exists(root, true)? {
        return Err(INVALID.into());
    }
    let base = root.join(DIR);
    ensure_dir(&base)?;
    let old = load(&base.join(IGNORE))?;
    let rules = ignore_rules(&old)?;
    if old.as_ref() != Some(&rules) {
        replace(&base, IGNORE, old.as_deref(), Some(&rules))?;
    }
    Ok(())
}

pub(super) fn write(root: &Path, before: &Files, after: &Files) -> Result<(), String> {
    let mut total = 0;
    let mut runs = 0;
    for (name, data) in after {
        check_name(name)?;
        total += data.len();
        runs += usize::from(name.starts_with("run/"));
        if runs > MAX_RUNS || data.len() > MAX_FILE || total > MAX_TOTAL {
            return Err(LIMIT.into());
        }
    }
    if &read(root)? != before {
        return Err(CONFLICT.into());
    }
    let base = root.join(DIR);
    ensure_dir(&base)?;
    let ignore = load(&base.join(IGNORE))?;
    let rules = ignore_rules(&ignore)?;
    let mut changes = Vec::new();
    if ignore.as_ref() != Some(&rules) {
        changes.push((IGNORE, ignore.as_deref(), Some(rules.as_slice())));
    }
    for (name, data) in after {
        let old = before.get(name);
        if old != Some(data) {
            changes.push((name.as_str(), old.map(Vec::as_slice), Some(data.as_slice())));
        }
    }
    for (name, data) in before {
        if !after.contains_key(name) {
            changes.push((name.as_str(), Some(data.as_slice()), None));
        }
    }
    for (i, &(name, old, new)) in changes.iter().enumerate() {
        if let Err(error) = replace(&base, name, old, new) {
            let mut complete = true;
            for &(name, old, new) in changes[..i].iter().rev() {
                // Keep local settings ignored if recovery was incomplete.
                if name == IGNORE && !complete {
                    break;
                }
                complete &= replace(&base, name, new, old).is_ok();
            }
            return if complete {
                Err(error)
            } else {
                Err(format!("{error}，部分文件未能还原，请检查 {DIR}"))
            };
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_delta_preserves_unmanaged_files_and_detects_edits() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let base = root.join(DIR);
        assert!(read(&root).unwrap().is_empty());
        assert!(!base.exists());
        fs::create_dir_all(base.join("run")).unwrap();
        fs::write(base.join(IGNORE), b"# own rules").unwrap();
        fs::write(base.join("run/notes.txt"), b"notes").unwrap();
        let mut data = Files::from([
            (PROJECT.into(), b"{}".to_vec()),
            ("run/demo.json".into(), b"{}".to_vec()),
            (LOCAL.into(), b"{}".to_vec()),
        ]);
        write(&root, &Files::new(), &data).unwrap();
        let before = read(&root).unwrap();
        assert_eq!(before, data);
        data.remove("run/demo.json");
        write(&root, &before, &data).unwrap();
        assert_eq!(read(&root).unwrap(), data);
        assert_eq!(
            fs::read(base.join(IGNORE)).unwrap(),
            b"# own rules\n/local/\n/logs/\n"
        );
        assert_eq!(fs::read(base.join("run/notes.txt")).unwrap(), b"notes");
        fs::write(base.join(PROJECT), b"edited").unwrap();
        assert_eq!(write(&root, &data, &before).unwrap_err(), CONFLICT);
        assert_eq!(fs::read(base.join(PROJECT)).unwrap(), b"edited");
    }

    #[test]
    fn rejects_invalid_names_and_limits_before_creating_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        for name in [
            "../project.json",
            "run/../../x.json",
            "run/..\\x.json",
            "run/a.txt",
            "local/x.json",
        ] {
            assert!(write(&root, &Files::new(), &Files::from([(name.into(), vec![])])).is_err());
        }
        let many = (0..=MAX_RUNS)
            .map(|n| (format!("run/{n}.json"), vec![]))
            .collect();
        assert_eq!(write(&root, &Files::new(), &many).unwrap_err(), LIMIT);
        assert!(!root.join(DIR).exists());
        fs::create_dir(root.join(DIR)).unwrap();
        fs::write(root.join(DIR).join(PROJECT), vec![0; MAX_FILE + 1]).unwrap();
        assert_eq!(read(&root).unwrap_err(), LIMIT);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_linked_directories_and_files_including_dangling_links() {
        use std::os::unix::fs::symlink;
        let outside = tempfile::tempdir().unwrap();
        for link in ["", "run", "local", PROJECT, "run/x.json", LOCAL, IGNORE] {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path().canonicalize().unwrap();
            let mut path = root.join(DIR);
            if !link.is_empty() {
                path.push(link);
            }
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let dest = if link.contains('.') {
                outside.path().join("dangling")
            } else {
                outside.path().to_owned()
            };
            symlink(dest, path).unwrap();
            if link != IGNORE {
                assert!(read(&root).is_err());
            }
            assert!(write(&root, &Files::new(), &Files::new()).is_err());
            assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
        }
    }

    #[cfg(unix)]
    #[test]
    fn later_io_failure_restores_earlier_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let base = root.join(DIR);
        fs::create_dir(&base).unwrap();
        fs::write(base.join(PROJECT), b"original").unwrap();
        let before = read(&root).unwrap();
        let after = Files::from([
            (PROJECT.into(), b"changed".to_vec()),
            (format!("run/{}.json", "x".repeat(4096)), vec![]),
        ]);
        assert!(write(&root, &before, &after).is_err());
        assert_eq!(read(&root).unwrap(), before);
        assert!(!base.join(IGNORE).exists());
    }
}

pub(super) fn breakpoints(root: &Path, id: &str, new: Option<&[u8]>) -> Result<Vec<u8>, String> {
    if id.is_empty()
        || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        || !exists(root, true)?
    {
        return Err(INVALID.into());
    }
    let base = root.join(DIR);
    if !exists(&base, true)? {
        return Err(INVALID.into());
    }
    let name = format!("local/breakpoints-{id}.json");
    let old = if exists(&base.join("local"), true)? {
        load(&base.join(&name))?
    } else {
        None
    };
    if let Some(bytes) = new {
        if bytes.len() > MAX_FILE {
            return Err(LIMIT.into());
        }
        // A cloned project may lack the ignore rule created by config writes.
        if !load(&base.join(IGNORE))?
            .unwrap_or_default()
            .split(|&b| b == b'\n')
            .any(|line| line == b"/local/" || line == b"/local/\r")
        {
            let current = read(root)?;
            write(root, &current, &current)?;
        }
        replace(&base, &name, old.as_deref(), Some(bytes))?;
    }
    Ok(old.unwrap_or_else(|| b"[]".to_vec()))
}
