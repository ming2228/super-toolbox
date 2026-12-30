// The SQL and additive migrations are shared with the legacy JS adapter.
// Only compiled-in identifiers are interpolated. Workspace values are bound.
use super::{Host, WorkerKind};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashSet;

#[derive(serde::Deserialize)]
struct Schema {
    schema: String,
    columns: Vec<[String; 3]>,
}

fn inherits(db: &Connection, table: &str, parent: &str, stage: &str) -> rusqlite::Result<()> {
    let flag = format!("inherit_{stage}");
    let skip = format!("skip_inherit_{stage}_json");
    let mut stmt = db.prepare(&format!(
        "SELECT id,collection_id,{parent} FROM {table} WHERE {flag}=0 AND {skip} IN ('[]','')"
    ))?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut lookup = db.prepare_cached("SELECT parent_id FROM http_folder WHERE id=?")?;
    for (id, collection, mut next) in rows {
        let mut seen = HashSet::new();
        let mut chain = vec![collection];
        while let Some(folder) = next {
            if folder.is_empty() || !seen.insert(folder.clone()) {
                break;
            }
            next = lookup
                .query_row([&folder], |r| r.get(0))
                .optional()?
                .flatten();
            chain.push(folder);
        }
        db.execute(
            &format!("UPDATE {table} SET {skip}=?,{flag}=1 WHERE id=?"),
            params![serde_json::json!(chain).to_string(), id],
        )?;
    }
    Ok(())
}

fn migrate(db: &Connection) -> rusqlite::Result<()> {
    static DDL: std::sync::LazyLock<Schema> = std::sync::LazyLock::new(|| {
        serde_json::from_str(include_str!(concat!(env!("OUT_DIR"), "/schema.json")))
            .expect("embedded schema")
    });
    db.execute_batch(&DDL.schema)?;
    let has = |table: &str, name: &str| {
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?) WHERE name=?)",
            [table, name],
            |r| r.get::<_, bool>(0),
        )
    };
    for [table, name, ddl] in &DDL.columns {
        if !has(table, name)? {
            db.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {name} {ddl}"))?;
        }
    }
    for name in ["has_username", "has_password"] {
        if has("redis_account", name)? {
            db.execute_batch(&format!("ALTER TABLE redis_account DROP COLUMN {name}"))?;
        }
    }
    for stage in ["pre", "post"] {
        inherits(db, "http_folder", "parent_id", stage)?;
        inherits(db, "http_request", "folder_id", stage)?;
    }
    db.execute_batch("UPDATE http_request_case SET method=(SELECT method FROM http_request WHERE id=http_request_case.request_id),url=(SELECT url FROM http_request WHERE id=http_request_case.request_id) WHERE EXISTS(SELECT 1 FROM http_request WHERE id=http_request_case.request_id);
    UPDATE loop_data.loop_run SET finished_order=0 WHERE finished_order IS NULL;")?;
    for (id, content, note) in [
        (
            "user_key_enabled",
            "0",
            "1 用户已启用密钥、0 用户未启用密钥",
        ),
        (
            "json_editor_active_file_id",
            "",
            "JSON 编辑器当前打开的文件 id",
        ),
        (
            "quick_sql_active_project_id",
            "",
            "快速 SQL 当前活动项目 id",
        ),
        (
            "quick_sql_active_snippet_id",
            "",
            "快速 SQL 当前活动语句 id",
        ),
    ] {
        db.execute(
            "INSERT OR IGNORE INTO app_config(id,update_at,content,note) VALUES(?,unixepoch(),?,?)",
            [id, content, note],
        )?;
    }
    db.execute("UPDATE app_config SET content=coalesce(nullif(content,''),'0'),note=coalesce(nullif(note,''),'1 用户已启用密钥、0 用户未启用密钥'),update_at=unixepoch() WHERE id='user_key_enabled' AND (coalesce(content,'')='' OR coalesce(note,'')='')",[])?;
    Ok(())
}

pub(super) fn initialize(host: &Host) -> Result<(), String> {
    let primary = host.kind == WorkerKind::Primary;
    let db = rusqlite::Transaction::new_unchecked(
        &host.db,
        if primary {
            rusqlite::TransactionBehavior::Immediate
        } else {
            rusqlite::TransactionBehavior::Deferred
        },
    )
    .map_err(|e| e.to_string())?;
    if primary {
        migrate(&db).map_err(|e| e.to_string())?;
    }
    if let Some(key) = host.user_key.as_ref() {
        let material: String = key.iter().map(|b| format!("{b:02x}")).collect();
        const CANARY: &str = "node-tools-key-canary-v1";
        let version = db
            .query_row(
                "SELECT content FROM app_config WHERE id='user_data_key_version'",
                [],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        match version.as_deref() {
            None if primary => {
                let encrypted = host.keys.call("encrypt", CANARY.into(), material)?;
                db.execute("INSERT INTO cipher_store(id,update_at,ciphertext) VALUES('test',unixepoch(),?)",[encrypted]).map_err(|e|e.to_string())?;
                db.execute_batch("UPDATE app_config SET content='1',update_at=unixepoch() WHERE id='user_key_enabled';
                    INSERT INTO app_config(id,update_at,content,note) VALUES('user_data_key_version',unixepoch(),'1','用户数据密钥版本');").map_err(|e|e.to_string())?;
            }
            Some("1") => {
                let encrypted=db.query_row("SELECT ciphertext FROM cipher_store WHERE id='test' AND EXISTS(SELECT 1 FROM app_config WHERE id='user_key_enabled' AND content='1')",[],|r|r.get(0)).map_err(|_|"用户数据密钥校验失败")?;
                if host.keys.call("decrypt", encrypted, material)? != CANARY {
                    return Err("用户数据密钥校验失败".into());
                }
            }
            _ => return Err("不支持的用户数据密钥版本".into()),
        }
        host.keys.clear();
    }
    db.commit().map_err(|e| e.to_string())
}

#[test]
fn json_editor_migration_keeps_old_drafts_and_accepts_duplicate_names() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "ATTACH DATABASE ':memory:' AS loop_data;
        CREATE TABLE loop_data.loop_run(finished_order INTEGER);
        CREATE TABLE json_edit(id TEXT PRIMARY KEY,update_at INTEGER,name TEXT,json_text TEXT);
        CREATE UNIQUE INDEX idx_json_edit_name ON json_edit(name);
        INSERT INTO json_edit VALUES('old',5,'same','  invalid draft  ');",
    )
    .unwrap();
    migrate(&db).unwrap();
    db.execute(
        "INSERT INTO json_edit(id,update_at,name,json_text) VALUES('new',6,'same','[]')",
        [],
    )
    .unwrap();
    migrate(&db).unwrap();
    assert_eq!(
        db.query_row(
            "SELECT json_text FROM json_edit WHERE id='old' AND prefs IS NULL AND update_at=5",
            [],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "  invalid draft  "
    );
}
