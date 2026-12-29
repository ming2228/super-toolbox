// Local-only settings. Virtual environments still use the collaboration layer.
use super::*;

fn normalize(b: &Value) -> Value {
    let format = b.get("format").unwrap_or(&Value::Null);
    if b.get("format").is_some()
        && !matches!(format.as_str(), Some("none" | "jpeg" | "png" | "webp"))
    {
        return normalize(&Value::Null);
    }
    let quality = |key: &str| {
        b[key]
            .as_f64()
            .filter(|n| n.fract() == 0.0 && (1.0..=100.0).contains(n))
            .unwrap_or(100.0) as i32
    };
    let matte = b["matteColor"]
        .as_str()
        .map(trim)
        .filter(|s| {
            s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|b| b.is_ascii_hexdigit())
        })
        .unwrap_or("#ffffff")
        .to_ascii_lowercase();
    json!({"format":format.as_str().unwrap_or("none"),"jpegQuality":quality("jpegQuality"),"webpQuality":quality("webpQuality"),"matteColor":matte,"webpLossless":b["webpLossless"].as_bool().unwrap_or(true)})
}

fn config(db: &Connection, update: Option<&Value>) -> rusqlite::Result<Value> {
    let tx = db.unchecked_transaction()?;
    let raw = tx
        .query_row(
            "SELECT content FROM app_config WHERE id='cos_image_convert'",
            [],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten();
    let mut result = normalize(
        &raw.and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default(),
    );
    if let Some(b) = update {
        if let Some(changes) = b.as_object() {
            for (key, value) in changes {
                result[key] = value.clone()
            }
            result = normalize(&result);
        }
        tx.execute("INSERT INTO app_config(id,update_at,content,note) VALUES('cos_image_convert',unixepoch(),?,'COS 上传图片转换全局配置') ON CONFLICT(id) DO UPDATE SET update_at=excluded.update_at,content=excluded.content,note=excluded.note",[result.to_string()])?;
    }
    tx.commit()?;
    Ok(success(result))
}

fn environments(db: &Connection) -> Option<Value> {
    let tx = db.unchecked_transaction().ok()?;
    let collab:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='http_collaboration')",[],|r|r.get(0)).ok()?;
    if collab&&tx.query_row("SELECT EXISTS(SELECT 1 FROM http_collaboration WHERE id='activeSharedEnvironment')",[],|r|r.get::<_,bool>(0)).ok()?{return None}
    let list=tx.prepare("SELECT id,name,cookie_auto,update_at FROM http_environment ORDER BY update_at DESC").ok()?.query_map([],|r|Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"cookieAuto":r.get::<_,i64>(2)?==1,"updateAt":r.get::<_,i64>(3)?}))).ok()?.collect::<Result<Vec<_>,_>>().ok()?;
    let id = tx
        .query_row(
            "SELECT environment_id FROM http_app_state WHERE id='default'",
            [],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()
        .ok()?
        .flatten();
    if id
        .as_ref()
        .is_some_and(|id| !list.iter().any(|v| v["id"] == *id))
    {
        return None;
    }
    Some(success(json!({"environments":list,"activeId":id})))
}

fn logs(db: &Connection) -> rusqlite::Result<Value> {
    let mut stmt=db.prepare("SELECT id,method,url,status,duration_ms,created_at,snapshot_json FROM http_send_log ORDER BY created_at DESC,id DESC")?;
    let rows=stmt.query_map([],|r|{
        let snapshot=r.get::<_,Option<String>>(6)?.and_then(|s|serde_json::from_str::<Value>(&s).ok());
        Ok(json!({"id":r.get::<_,String>(0)?,"method":r.get::<_,String>(1)?,"url":r.get::<_,String>(2)?,"status":r.get::<_,Option<i64>>(3)?,"durationMs":r.get::<_,f64>(4)?,"createdAt":r.get::<_,i64>(5)?,"snapshot":snapshot}))
    })?.collect::<Result<Vec<_>,_>>()?;
    Ok(success(json!(rows)))
}
pub(super) fn dispatch(db: &Connection, input: &Value) -> Option<Result<Value, String>> {
    if let Some(op) = input.get("op") {
        return (op == "convert").then(|| Ok(success(normalize(&input["body"]))));
    }
    let result = match (input["method"].as_str()?, input["path"].as_str()?) {
        ("GET", "tencentCos/imageConvertConfig") => config(db, None),
        ("PUT", "tencentCos/imageConvertConfig") => config(db, Some(&input["body"])),
        ("GET", "httpClient/environments") if input["httpStatus"].as_object()?.is_empty() => {
            return environments(db).map(Ok)
        }
        ("GET", "httpClient/logs") => return logs(db).ok().map(Ok),
        _ => return None,
    };
    Some(result.map_err(|e| e.to_string()))
}
