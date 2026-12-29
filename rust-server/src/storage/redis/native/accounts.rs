use super::{local, profile, trim_key, Crypto, Failure, Outcome};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

impl From<rusqlite::Error> for Failure {
    fn from(e: rusqlite::Error) -> Self {
        Self(500, e.to_string())
    }
}

pub(super) enum Change<'a> {
    Create,
    Update(&'a str),
    Delete(&'a str),
}
pub(super) fn change<'a>(path: &'a str, b: &Value) -> Option<Change<'a>> {
    let action = if path == "redis/connections" {
        Change::Create
    } else {
        let (id, op) = path.strip_prefix("redis/connections/")?.split_once('/')?;
        if !local(id) {
            return None;
        }
        match op {
            "delete" => return Some(Change::Delete(id)),
            "update" => Change::Update(id),
            _ => return None,
        }
    };
    if !b["name"].is_string()
        || !b["host"].is_string()
        || ["username", "password", "keyDelimiter"]
            .iter()
            .any(|k| b.get(*k).is_some_and(|v| !v.is_string()))
        || ["db", "port"].iter().any(|k| {
            b.get(*k)
                .is_some_and(|v| v.as_u64().and_then(super::db_index).is_none())
        })
        || b.get("tls").is_some_and(|v| !v.is_boolean())
    {
        return None;
    }
    Some(action)
}

fn absent() -> Failure {
    Failure(404, "连接不存在".into())
}
pub(super) fn save(
    db: &Connection,
    material: &str,
    action: Change<'_>,
    b: &Value,
) -> Outcome<Value> {
    let tx = db.unchecked_transaction()?;
    let (id, old) = match action {
        Change::Delete(id) => {
            if tx.execute("DELETE FROM redis_account WHERE id=?", [id])? == 0 {
                return Err(absent());
            }
            tx.commit()?;
            return Ok(Value::Null);
        }
        Change::Update(id) => {
            let old = tx
                .query_row("SELECT * FROM redis_account WHERE id=?", [id], |r| {
                    Ok((
                        profile(r)?,
                        r.get::<_, String>("username_enc")?,
                        r.get::<_, String>("password_enc")?,
                    ))
                })
                .optional()?
                .ok_or_else(absent)?;
            (id.to_owned(), Some(old))
        }
        Change::Create => (crate::storage::native::next_id()?, None),
    };
    let name = trim_key(b["name"].as_str().unwrap());
    if tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM redis_account WHERE name=? AND id!=?)",
        params![name, id],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(Failure(400, "连接名称已存在".into()));
    }
    let prior = old.as_ref().map(|r| &r.0).unwrap_or(&Value::Null);
    let delimiter = match b["keyDelimiter"].as_str().map(trim_key) {
        None => prior["keyDelimiter"].as_str(),
        Some("" | ":") => None,
        Some(s) if s.encode_utf16().count() > 4 => {
            return Err(Failure(400, "Key 分隔符长度不能超过 4".into()))
        }
        Some(s) => Some(s),
    };
    let crypto = Crypto::default();
    let encrypt = |plain: &str, existing: Option<&String>| -> Outcome<String> {
        let value = match existing {
            Some(enc) if plain.is_empty() => {
                crypto.call("decrypt", enc.clone(), material.into())?
            }
            _ => plain.into(),
        };
        Ok(crypto.call("encrypt", value, material.into())?)
    };
    let username = encrypt(
        trim_key(b["username"].as_str().unwrap_or_default()),
        old.as_ref().map(|r| &r.1),
    )?;
    let password = encrypt(
        b["password"].as_str().unwrap_or_default(),
        old.as_ref().map(|r| &r.2),
    )?;
    let host = trim_key(b["host"].as_str().unwrap());
    let port = b["port"]
        .as_i64()
        .filter(|p| *p != 0)
        .or_else(|| prior["port"].as_i64())
        .unwrap_or(6379);
    let index = b["db"]
        .as_i64()
        .or_else(|| prior["db"].as_i64())
        .unwrap_or(0);
    let tls = b["tls"].as_bool().unwrap_or(prior["tls"] == true);
    let sql = if old.is_some() {
        "UPDATE redis_account SET update_at=unixepoch(),name=?,host=?,port=?,db=?,tls=?,key_delimiter=?,username_enc=?,password_enc=? WHERE id=?"
    } else {
        "INSERT INTO redis_account(update_at,name,host,port,db,tls,key_delimiter,username_enc,password_enc,id) VALUES(unixepoch(),?,?,?,?,?,?,?,?,?)"
    };
    tx.execute(
        sql,
        params![name, host, port, index, tls, delimiter, username, password, id],
    )?;
    let result = tx.query_row("SELECT * FROM redis_account WHERE id=?", [id], profile)?;
    tx.commit()?;
    Ok(result)
}

pub(super) fn preference(db: &Connection, path: &str, write: bool, body: &Value) -> Outcome<Value> {
    let filter = path == "vault/redis-key-filter";
    let (id, note) = if filter {
        ("redis_key_filter_preference", "Redis Keys 搜索值及锁定状态")
    } else {
        ("redis_selected_db_preferences", "Redis 连接最近选择的 DB")
    };
    let stored;
    let input = if write {
        body
    } else {
        let raw = db
            .query_row("SELECT content FROM app_config WHERE id=?", [id], |r| {
                r.get::<_, String>(0)
            })
            .optional()?;
        stored = raw
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .unwrap_or(Value::Null);
        &stored
    };
    let value = if filter {
        if write && (!input["locked"].is_boolean() || !input["value"].is_string()) {
            return Err(Failure(400, "Redis 搜索偏好格式无效".into()));
        }
        let value = input["value"].as_str().unwrap_or_default();
        if write && value.encode_utf16().count() > 512 {
            return Err(Failure(400, "Redis 搜索值最多 512 个字符".into()));
        }
        json!({"locked":input["locked"]==true,"value":value})
    } else {
        if write && !input.is_object() {
            return Err(Failure(400, "Redis DB 偏好格式无效".into()));
        }
        let mut normalized = json!({});
        let mut add = |key: &str, db: &Value| {
            if db.as_f64().is_some_and(|n| n >= 0. && n.fract() == 0.) {
                normalized[key] = db.clone();
            }
        };
        if let Some(map) = input.as_object() {
            for (key, db) in map {
                add(key, db);
            }
        } else if let Some(list) = input.as_array() {
            for (i, db) in list.iter().enumerate() {
                add(&i.to_string(), db);
            }
        }
        normalized
    };
    if !write {
        return Ok(value);
    }
    db.execute("INSERT INTO app_config(id,update_at,content,note) VALUES(?,unixepoch(),?,?) ON CONFLICT(id) DO UPDATE SET update_at=excluded.update_at,content=excluded.content,note=excluded.note",params![id,value.to_string(),note])?;
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preserve_encrypted_credentials_and_reject_invalid_edits() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE redis_account(id TEXT PRIMARY KEY,name TEXT UNIQUE,host TEXT,port INTEGER,db INTEGER,tls INTEGER,key_delimiter TEXT,update_at INTEGER,username_enc TEXT,password_enc TEXT)").unwrap();
        let input = json!({"host":" localhost ","name":" entry ","db":2,"tls":true,"username":" account ","password":" sample ","keyDelimiter":"**"});
        let created = save(&db, "example", Change::Create, &input).unwrap();
        let id = created["id"].as_str().unwrap();
        assert!(local(id));
        assert_eq!(created["port"], 6379);
        assert_eq!(created["name"], "entry");
        assert_eq!(created["host"], "localhost");
        assert!(created.get("password").is_none());
        assert_eq!(
            save(&db, "example", Change::Create, &input).unwrap_err().0,
            400
        );
        assert_eq!(
            save(
                &db,
                "example",
                Change::Update(id),
                &json!({"name":"bad","host":"localhost","keyDelimiter":"🙂🙂🙂"})
            )
            .unwrap_err()
            .0,
            400
        );
        assert_eq!(super::super::profiles(&db).unwrap(), [created.clone()]);
        let updated = save(
            &db,
            "example",
            Change::Update(id),
            &json!({"name":"renamed","host":"localhost","password":"","username":" "}),
        )
        .unwrap();
        assert_eq!(updated["keyDelimiter"], "**");
        assert_eq!(updated["db"], 2);
        assert_eq!(updated["tls"], true);
        let cfg = super::super::credentials(&db, &Crypto::default(), "example", id).unwrap();
        assert_eq!(cfg["username"], "account");
        assert_eq!(cfg["password"], " sample ");
        assert!(change("redis/connections/share-1/delete", &Value::Null).is_none());
        save(&db, "example", Change::Delete(id), &Value::Null).unwrap();
        assert_eq!(
            save(&db, "example", Change::Delete(id), &Value::Null)
                .unwrap_err()
                .0,
            404
        );
    }
    #[test]
    fn preference_filters_invalid_indices_and_limits_utf16_units() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE app_config(id TEXT PRIMARY KEY,update_at INTEGER,content TEXT,note TEXT)",
        )
        .unwrap();
        let selected = "vault/redis-selected-dbs";
        preference(&db, selected, true, &json!({"a":2,"b":-1,"c":0.5,"d":"2"})).unwrap();
        assert_eq!(
            preference(&db, selected, false, &Value::Null).unwrap(),
            json!({"a":2})
        );
        let filter = "vault/redis-key-filter";
        let input = json!({"locked":true,"value":"🙂".repeat(256)});
        preference(&db, filter, true, &input).unwrap();
        assert_eq!(
            preference(
                &db,
                filter,
                true,
                &json!({"locked":false,"value":"🙂".repeat(257)})
            )
            .unwrap_err()
            .0,
            400
        );
        assert_eq!(preference(&db, filter, false, &Value::Null).unwrap(), input);
    }
}
