mod chunks;
// JSON editor text is opaque: preserve whitespace, invalid drafts and large
// integer tokens without serializing the whole file through a script engine.
use super::{error, success, trim};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::{json, Value};

const META: &str = "id,update_at,name,large,octet_length(json_text)";
fn meta(row: &Row<'_>) -> rusqlite::Result<Value> {
    let mut item = json!({"id":row.get::<_,String>(0)?,"update_at":row.get::<_,i64>(1)?,"name":row.get::<_,String>(2)?});
    if let Some(raw) = row.get::<_, Option<String>>(3)?.filter(|s| !s.is_empty()) {
        item["large"] = serde_json::from_str(&raw).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, Box::new(e))
        })?;
    } else {
        item["bytes"] = json!(row.get::<_, i64>(4)?);
    }
    Ok(item)
}
fn file(db: &Connection, id: &str) -> rusqlite::Result<Value> {
    let data = db
        .query_row(
            &format!("SELECT {META},json_text FROM json_edit WHERE id=?"),
            [id],
            |row| {
                let mut data = meta(row)?;
                data["json_text"] = Value::String(row.get(5)?);
                Ok(data)
            },
        )
        .optional()?;
    Ok(data
        .map(success)
        .unwrap_or_else(|| error(404, "文件不存在")))
}
fn store_active(db: &Connection, id: &str) -> rusqlite::Result<()> {
    db.execute("INSERT INTO app_config(id,update_at,content,note) VALUES('json_editor_active_file_id',unixepoch(),?,'JSON 编辑器当前打开的文件 id') ON CONFLICT(id) DO UPDATE SET content=excluded.content,update_at=excluded.update_at,note=excluded.note",[id])?;
    Ok(())
}
fn active(db: &Connection) -> rusqlite::Result<String> {
    let raw = db
        .query_row(
            "SELECT content FROM app_config WHERE id='json_editor_active_file_id'",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .unwrap_or_default();
    Ok(trim(&raw).to_owned())
}
fn exists(db: &Connection, id: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM json_edit WHERE id=?)",
        [id],
        |r| r.get(0),
    )
}
fn version(text: &str) -> String {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    URL_SAFE_NO_PAD.encode(ring::digest::digest(&ring::digest::SHA256, text.as_bytes()))
}

// JS offsets count UTF-16 code units. Reject boundaries inside a surrogate pair.
fn boundary(text: &str, mut units: usize) -> Option<usize> {
    if units > text.len() {
        return None;
    }
    if text.is_ascii() {
        return Some(units);
    }
    for (byte, c) in text.char_indices() {
        if units == 0 {
            return Some(byte);
        }
        units = units.checked_sub(c.len_utf16())?;
    }
    (units == 0).then_some(text.len())
}

fn apply_change(mut old: String, change: &Value) -> Option<String> {
    let from = usize::try_from(change["from"].as_u64()?).ok()?;
    let to = usize::try_from(change["to"].as_u64()?).ok()?;
    let replacement = change["text"].as_str()?;
    let start = boundary(&old, from)?;
    let end = start + boundary(&old[start..], to.checked_sub(from)?)?;
    if old.len() - (end - start) + replacement.len() > 32 * 1024 * 1024 {
        return None;
    }
    old.replace_range(start..end, replacement);
    Some(old)
}

fn edit(db: &Connection, method: &str, id: &str, b: &Value) -> rusqlite::Result<Value> {
    let create = method == "POST";
    let change = b.get("change");
    let mut text = b["json_text"].as_str();
    let patched;
    if change.is_some() && (create || b.get("json_text").is_some() || !b["textVersion"].is_string())
    {
        return Ok(error(400, "增量保存参数无效"));
    }
    if create {
        if id.is_empty() {
            return Ok(error(400, "id 不能为空"));
        }
        if exists(db, id)? {
            return Ok(error(400, "文件 id 已存在"));
        }
        if db.query_row(
            "SELECT EXISTS(SELECT 1 FROM json_edit_upload WHERE id=?)",
            [id],
            |r| r.get::<_, bool>(0),
        )? {
            return Ok(error(409, "文件正在上传"));
        }
    } else {
        let Some(large) = db
            .query_row(
                "SELECT coalesce(large,'')<>'' FROM json_edit WHERE id=?",
                [id],
                |r| r.get::<_, bool>(0),
            )
            .optional()?
        else {
            return Ok(error(404, "文件不存在"));
        };
        if change.is_none() && b.get("name").is_none() && b.get("json_text").is_none() {
            return Ok(error(400, "没有可更新的字段"));
        }
        if large && (text.is_some() || change.is_some()) {
            return Ok(error(409, "分块文件只能按页保存"));
        }
        if let Some(expected) = b.get("textVersion") {
            let old: String =
                db.query_row("SELECT json_text FROM json_edit WHERE id=?", [id], |row| {
                    row.get(0)
                })?;
            if expected.as_str() != Some(version(&old).as_str()) {
                return Ok(error(409, "文件已变更，请先复制当前草稿再重新打开"));
            }
            if let Some(delta) = change {
                let Some(next) = apply_change(old, delta) else {
                    return Ok(error(400, "增量保存范围无效"));
                };
                patched = next;
                text = Some(&patched);
            }
        }
    }
    if text.is_none() && (create || b.get("json_text").is_some()) {
        return Ok(error(400, "json_text 不能为空"));
    }
    let name = b["name"].as_str().map(trim);
    if create || name.is_some() {
        let n = name.unwrap_or("");
        if n.is_empty() {
            return Ok(error(400, "文件名不能为空"));
        }
        if n.encode_utf16().count() > 255 {
            return Ok(error(400, "文件名过长"));
        }
    }
    if create {
        db.execute(
            "INSERT INTO json_edit(id,update_at,name,json_text) VALUES(?,unixepoch(),?,?)",
            params![id, name, text],
        )?;
    } else {
        db.execute("UPDATE json_edit SET update_at=unixepoch(),name=coalesce(?,name),json_text=coalesce(?,json_text) WHERE id=?",params![name,text,id])?;
    }
    if b["ack"] == true {
        let mut info = db.query_row(
            &format!("SELECT {META} FROM json_edit WHERE id=?"),
            [id],
            meta,
        )?;
        if let Some(value) = text {
            info["textVersion"] = version(value).into();
        }
        return Ok(success(info));
    }
    file(db, id)
}
fn run(db: &Connection, method: &str, path: &str, id: &str, b: &Value) -> rusqlite::Result<Value> {
    if path
        .strip_prefix("files/")
        .is_some_and(|key| key.ends_with("/preferences"))
    {
        if method == "PUT" {
            let Some(prefs) = b.get("prefs") else {
                return Ok(error(400, "缺少偏好设置"));
            };
            if db.execute(
                "UPDATE json_edit SET prefs=? WHERE id=?",
                params![prefs.to_string(), id],
            )? == 0
            {
                return Ok(error(404, "文件不存在"));
            }
            return Ok(success(json!({"prefs":prefs})));
        }
        let Some(raw) = db
            .query_row("SELECT prefs FROM json_edit WHERE id=?", [id], |row| {
                row.get::<_, Option<String>>(0)
            })
            .optional()?
        else {
            return Ok(error(404, "文件不存在"));
        };
        let prefs = raw.and_then(|s| serde_json::from_str::<Value>(&s).ok());
        return Ok(success(json!({"prefs":prefs})));
    }
    match (method, path) {
        ("GET", "files") => {
            let cutoff = db.query_row("SELECT unixepoch()-86400", [], |r| r.get::<_, i64>(0))?;
            if db.query_row(
                "SELECT EXISTS(SELECT 1 FROM json_edit_upload WHERE touched<?)",
                [cutoff],
                |r| r.get::<_, bool>(0),
            )? {
                db.execute("DELETE FROM json_edit_chunk WHERE file_id IN (SELECT id FROM json_edit_upload WHERE touched<?)",[cutoff])?;
                db.execute("DELETE FROM json_edit_upload WHERE touched<?", [cutoff])?;
            }
            let mut stmt = db.prepare(&format!(
                "SELECT {META} FROM json_edit ORDER BY update_at DESC"
            ))?;
            let rows = stmt.query_map([], meta)?.collect::<Result<Vec<_>, _>>()?;
            Ok(success(Value::Array(rows)))
        }
        ("DELETE", "files") => {
            db.execute_batch(
                "DELETE FROM json_edit_chunk;DELETE FROM json_edit_upload;DELETE FROM json_edit;",
            )?;
            store_active(db, "")?;
            Ok(success(json!({"ok":true})))
        }
        ("POST", "files") => edit(db, method, trim(b["id"].as_str().unwrap_or("")), b),
        (_, "active") => {
            if method == "PUT" {
                if b.get("activeFileId").is_none() {
                    return Ok(error(400, "activeFileId is required"));
                }
                let value = b["activeFileId"].as_str().unwrap_or("");
                if !value.is_empty() && !exists(db, value)? {
                    return Ok(error(400, "文件不存在"));
                }
                store_active(db, value)?;
            }
            let mut value = active(db)?;
            if !value.is_empty() && !exists(db, &value)? {
                store_active(db, "")?;
                value.clear();
            }
            Ok(success(
                json!({"activeFileId":(!value.is_empty()).then_some(value)}),
            ))
        }
        ("GET", _) => file(db, id),
        ("PUT", _) => edit(db, method, id, b),
        ("DELETE", _) => {
            if db.execute("DELETE FROM json_edit WHERE id=?", [id])? == 0 {
                return Ok(error(404, "文件不存在"));
            }
            if active(db)? == id {
                store_active(db, "")?;
            }
            Ok(success(json!({"ok":true})))
        }
        _ => unreachable!(),
    }
}
pub(super) fn dispatch(db: &Connection, req: &Value) -> Option<Result<Value, String>> {
    if req.get("op").is_some() {
        return None;
    }
    let path = req["path"].as_str()?.strip_prefix("jsonEditor/")?;
    let method = req["method"].as_str()?;
    let body = &req["body"];
    if let Some(p) = path.strip_prefix("large/") {
        return chunks::dispatch(db, method, p, body);
    }
    let id = match (method, path) {
        ("GET" | "PUT", "active") | ("GET" | "POST" | "DELETE", "files") => "",
        ("GET" | "PUT" | "DELETE", p) => {
            let key = p.strip_prefix("files/")?;
            let key = if method != "DELETE" {
                key.strip_suffix("/preferences").unwrap_or(key)
            } else {
                key
            };
            if key.is_empty() || key.contains(['/', '%']) {
                return None;
            }
            key
        }
        _ => return None,
    };
    if matches!(method, "POST" | "PUT")
        && (!body.is_object()
            || ["name", "json_text", "id", "activeFileId"]
                .iter()
                .any(|k| body.get(k).is_some_and(|v| !v.is_string() && !v.is_null()))
            || method == "PUT" && body.get("name") == Some(&Value::Null))
    {
        return None;
    }
    let execute = || -> rusqlite::Result<Value> {
        let tx = db.unchecked_transaction()?;
        let mut result = run(&tx, method, path, id, body)?;
        if method == "GET" && !id.is_empty() && req["query"]["version"] == "1" {
            let info = &mut result["response"]["result"];
            if let Some(raw) = info["json_text"].as_str() {
                info["textVersion"] = version(raw).into();
            }
        }
        if result["response"]["success"] == true {
            tx.commit()?;
        }
        Ok(result)
    };
    Some(Ok(execute().unwrap_or_else(|e| error(500, &e.to_string()))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versioned_change_preserves_utf8_and_rejects_stale_writes() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE json_edit(id TEXT PRIMARY KEY,name TEXT,update_at INTEGER,json_text TEXT,large TEXT);
            CREATE TABLE json_edit_upload(id TEXT);").unwrap();
        let raw = " 😺 9007199254740993 \r\n";
        let call = |method: &str, path: &str, body: Value| {
            dispatch(
                &db,
                &json!({"method":method,"path":path,"body":body,"query":{"version":"1"}}),
            )
            .unwrap()
            .unwrap()["response"]
                .clone()
        };
        let created = call(
            "POST",
            "jsonEditor/files",
            json!({"name":"a","id":"a","json_text":raw,"ack":true}),
        );
        let path = "jsonEditor/files/a";
        let read = call("GET", path, Value::Null);
        let ver = &read["result"]["textVersion"];
        assert_eq!(ver, &version(raw));
        assert_eq!(created["result"]["textVersion"], *ver);
        assert!(created["result"].get("json_text").is_none());
        for (from, to) in [(1, 2), (3, 2), (0, 999)] {
            assert_eq!(
                call(
                    "PUT",
                    path,
                    json!({"textVersion":ver,"change":{"from":from,"to":to,"text":"!"}})
                )["code"],
                400
            );
        }
        let patch = json!({"textVersion":ver,"change":{"from":1,"to":3,"text":"中文"},"ack":true});
        let saved = call("PUT", path, patch.clone());
        assert_eq!(saved["code"], 200);
        assert!(saved["result"].get("json_text").is_none());
        assert_eq!(call("PUT", path, patch)["code"], 409);
        assert_eq!(
            call("PUT", path, json!({"textVersion":ver,"json_text":"stale"}))["code"],
            409
        );
        assert_eq!(
            call("GET", path, Value::Null)["result"]["json_text"],
            raw.replace('😺', "中文")
        );
        assert_eq!(
            call("PUT", path, json!({"json_text":"legacy"}))["result"]["json_text"],
            "legacy"
        );
    }
}
