use rusqlite::{params_from_iter, types::Value as Sql, Connection, OpenFlags};
use serde_json::{json, Value};
use std::path::Path;

// Stage every SQLite snapshot before publishing any of them. The source can be
// live in WAL mode. No vault key or application-level decoding is needed here.
fn import(data: &Path, source: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let main = if source.is_dir() {
        source.join("app-store.db")
    } else {
        source.to_owned()
    };
    if !main.is_file() {
        return Err("缺少 app-store.db".into());
    }
    let parent = main.parent().ok_or("无效的 SQLite 目录")?;
    let temp = tempfile::tempdir_in(data)?;
    let mut staged = vec![];
    for (name, table) in [
        ("cache.db", "cache_entry"),
        ("media-meta.db", "media_item"),
        ("reading-progress.db", "document_progress"),
        ("app-store.db", "app_config"),
    ] {
        let src = if name == "app-store.db" {
            main.clone()
        } else {
            parent.join(name)
        };
        if !src.try_exists()? {
            continue;
        }
        if !src.is_file() || src.is_symlink() {
            return Err(format!("无效源文件 {name}").into());
        }
        for suffix in ["", "-wal", "-shm", "-journal"] {
            if data.join(format!("{name}{suffix}")).try_exists()? {
                return Err(format!("目标 {name} 已存在，拒绝覆盖").into());
            }
        }
        let db = Connection::open_with_flags(src, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let tmp = temp.path().join(name);
        db.backup("main", &tmp, None)?;
        let copy = Connection::open(&tmp)?;
        copy.execute_batch("PRAGMA trusted_schema=OFF;")?;
        let valid: String = copy.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
        let count: i64 = copy.query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
            [],
            |r| r.get(0),
        )?;
        if valid != "ok" || count > 0 && !copy.table_exists(None, table)? {
            return Err(format!("{name} 结构或完整性检查失败").into());
        }
        if name == "app-store.db" {
            copy.prepare("SELECT id,content FROM app_config")?;
            copy.prepare("SELECT id,ciphertext FROM cipher_store")?;
            if copy.query_row(
                "SELECT EXISTS(SELECT 1 FROM app_config WHERE id='user_data_key_version')",
                [],
                |r| r.get::<_, bool>(0),
            )? {
                return Err(
                    "已采用账号加密的工作区不能单独导入 SQLite，请使用 .ntshare 分享文件".into(),
                );
            }
        }
        drop(copy);
        staged.push((tmp, data.join(name)));
    }
    let mut published = vec![];
    for (src, dst) in staged {
        if let Err(e) = std::fs::hard_link(src, &dst) {
            for dest in published {
                let _ = std::fs::remove_file(dest);
            }
            return Err(e.into());
        }
        published.push(dst);
    }
    Ok(())
}
#[test]
fn import_four_live_databases() {
    let src = tempfile::tempdir().unwrap();
    let dst = tempfile::tempdir().unwrap();
    let mut live = vec![];
    for (name, table) in [
        ("app-store", "app_config"),
        ("cache", "cache_entry"),
        ("media-meta", "media_item"),
        ("reading-progress", "document_progress"),
    ] {
        let db = Connection::open(src.path().join(format!("{name}.db"))).unwrap();
        db.execute_batch(&format!("PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0;CREATE TABLE {table}(id TEXT,content BLOB);CREATE TABLE cipher_store(id TEXT,ciphertext TEXT);INSERT INTO {table} VALUES('fixture',X'0001FF');")).unwrap();
        live.push((name, table, db));
    }
    import(dst.path(), src.path()).unwrap();
    for (name, table, _) in &live {
        let copy = Connection::open(dst.path().join(format!("{name}.db"))).unwrap();
        let bytes: Vec<u8> = copy
            .query_row(&format!("SELECT content FROM {table}"), [], |r| r.get(0))
            .unwrap();
        assert_eq!(bytes, [0, 1, 255]);
    }
    assert!(import(dst.path(), src.path()).is_err());
    let empty = tempfile::tempdir().unwrap();
    live[0]
        .2
        .execute(
            "INSERT INTO app_config VALUES('user_data_key_version','1')",
            [],
        )
        .unwrap();
    assert!(import(empty.path(), src.path())
        .unwrap_err()
        .to_string()
        .contains(".ntshare"));
    assert!(std::fs::read_dir(empty.path()).unwrap().next().is_none());
}

// Use SQLite backup so committed WAL frames are included. Never apply migrations to the source.
pub fn open(data: &Path, allow_import: bool) -> Result<Connection, String> {
    let path = data.join("app-store.db");
    if let Some(source) = std::env::var_os("NODE_TOOLS_IMPORT_SQLITE").filter(|_| allow_import) {
        import(data, Path::new(&source)).map_err(|e| e.to_string())?;
    }
    let db = Connection::open(&path).map_err(|e| e.to_string())?;
    db.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(|e| e.to_string())?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;")
        .map_err(|e| e.to_string())?;
    Ok(db)
}
pub fn execute(db: &Connection, op: &str, sql: &str, args: &str) -> Result<Value, String> {
    if op == "exec" {
        db.execute_batch(sql).map_err(|e| e.to_string())?;
        return Ok(Value::Null);
    }
    let args: Vec<Value> = serde_json::from_str(args).map_err(|e| e.to_string())?;
    let params = args
        .into_iter()
        .map(|v| match v {
            Value::Null => Ok(Sql::Null),
            Value::String(s) => Ok(Sql::Text(s)),
            Value::Number(n) => Ok(n
                .as_i64()
                .map(Sql::Integer)
                .unwrap_or_else(|| Sql::Real(n.as_f64().unwrap()))),
            Value::Bool(b) => Ok(Sql::Integer(b.into())),
            _ => Err("不支持的 SQL 参数"),
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut stmt = db.prepare_cached(sql).map_err(|e| e.to_string())?;
    if op == "run" {
        let changes = stmt
            .execute(params_from_iter(params))
            .map_err(|e| e.to_string())?;
        return Ok(json!({"changes":changes,"lastInsertRowid":db.last_insert_rowid()}));
    }
    let names: Vec<_> = stmt.column_names().into_iter().map(str::to_owned).collect();
    let mut rows = stmt
        .query(params_from_iter(params))
        .map_err(|e| e.to_string())?;
    let mut result = vec![];
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let mut v = json!({});
        for (idx, name) in names.iter().enumerate() {
            v[name] = match row.get::<_, Sql>(idx).map_err(|e| e.to_string())? {
                Sql::Null => Value::Null,
                Sql::Integer(n) => json!(n),
                Sql::Real(n) => json!(n),
                Sql::Text(s) => Value::String(s),
                Sql::Blob(_) => return Err("不支持 BLOB".into()),
            }
        }
        if op == "get" {
            return Ok(v);
        }
        result.push(v);
    }
    Ok(if op == "get" {
        Value::Null
    } else {
        Value::Array(result)
    })
}

// An unversioned workspace must never be initialized with a new account key.
pub(crate) fn check_workspace(dir: &Path) -> Result<(), String> {
    let path = dir.join("app-store.db");
    if !path.try_exists().map_err(|e| e.to_string())? {
        return Ok(());
    }
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    if db
        .query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table')",
            [],
            |r| r.get::<_, bool>(0),
        )
        .map_err(|e| e.to_string())?
    {
        return Ok(());
    }
    if !db.table_exists(None, "app_config").map_err(|e|e.to_string())? ||
        !db.query_row("SELECT EXISTS(SELECT 1 FROM app_config WHERE id='user_data_key_version' AND content='1')", [], |r|r.get::<_,bool>(0)).map_err(|e|e.to_string())? {
        return Err("该目录不是用户级加密工作区。请保留原目录，在全新工作区中导入 .ntshare 备份。".into());
    }
    Ok(())
}
