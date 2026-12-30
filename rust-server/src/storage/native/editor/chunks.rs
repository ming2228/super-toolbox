// Pages stay in SQLite throughout publication. A rejected edit must roll back
// the new content and manifest together, including a stale revision.
use super::*;
const MAX: i64 = 9_007_199_254_740_991;
fn kind(b: &Value) -> &'static str {
    if b["array"] == true {
        "array"
    } else if b["object"] == true {
        "object"
    } else {
        "raw"
    }
}
fn expire(db: &Connection) -> rusqlite::Result<()> {
    let cutoff: i64 = db.query_row("SELECT unixepoch()-86400", [], |r| r.get(0))?;
    db.execute("DELETE FROM json_edit_chunk WHERE file_id IN (SELECT id FROM json_edit_upload WHERE touched < ?)",[cutoff])?;
    db.execute("DELETE FROM json_edit_upload WHERE touched < ?", [cutoff])?;
    Ok(())
}
fn finish(db: &Connection, id: &str, b: &Value) -> rusqlite::Result<Value> {
    let (Some(name), Some(parts), Some(bytes)) =
        (b["name"].as_str(), b["parts"].as_i64(), b["bytes"].as_i64())
    else {
        return Ok(error(400, "文件参数无效"));
    };
    if !(1..=MAX).contains(&parts)
        || !(0..=MAX).contains(&bytes)
        || !b["array"].is_boolean()
        || b.get("object").is_some_and(|v| !v.is_boolean())
        || b["array"] == true && b["object"] == true
    {
        return Ok(error(400, "文件参数无效"));
    }
    let name = trim(name);
    if name.is_empty() {
        return Ok(error(400, "文件名不能为空"));
    }
    if name.encode_utf16().count() > 255 {
        return Ok(error(400, "文件名过长"));
    }
    if db.execute("DELETE FROM json_edit_upload WHERE id=?", [id])? == 0 {
        return Ok(error(409, "上传不存在或已过期"));
    }
    let k = kind(b);
    let (n, last, size, invalid): (i64, Option<i64>, Option<i64>, Option<i64>) = db.query_row(
        "SELECT COUNT(*),MAX(part),SUM(bytes),SUM(kind!=?) FROM json_edit_chunk WHERE file_id=?",
        params![k, id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    if n != parts || last != Some(parts - 1) {
        return Ok(error(400, "文件分块不完整"));
    }
    if k != "raw" && invalid != Some(0) {
        return Ok(error(400, "分页内容必须是非空的有效 JSON 成员"));
    }
    let bytes = bytes.max(size.unwrap_or(0) + if k == "raw" { 0 } else { parts + 1 });
    let mut meta = json!({"parts":parts,"bytes":bytes,"array":b["array"],"revision":1});
    if k == "object" {
        meta["object"] = json!(true)
    }
    if let Some(target) = b.get("replace") {
        let Some(target) = target.as_str().filter(|t| !t.is_empty() && *t != id) else {
            return Ok(error(400, "无效的替换目标"));
        };
        // The staging ID is never exposed in the document list. Publication
        // and retirement of old chunks share the dispatch transaction.
        let current = db
            .query_row(
                "SELECT large,json_text FROM json_edit WHERE id=?",
                [target],
                |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?;
        let matches = match current {
            Some((Some(raw), _)) => {
                let revision = b["expectedRevision"]
                    .as_i64()
                    .filter(|r| (1..MAX).contains(r));
                meta["revision"] = json!(revision.unwrap_or(0) + 1);
                b.get("expectedTextVersion").is_none()
                    && revision.is_some()
                    && serde_json::from_str::<Value>(&raw)
                        .ok()
                        .and_then(|m| m["revision"].as_i64())
                        == revision
            }
            Some((None, text)) => {
                // An inline round trip must never revive an earlier large revision.
                let generation =
                    (uuid::Uuid::new_v4().as_u128() as u64 & ((1u64 << 51) - 1)) + (1u64 << 51);
                meta["revision"] = json!(generation);
                b.get("expectedRevision").is_none() && b["expectedTextVersion"] == version(&text)
            }
            None => false,
        };
        if !matches {
            return Ok(error(409, "文件已变更，请重新预览"));
        }
        db.execute("DELETE FROM json_edit_chunk WHERE file_id=?", [target])?;
        if b["inline"] == true {
            if parts != 1 || bytes > 8 * 1024 * 1024 || k != "raw" {
                return Ok(error(400, "无效的文档大小"));
            }
            let text: String = db.query_row(
                "SELECT content FROM json_edit_chunk WHERE file_id=? AND part=0",
                [id],
                |r| r.get(0),
            )?;
            if serde_json::from_str::<&serde_json::value::RawValue>(&text).is_err() {
                return Ok(error(400, "无效的 JSON 文档"));
            }
            db.execute(
                "UPDATE json_edit SET json_text=?,large=NULL,update_at=unixepoch() WHERE id=?",
                params![text, target],
            )?;
            db.execute("DELETE FROM json_edit_chunk WHERE file_id=?", [id])?;
            let mut response = file(db, target)?;
            response["response"]["result"]["textVersion"] = version(&text).into();
            return Ok(response);
        }
        db.execute(
            "UPDATE json_edit SET json_text='',large=?,update_at=unixepoch() WHERE id=?",
            params![meta.to_string(), target],
        )?;
        db.execute(
            "UPDATE json_edit_chunk SET file_id=? WHERE file_id=?",
            params![target, id],
        )?;
        return file(db, target);
    }
    db.execute(
        "INSERT INTO json_edit(id,update_at,name,json_text,large) VALUES(?,unixepoch(),?,'',?)",
        params![id, name, meta.to_string()],
    )?;
    file(db, id)
}
fn metrics(db: &Connection, id: &str) -> rusqlite::Result<Value> {
    let Some(raw) = db
        .query_row(
            "SELECT large FROM json_edit WHERE id=? AND large IS NOT NULL",
            [id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    else {
        return Ok(error(404, "文件不存在"));
    };
    let Ok(meta) = serde_json::from_str::<Value>(&raw) else {
        return Ok(error(400, "文件参数无效"));
    };
    let mut metrics = Vec::new();
    if kind(&meta) != "raw" {
        let mut statement =
            db.prepare("SELECT part,content FROM json_edit_chunk WHERE file_id=? ORDER BY part")?;
        let mut rows = statement.query([id])?;
        while let Some(row) = rows.next()? {
            if row.get::<_, usize>(0)? != metrics.len() {
                return Ok(error(409, "文件分块不完整"));
            }
            let text = row.get::<_, String>(1)?;
            let Ok(counts) = crate::http::chunk_metrics(&text, meta["array"] == true) else {
                return Ok(error(400, "分页内容无效"));
            };
            metrics.push(counts);
        }
        if meta["parts"] != metrics.len() {
            return Ok(error(409, "文件分块不完整"));
        }
    }
    Ok(success(
        json!({"revision":meta["revision"],"metrics":metrics}),
    ))
}

fn preview(db: &Connection, id: &str, body: &Value) -> rusqlite::Result<Value> {
    // Both passes share a snapshot. Read-only preview must not expire uploads.
    let tx = db.unchecked_transaction()?;
    let Some(raw) = tx
        .query_row(
            "SELECT large FROM json_edit WHERE id=? AND large IS NOT NULL",
            [id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    else {
        return Ok(error(404, "文件不存在"));
    };
    let Ok(meta) = serde_json::from_str::<Value>(&raw) else {
        return Ok(error(400, "文件参数无效"));
    };
    if body["revision"].as_u64().is_none() || body["revision"] != meta["revision"] {
        return Ok(error(409, "文件已变更，请重新打开"));
    }
    let Some(parts) = meta["parts"].as_u64().and_then(|n| usize::try_from(n).ok()) else {
        return Ok(error(400, "文件分块无效"));
    };
    let mut stmt =
        tx.prepare("SELECT CAST(content AS BLOB) FROM json_edit_chunk WHERE file_id=? AND part=?")?;
    let result = crate::json_preview::preview(body, &meta, parts, |part| {
        stmt.query_row(params![id, part], |row| row.get(0))
            .map_err(|_| (409, "文件分块不完整"))
    });
    Ok(match result {
        Ok(data) => success(data),
        Err((code, message)) => error(code, message),
    })
}

fn page(
    db: &Connection,
    method: &str,
    id: &str,
    index: &str,
    b: &Value,
) -> rusqlite::Result<Value> {
    let Some(i) = index
        .parse::<i64>()
        .ok()
        .filter(|i| (0..=MAX).contains(i) && i.to_string() == index)
    else {
        return Ok(error(400, "分块编号无效"));
    };
    if method == "GET" {
        return Ok(db.query_row("SELECT c.content,json_extract(f.large,'$.revision') FROM json_edit_chunk c JOIN json_edit f ON f.id=c.file_id WHERE c.file_id=? AND c.part=? AND f.large IS NOT NULL",params![id,i],|r|Ok(success(json!({"text":r.get::<_,String>(0)?,"revision":r.get::<_,i64>(1)?})))).optional()?.unwrap_or_else(||error(404,"分块不存在")));
    }
    let Some(text) = b["text"].as_str().filter(|_| trim(id) == id) else {
        return Ok(error(400, "分块参数无效"));
    };
    let bytes = text.len() as i64;
    if bytes > 8 * 1024 * 1024 {
        return Ok(error(413, "每块不能超过 8 MiB"));
    }
    let raw: Option<Option<String>> = db
        .query_row("SELECT large FROM json_edit WHERE id=?", [id], |r| r.get(0))
        .optional()?;
    let mut meta = Value::Null;
    if raw.is_none() && b.get("revision").is_none() {
        db.execute("INSERT INTO json_edit_upload(id,touched) VALUES(?,unixepoch()) ON CONFLICT(id) DO UPDATE SET touched=excluded.touched",[id])?;
    } else {
        let Some(m) = raw
            .flatten()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .filter(|v| v["revision"].is_i64() && v["revision"] == b["revision"])
        else {
            return Ok(error(409, "文件已变更，请重新打开"));
        };
        meta = m;
        let size = meta["bytes"].as_i64().unwrap_or(i64::MAX);
        if kind(&meta) == "raw" {
            return Ok(error(403, "此文件只读"));
        }
        if i >= meta["parts"].as_i64().unwrap_or(0) {
            return Ok(error(400, "分块编号超出范围"));
        }
        let Some(old) = db
            .query_row(
                "SELECT bytes FROM json_edit_chunk WHERE file_id=? AND part=?",
                params![id, i],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
        else {
            return Ok(error(404, "分块不存在"));
        };
        let Some(total) = size
            .checked_add(bytes)
            .and_then(|n| n.checked_sub(old))
            .filter(|n| (0..=MAX).contains(n))
        else {
            return Ok(error(413, "文件大小超出安全范围"));
        };
        if kind(&meta)=="object"&&db.query_row("SELECT EXISTS(SELECT 1 FROM (
            SELECT member.key,0 AS edited FROM json_edit_chunk AS chunk,json_each('{'||chunk.content||'}') AS member WHERE chunk.file_id=? AND chunk.part=?
            UNION ALL SELECT key,1 AS edited FROM json_each(CASE WHEN json_valid(?3) THEN ?3 ELSE '{}' END)
        ) GROUP BY key HAVING COUNT(*)!=2 OR SUM(edited)!=1)",params![id,i,format!("{{{text}}}")],|r|r.get::<_,bool>(0))?{return Ok(error(400,"大对象分页编辑须保留本页所有顶层键，不能新增、删除、重命名或重复"))}
        meta["bytes"] = json!(total);
        meta["revision"] = json!(meta["revision"].as_i64().unwrap() + 1);
    }
    let k:String=db.query_row("INSERT INTO json_edit_chunk(file_id,part,bytes,content,kind) VALUES(?,?,?,?,CASE
        WHEN instr(?4,char(0)) OR trim(?4,char(9,10,13,32))='' THEN 'raw'
        WHEN json_valid('['||?4||']') THEN 'array' WHEN json_valid('{'||?4||'}') THEN 'object' ELSE 'raw' END)
        ON CONFLICT(file_id,part) DO UPDATE SET content=excluded.content,bytes=excluded.bytes,kind=excluded.kind RETURNING kind",params![id,i,bytes,text],|r|r.get(0))?;
    if meta.is_null() {
        return Ok(success(json!({"ok":true})));
    }
    if k != kind(&meta) {
        return Ok(error(400, "分页内容必须是非空的有效 JSON 成员"));
    }
    db.execute(
        "UPDATE json_edit SET large=?,update_at=unixepoch() WHERE id=?",
        params![meta.to_string(), id],
    )?;
    Ok(success(meta))
}
pub(super) fn dispatch(
    db: &Connection,
    method: &str,
    path: &str,
    b: &Value,
) -> Option<Result<Value, String>> {
    let parts = path.split('/').collect::<Vec<_>>();
    let id = *parts.first()?;
    if id.is_empty()
        || path.contains('%')
        || ["parts", "bytes", "revision"]
            .iter()
            .any(|k| b[*k].is_f64())
    {
        return None;
    }
    if matches!((method, parts.as_slice()), ("POST", [_, "preview"])) {
        return Some(Ok(
            preview(db, id, b).unwrap_or_else(|_| error(500, "读取 JSON 分块失败"))
        ));
    }
    let action = match (method, parts.as_slice()) {
        ("GET" | "PUT", [_, "chunks", index]) => Some(*index),
        ("DELETE", [_]) | ("POST", [_, "finish"]) | ("GET", [_, "metrics"]) => None,
        _ => return None,
    };
    let run = || -> rusqlite::Result<Value> {
        // Expiry is independent of the later publication savepoint. An
        // expired finish must release the ID even though it returns 409.
        if method == "POST" || method == "PUT" && b.get("revision").is_none() {
            let cleanup = db.unchecked_transaction()?;
            expire(&cleanup)?;
            cleanup.commit()?;
        }
        let tx = db.unchecked_transaction()?;
        let result = if let Some(index) = action {
            page(&tx, method, id, index, b)?
        } else if method == "POST" {
            finish(&tx, id, b)?
        } else if method == "GET" {
            metrics(&tx, id)?
        } else {
            if tx.execute("DELETE FROM json_edit_upload WHERE id=?", [id])? > 0 {
                tx.execute("DELETE FROM json_edit_chunk WHERE file_id=?", [id])?;
            }
            success(json!({"ok":true}))
        };
        if result["response"]["success"] == true {
            tx.commit()?
        }
        Ok(result)
    };
    Some(Ok(run().unwrap_or_else(|e| error(500, &e.to_string()))))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn replace_across_inline_boundary_rejects_stale_revisions() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(r#"CREATE TABLE json_edit(id TEXT PRIMARY KEY,update_at INTEGER,name TEXT,json_text TEXT,large TEXT);
        CREATE TABLE json_edit_upload(id TEXT PRIMARY KEY,touched INTEGER);
        CREATE TABLE json_edit_chunk(file_id TEXT,part INTEGER,bytes INTEGER,content TEXT,kind TEXT,PRIMARY KEY(file_id,part));
        INSERT INTO json_edit VALUES('x',0,'x','', '{"array":true,"revision":1,"parts":1,"bytes":3}');
        INSERT INTO json_edit_chunk VALUES('x',0,1,'1','array');"#).unwrap();
        let call = |method, path, b: Value| {
            dispatch(&db, method, path, &b).unwrap().unwrap()["response"].clone()
        };
        assert_eq!(
            call("PUT", "a/chunks/0", json!({"text":"[]"}))["success"],
            true
        );
        assert_eq!(
            call(
                "POST",
                "a/finish",
                json!({"name":"x","replace":"x","inline":true,"array":false,"expectedRevision":1,"parts":1,"bytes":2})
            )["success"],
            true
        );
        assert_eq!(
            call("PUT", "b/chunks/0", json!({"text":"2"}))["success"],
            true
        );
        let mut request = json!({"name":"x","replace":"x","array":true,"expectedTextVersion":version("[]"),"expectedRevision":1,"parts":1,"bytes":3});
        assert_eq!(call("POST", "b/finish", request.clone())["success"], false);
        request.as_object_mut().unwrap().remove("expectedRevision");
        assert_eq!(call("POST", "b/finish", request)["success"], true);
        assert_eq!(
            call("PUT", "x/chunks/0", json!({"revision":1,"text":"3"}))["success"],
            false
        );
        assert_eq!(
            call("GET", "x/chunks/0", Value::Null)["result"]["text"],
            "2"
        );
    }

    #[test]
    fn measures_existing_pages_in_order_without_writing() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            r#"CREATE TABLE json_edit(id TEXT, large TEXT);
            CREATE TABLE json_edit_chunk(file_id TEXT, part INTEGER, content TEXT);
            INSERT INTO json_edit VALUES('x','{"array":true,"parts":2,"revision":8}');
            INSERT INTO json_edit_chunk VALUES('x',1,'[],"\",[]",{}');
            INSERT INTO json_edit_chunk VALUES('x',0,'{"k":[1,2]}');
            PRAGMA query_only=ON;"#,
        )
        .unwrap();
        assert_eq!(
            dispatch(&db, "GET", "x/metrics", &Value::Null)
                .unwrap()
                .unwrap(),
            success(json!({"revision":8,"metrics":[[1,6],[3,3]]}))
        );
    }

    #[test]
    fn preview_reads_a_snapshot_and_preserves_decimal_order() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            r#"CREATE TABLE json_edit(id TEXT, large TEXT);
            CREATE TABLE json_edit_chunk(file_id TEXT, part INTEGER, content TEXT);
            INSERT INTO json_edit VALUES('x','{"array":true,"parts":2,"revision":8}');
            INSERT INTO json_edit_chunk VALUES('x',1,'1.00000000000000000001');
            INSERT INTO json_edit_chunk VALUES('x',0,'1.00000000000000000002');
            PRAGMA query_only=ON;"#,
        )
        .unwrap();
        let run =
            |b: Value| dispatch(&db, "POST", "x/preview", &b).unwrap().unwrap()["response"].clone();
        let result = run(json!({"lang":"javascript","sort":"return item","revision":8}));
        assert_eq!(
            result["result"]["ids"],
            STANDARD.encode([1, 0, 0, 0, 0, 0, 0, 0])
        );
        let spans = [1u32, 1, 23, 24, 24, 46]
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect::<Vec<_>>();
        assert_eq!(result["result"]["spans"], STANDARD.encode(spans));
        assert_eq!(
            run(json!({"lang":"javascript","sort":"return item.x","revision":8}))["result"],
            json!({"fallback":true})
        );
        assert_eq!(run(json!({"revision":7}))["code"], 409);
    }

    #[test]
    fn expired_publication_releases_id() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE json_edit_upload(id TEXT, touched INTEGER);CREATE TABLE json_edit_chunk(file_id TEXT);INSERT INTO json_edit_upload VALUES('x',1); INSERT INTO json_edit_chunk VALUES('x');").unwrap();
        let response = dispatch(
            &db,
            "POST",
            "x/finish",
            &json!({"name":"old","parts":1,"bytes":10,"array":true}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(response["response"]["code"], 409);
        assert_eq!(db.query_row("SELECT (SELECT count(*) FROM json_edit_upload)+(SELECT count(*) FROM json_edit_chunk)",[],|r|r.get::<_,i64>(0)).unwrap(),0);
    }
}
