//! First launch after 1.0.0. The old tree is the rollback copy, never a work directory.
use crate::accounts::{keys, master};
use ring::digest::{Context, SHA256};
use rusqlite::{Connection, OpenFlags};
use std::{
    collections::BTreeMap,
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
};

pub fn legacy_id(debug: bool) -> &'static str {
    if debug {
        "local.nodetools.rust.debug"
    } else {
        "local.nodetools.rust"
    }
}

pub fn identifier(debug: bool) -> &'static str {
    if debug {
        "local.supertoolbox.debug"
    } else {
        "local.supertoolbox"
    }
}

fn plain(path: &Path) -> io::Result<fs::Metadata> {
    let meta = fs::symlink_metadata(path)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(io::Error::other("无法迁移重解析点"));
        }
    }
    if !meta.is_file() && !meta.is_dir() {
        return Err(io::Error::other(format!(
            "无法安全复制特殊文件 {}",
            path.display()
        )));
    }
    Ok(meta)
}

type Manifest = BTreeMap<PathBuf, Vec<u8>>;

fn scan(root: &Path, relative: &Path, target: Option<&Path>, out: &mut Manifest) -> io::Result<()> {
    let source = root.join(relative);
    if plain(&source)?.is_dir() {
        if let Some(dest) = target {
            fs::create_dir_all(dest.join(relative))?;
        }
        out.insert(relative.into(), Vec::new());
        for entry in fs::read_dir(source)? {
            scan(root, &relative.join(entry?.file_name()), target, out)?;
        }
    } else {
        if let Some(dest) = target {
            let file = dest.join(relative);
            let mut input = fs::File::open(&source)?;
            let mut output = fs::File::create_new(file)?;
            io::copy(&mut input, &mut output)?;
            output.set_permissions(input.metadata()?.permissions())?;
            output.sync_all()?;
        }
        let mut file = fs::File::open(source)?;
        let mut hash = Context::new(&SHA256);
        let mut buffer = vec![0; 128 * 1024];
        loop {
            let n = file.read(&mut buffer)?;
            if n == 0 {
                break;
            }
            hash.update(&buffer[..n]);
        }
        out.insert(relative.into(), hash.finish().as_ref().to_vec());
    }
    Ok(())
}

fn snapshot(root: &Path, target: Option<&Path>, cache: bool) -> io::Result<Manifest> {
    let mut files = Manifest::new();
    if cache {
        // Never copy Chromium process locks, executable caches or crash reports.
        for name in [
            "Local Storage",
            "IndexedDB",
            "Session Storage",
            "WebStorage",
            "File System",
            "blob_storage",
        ] {
            if root.join(name).try_exists()? {
                scan(root, Path::new(name), target, &mut files)?;
            }
        }
    } else {
        scan(root, Path::new(""), target, &mut files)?;
    }
    Ok(files)
}

fn validate_data(dir: &Path, files: &Manifest) -> io::Result<()> {
    let error = |e: rusqlite::Error| io::Error::other(e);
    for path in files
        .keys()
        .filter(|p| p.extension().is_some_and(|s| s == "db"))
    {
        let db = Connection::open_with_flags(dir.join(path), OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(error)?;
        let result: String = db
            .query_row("PRAGMA quick_check", [], |row| row.get(0))
            .map_err(error)?;
        if result != "ok" {
            return Err(io::Error::other(format!(
                "数据库校验失败 {}",
                path.display()
            )));
        }
        if path == Path::new("accounts.db") {
            if !db.table_exists(None, "account_keys").map_err(error)? {
                return Err(io::Error::other("旧账号数据库缺少密钥记录"));
            }
            let secret = keys::Key::new(master::load(dir, false).map_err(io::Error::other)?);
            keys::recover(&db, &secret, "root").map_err(io::Error::other)?;
            let mut statement = db.prepare("SELECT id FROM account_keys").map_err(error)?;
            for id in statement
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(error)?
            {
                keys::recover(&db, &secret, &id.map_err(error)?).map_err(io::Error::other)?;
            }
        }
    }
    Ok(())
}

/// Only the current channel can publish its own default location. An existing
/// destination always wins. Explicit user paths bypass this function.
pub fn migrate(base: &Path, debug: bool, cache: bool, idle: impl Fn() -> bool) -> io::Result<()> {
    let suffix = if cache { "cef/Default" } else { "data" };
    let legacy = base.join(legacy_id(debug));
    let current = base.join(identifier(debug));
    let source = legacy.join(suffix);
    let dest = current.join(suffix);
    if !source.try_exists()? {
        return Ok(());
    }
    plain(&legacy)?;
    plain(&source)?;
    if cache {
        plain(&legacy.join("cef"))?;
    }
    fs::create_dir_all(&current)?;
    plain(&current)?;
    let parent = dest.parent().unwrap();
    fs::create_dir_all(parent)?;
    plain(parent)?;
    let lock = fs::File::options()
        .write(true)
        .create(true)
        .truncate(false)
        .open(current.join(".migration.lock"))?;
    lock.try_lock()
        .map_err(|_| io::Error::other("另一实例正在迁移数据"))?;
    if dest.try_exists()? {
        plain(&dest)?;
        if fs::read_dir(&dest)?.next().transpose()?.is_some() {
            return Ok(());
        }
    }
    if !idle() {
        return Err(io::Error::other("请先完全退出同渠道的 1.0.0，再重试升级"));
    }
    let stage = tempfile::Builder::new()
        .prefix(".super-toolbox-upgrade-")
        .tempdir_in(parent)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(stage.path(), fs::Permissions::from_mode(0o700))?;
    }
    let expected = snapshot(&source, Some(stage.path()), cache)?;
    if !cache && !expected.contains_key(Path::new("accounts.db")) && expected.len() > 1 {
        return Err(io::Error::other(
            "旧版数据目录缺少 accounts.db，请检查原数据",
        ));
    }
    if expected != snapshot(stage.path(), None, cache)? {
        return Err(io::Error::other("迁移副本校验失败"));
    }
    if !cache {
        validate_data(stage.path(), &expected)?;
    }
    if !idle() || expected != snapshot(&source, None, cache)? {
        return Err(io::Error::other("迁移期间旧版仍在写入，请退出旧版后重试"));
    }
    if dest.try_exists()? {
        fs::remove_dir(&dest)?;
    }
    fs::rename(stage.path(), dest)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(base: &Path, debug: bool) -> PathBuf {
        let dir = base.join(legacy_id(debug)).join("data");
        fs::create_dir_all(dir.join("user-data/sub")).unwrap();
        fs::write(dir.join("user-data/sub/mcp"), [debug as u8]).unwrap();
        let mut db = Connection::open(dir.join("accounts.db")).unwrap();
        db.execute_batch(
            "CREATE TABLE credentials(id TEXT PRIMARY KEY);INSERT INTO credentials VALUES('user')",
        )
        .unwrap();
        keys::initialize(&mut db, &dir).unwrap();
        dir
    }

    #[test]
    fn both_channels_keep_their_keys_source_and_newer_changes() {
        let root = tempfile::tempdir().unwrap();
        let base = root.path();
        for debug in [true, false] {
            let old = fixture(base, debug);
            let dest = base.join(identifier(debug)).join("data");
            let before = snapshot(&old, None, false).unwrap();
            assert!(migrate(base, debug, false, || false).is_err());
            assert!(!dest.exists());
            migrate(base, debug, false, || true).unwrap();
            assert_eq!(snapshot(&old, None, false).unwrap(), before);
            assert_eq!(
                master::load(&old, false).unwrap(),
                master::load(&dest, false).unwrap()
            );
            let path = dest.join("user-data/sub/mcp");
            assert_eq!(fs::read(&path).unwrap(), [debug as u8]);
            fs::write(&path, "new").unwrap();
            migrate(base, debug, false, || false).unwrap();
            assert_eq!(fs::read(&path).unwrap(), b"new");
        }
    }
    #[test]
    fn committed_wal_rows_and_read_only_files_survive() {
        let root = tempfile::tempdir().unwrap();
        let base = root.path();
        let old = fixture(base, false);
        let db = Connection::open(old.join("accounts.db")).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL; INSERT INTO credentials VALUES('wal')")
            .unwrap();
        assert!(old.join("accounts.db-wal").exists());
        let file = old.join("user-data/sub/mcp");
        let mut permissions = file.metadata().unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(file, permissions).unwrap();
        migrate(base, false, false, || true).unwrap();
        let dest = base.join(identifier(false)).join("data");
        assert!(dest
            .join("user-data/sub/mcp")
            .metadata()
            .unwrap()
            .permissions()
            .readonly());
        let copy = Connection::open(dest.join("accounts.db")).unwrap();
        let count: i64 = copy
            .query_row("SELECT count(*) FROM credentials WHERE id='wal'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(count, 1);
    }
    #[test]
    fn invalid_or_changing_copy_never_replaces_destination() {
        let root = tempfile::tempdir().unwrap();
        let base = root.path();
        let old = fixture(base, false);
        let dest = base.join(identifier(false)).join("data");
        let calls = std::cell::Cell::new(0);
        assert!(migrate(base, false, false, || {
            if calls.replace(1) == 1 {
                fs::write(old.join("changed"), "change").unwrap();
            }
            true
        })
        .is_err());
        assert!(!dest.exists());
        fs::remove_file(old.join(".accounts-master-test")).unwrap();
        assert!(migrate(base, false, false, || true).is_err());
        assert!(!dest.exists());
        fs::write(old.join("accounts.db"), b"broken").unwrap();
        assert!(migrate(base, false, false, || true).is_err());
        assert!(!dest.exists());
    }
    #[test]
    fn only_browser_storage_is_carried_forward() {
        let root = tempfile::tempdir().unwrap();
        let base = root.path();
        let from = base.join(legacy_id(true)).join("cef/Default");
        fs::create_dir_all(from.join("Local Storage")).unwrap();
        fs::write(from.join("Local Storage/test"), "saved").unwrap();
        fs::write(from.join("Cookies"), "not copied").unwrap();
        migrate(base, true, true, || true).unwrap();
        let dest = base.join(identifier(true)).join("cef/Default");
        assert!(!dest.join("Cookies").exists());
        assert_eq!(fs::read(dest.join("Local Storage/test")).unwrap(), b"saved");
        assert!(!base.join(identifier(false)).exists());
    }
}
