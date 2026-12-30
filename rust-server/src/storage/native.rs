mod backup;
mod cos;
mod database;
mod diagnostics;
mod editor;
mod java;
mod mcp;
mod preferences;
mod repo;
// These routes are reached only after the account gate and queue lease.
// Unknown operations, MCP calls and legacy vaults keep their existing handlers.
use super::{Host, WorkerKind};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

// Same 2024 epoch and 41/10/12 layout as snowflake.ts. Reserve a separate
// worker number so a compatibility request in the same ms cannot collide.
pub(super) fn next_id() -> Result<String, String> {
    use std::{
        sync::atomic::{AtomicU64, Ordering},
        time::{SystemTime, UNIX_EPOCH},
    };
    static LAST: AtomicU64 = AtomicU64::new(0);
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as u64;
    let now = ms
        .checked_sub(1704067200000)
        .ok_or_else(|| "系统时间无效".to_owned())?
        << 12;
    let mut previous = LAST.load(Ordering::Relaxed);
    let tick = loop {
        let next = now.max(previous + 1);
        match LAST.compare_exchange_weak(previous, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => break next,
            Err(actual) => previous = actual,
        }
    };
    Ok((((tick >> 12) << 22) | (2 << 12) | (tick & 4095)).to_string())
}

fn reply(response: Value) -> Value {
    json!({"response":response})
}
fn success(data: Value) -> Value {
    reply(crate::ok(data).0)
}
fn error(code: u16, message: &str) -> Value {
    reply(crate::error(code, message).0)
}
fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

pub(super) fn dispatch(host: &Host, input: &Value) -> Option<Result<Value, String>> {
    host.user_key.as_ref()?;
    if host.kind == WorkerKind::Git {
        if let Some(result) = repo::dispatch(&host.db, input) {
            return Some(result);
        }
    }
    if host.kind == WorkerKind::Primary {
        if let Some(result) = preferences::dispatch(&host.db, input) {
            return Some(result);
        }
        if input["op"] == "mcp" {
            return mcp::rpc(host, input).map(Ok);
        }
        if input.get("op").is_none() {
            if let Some(result) = mcp::settings(host, input) {
                return Some(result);
            }
        }
        if let Some(result) = backup::dispatch(host, input) {
            return Some(result);
        }
        if let Some(result) = database::dispatch(&host.db, input) {
            return Some(result);
        }
        if let Some(result) = cos::dispatch(host, input) {
            return Some(result);
        }
        if let Some(result) = editor::dispatch(&host.db, input) {
            return Some(result);
        }
        if let Some(result) = super::diagrams::dispatch(&host.db, input) {
            return Some(result);
        }
        if matches!(input["op"].as_str(), Some("prepare" | "finish")) {
            return direct_http(&host.db, input);
        }
    }
    if input.get("op").is_some() {
        return None;
    }
    let method = input["method"].as_str()?;
    let path = input["path"]
        .as_str()?
        .strip_suffix('/')
        .unwrap_or(input["path"].as_str()?);
    let db = &host.db;
    let body = &input["body"];
    let result = match (host.kind, method, path) {
        (WorkerKind::Primary, "POST", "codeConvert/javaToDts") => Ok(success(java::convert(body)?)),
        (WorkerKind::Primary, "POST", "databaseManager/query/diagnostics")
            if input["headers"]["x-super-toolbox-database"] == "1" =>
        {
            Ok(success(diagnostics::diagnostics(body)?))
        }
        (WorkerKind::Primary, "POST", "codeConvert/warmup") => {
            // Warm only process-wide, immutable Rust matchers. Never create a VM or connection.
            match body["parser"].as_str()? {
                "java" => {
                    java::convert(
                        &json!({"sources":[{"content":"public class Example { public String name; }"}]}),
                    );
                }
                "mysql" => {
                    diagnostics::diagnostics(
                        &json!({"sql":"SELECT item FROM items WHERE item = 1"}),
                    );
                }
                _ => return None,
            }
            Ok(success(Value::Null))
        }
        (WorkerKind::Primary, "POST", "json/uuid") => {
            Ok(success(json!(uuid::Uuid::new_v4().to_string())))
        }
        (WorkerKind::Primary, "POST", "json/snowflake") => {
            return Some(next_id().map(|id| success(json!(id))))
        }
        (WorkerKind::Primary, "POST", "json/base64Encode" | "json/base64Decode") => {
            let op = if path.ends_with("Encode") {
                "encode64"
            } else {
                "decode64"
            };
            let output = host
                .keys
                .call(op, body["input"].as_str()?.to_owned(), String::new());
            Ok(match output {
                Ok(s) if s.is_empty() => success(Value::Null),
                Ok(s) => success(json!(s)),
                Err(e) => error(500, &e),
            })
        }
        (WorkerKind::Git, "GET", "git/access") => {
            let admin = input["gitAdmin"].as_bool()?;
            Ok(success(
                json!({"local":input["localRoot"]==true,"system":admin,"credentials":admin}),
            ))
        }
        (WorkerKind::Git, "GET", "git/repos") => git_list(db),
        (WorkerKind::Git, "POST", p) if p.starts_with("git/repos/") => {
            let (id, action) = p.strip_prefix("git/repos/")?.split_once('/')?;
            if uuid::Uuid::parse_str(id).is_err() {
                return None;
            }
            match action {
                "delete" => git_change(db, id, None),
                "rename" => git_change(db, id, Some(trim(body["name"].as_str()?))),
                _ => return None,
            }
        }
        (WorkerKind::Primary, "GET", "httpClient/collections")
            if input["httpStatus"]
                .as_object()
                .is_some_and(|m| m.is_empty()) =>
        {
            // Shared copies and Swagger credentials still use the collaboration layer.
            return local_collections(db).map(Ok);
        }
        (WorkerKind::Primary, "GET", "mcpSettings") if input["headers"]["cookie"].is_null() => {
            let site = input["headers"]["sec-fetch-site"].as_str().unwrap_or("");
            if !matches!(site, "" | "none" | "same-origin") {
                return Some(Ok(error(403, "请求来源未授权")));
            }
            mcp_settings(db, input["headers"]["host"].as_str()?)
        }
        (WorkerKind::Primary, "GET", p) if p.starts_with("documentViewer/progress/") => {
            let hash = p.strip_prefix("documentViewer/progress/")?;
            if !valid_hash(hash) {
                return None;
            }
            progress(db, &hash.to_ascii_lowercase(), None)
        }
        (WorkerKind::Primary, "POST", "documentViewer/progress") => {
            let hash = body["contentMd5"].as_str()?;
            if !valid_hash(hash)
                || !body["fileName"].is_string()
                || ["pageNumber", "numPages", "zoom", "scrollRatio"]
                    .iter()
                    .any(|k| body.get(k).is_some_and(|v| !v.is_number()))
            {
                return None;
            }
            progress(db, &hash.to_ascii_lowercase(), Some(body))
        }
        _ => return None,
    };
    Some(result.map_err(|e| e.to_string()))
}

fn local_collections(db: &Connection) -> Option<Value> {
    let mut stmt=db.prepare_cached("SELECT id,name,mock_enabled,mock_port,update_at,pre_ops_json,post_ops_json,headers_json,swagger_source_url,swagger_basic_username,swagger_basic_password_enc FROM http_collection ORDER BY update_at DESC").ok()?;
    let mut rows = stmt.query([]).ok()?;
    let mut list = Vec::new();
    while let Some(r) = rows.next().ok()? {
        let opt = |i: usize| {
            r.get::<_, Option<String>>(i)
                .ok()
                .map(Option::unwrap_or_default)
        };
        if !opt(9)?.is_empty() || !opt(10)?.is_empty() {
            return None;
        }
        let raw = opt(8)?;
        let url = trim(&raw);
        let parsed = |i| serde_json::from_str::<Value>(&opt(i)?).ok();
        list.push(json!({
            "id":r.get::<_,String>(0).ok()?, "name":r.get::<_,String>(1).ok()?,
            "mockEnabled":r.get::<_,i64>(2).ok()?==1,"mockPort":r.get::<_,i64>(3).ok()?,
            "updateAt":r.get::<_,i64>(4).ok()?, "preOps":parsed(5)?, "postOps":parsed(6)?,
            "headers":parsed(7)?, "swaggerSourceUrl":(!url.is_empty()).then_some(url),
            "swaggerBasicUsername":null,"swaggerBasicPassword":null
        }));
    }
    Some(success(Value::Array(list)))
}

fn valid_hash(hash: &str) -> bool {
    hash.len() == 32 && hash.bytes().all(|b| b.is_ascii_hexdigit())
}
fn progress(db: &Connection, hash: &str, body: Option<&Value>) -> rusqlite::Result<Value> {
    let tx = db.unchecked_transaction()?;
    if let Some(b) = body {
        let name = trim(b["fileName"].as_str().unwrap_or(""));
        let kind = b["docType"].as_str().unwrap_or("");
        if name.is_empty() || !matches!(kind, "pdf" | "doc" | "docx") {
            return Ok(error(400, "无效的文档名称或类型"));
        }
        let page = b["pageNumber"].as_f64().unwrap_or(1.).floor().max(1.);
        let count = b["numPages"].as_f64().unwrap_or(0.).floor().max(0.);
        let zoom = b["zoom"]
            .as_f64()
            .filter(|v| *v != 0.)
            .unwrap_or(1.)
            .clamp(0.25, 4.);
        let scroll = b["scrollRatio"].as_f64().unwrap_or(0.).clamp(0., 1.);
        tx.execute("INSERT INTO reading.document_progress(content_md5,file_name,doc_type,page_number,num_pages,zoom,scroll_ratio,updated_at)
        VALUES(?,?,?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(content_md5) DO UPDATE SET
        file_name=excluded.file_name,doc_type=excluded.doc_type,page_number=excluded.page_number,num_pages=excluded.num_pages,
        zoom=excluded.zoom,scroll_ratio=excluded.scroll_ratio,updated_at=excluded.updated_at",params![hash,name,kind,page,count,zoom,scroll])?;
    }
    let data=tx.query_row("SELECT file_name,doc_type,page_number,num_pages,zoom,scroll_ratio,updated_at FROM reading.document_progress WHERE content_md5=?",[hash],|r| Ok(json!({
        "contentMd5":hash,"fileName":r.get::<_,String>(0)?,"docType":r.get::<_,String>(1)?,"pageNumber":r.get::<_,i64>(2)?,
        "numPages":r.get::<_,i64>(3)?,"zoom":r.get::<_,f64>(4)?,"scrollRatio":r.get::<_,f64>(5)?,"updatedAt":r.get::<_,String>(6)?
    }))).optional()?;
    tx.commit()?;
    Ok(success(data.unwrap_or_default()))
}
fn repo(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(
        json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"path":r.get::<_,String>(2)?,"updateAt":r.get::<_,i64>(3)?}),
    )
}
fn git_list(db: &Connection) -> rusqlite::Result<Value> {
    let mut stmt =
        db.prepare_cached("SELECT id,name,path,update_at FROM git_repo ORDER BY name,id")?;
    let rows = stmt.query_map([], repo)?.collect::<Result<Vec<_>, _>>()?;
    Ok(success(Value::Array(rows)))
}
fn git_change(db: &Connection, id: &str, name: Option<&str>) -> rusqlite::Result<Value> {
    let tx = db.unchecked_transaction()?;
    let missing = || error(404, "仓库不存在");
    let value = if let Some(name) = name {
        let Some(mut row) = tx
            .query_row(
                "SELECT id,name,path,update_at FROM git_repo WHERE id=?",
                [id],
                repo,
            )
            .optional()?
        else {
            return Ok(missing());
        };
        if name.is_empty() {
            return Ok(error(400, "名称不能为空"));
        }
        let stamp = tx.query_row(
            "UPDATE git_repo SET name=?,update_at=unixepoch() WHERE id=? RETURNING update_at",
            params![name, id],
            |r| r.get::<_, i64>(0),
        )?;
        row["name"] = json!(name);
        row["updateAt"] = json!(stamp);
        row
    } else {
        if tx.execute("DELETE FROM git_repo WHERE id=?", [id])? == 0 {
            return Ok(missing());
        }
        tx.execute("DELETE FROM git_https_choice WHERE repo=?", [id])?;
        Value::Null
    };
    tx.commit()?;
    Ok(success(value))
}

fn mcp_settings(db: &Connection, host: &str) -> rusqlite::Result<Value> {
    let tx = db.unchecked_transaction()?;
    if !tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM app_config WHERE id='user_key_enabled' AND content='1')",
        [],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(error(403, "请先解锁 Vault"));
    }
    let mut keys = Vec::new();
    let json_error =
        |e| rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e));
    {
        let mut stmt=tx.prepare("SELECT id,name,hint,enabled,permissions,created_at FROM mcp_key ORDER BY created_at DESC,rowid DESC")?;
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            let scopes: Vec<String> =
                serde_json::from_str(&r.get::<_, String>(4)?).map_err(json_error)?;
            let mut permissions = Vec::new();
            for mut scope in scopes {
                if matches!(
                    scope.as_str(),
                    "project.query" | "project.full" | "project.debug"
                ) {
                    scope = "project".into()
                }
                if !permissions.contains(&scope) {
                    permissions.push(scope)
                }
            }
            keys.push(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"hint":r.get::<_,String>(2)?,"enabled":r.get::<_,bool>(3)?,"permissions":permissions,"createdAt":r.get::<_,i64>(5)?}));
        }
    }
    let raw = tx
        .query_row(
            "SELECT content FROM app_config WHERE id='mcp_log_directories'",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "[]".into());
    let dirs: Value = serde_json::from_str(&raw).map_err(json_error)?;
    tx.commit()?;
    Ok(success(
        json!({"addresses":[format!("http://{host}/mcp")],"keys":keys,"logDirectories":dirs}),
    ))
}

// No saved request, collection, environment or sharing state may be involved.
// Keep all policy checks for saved/withdrawn resources in the collaboration layer.
fn direct_http(db: &Connection, req: &Value) -> Option<Result<Value, String>> {
    let input = &req["body"];
    input.as_object()?;
    if ["id", "caseId", "collectionId", "environmentId"]
        .iter()
        .any(|k| !input[k].is_null() && input[k] != "")
    {
        return None;
    }
    if req["op"] == "prepare" {
        if db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM http_env_var_default)",
                [],
                |r| r.get::<_, bool>(0),
            )
            .ok()?
        {
            return None;
        }
        return Some(Ok(success(
            json!({"input":input,"data":{"collections":{},"folders":{},"requests":{},"cases":{},"vars":{},"defaults":{},"blocked":[]}}),
        )));
    }
    let output = &req["output"]["result"];
    let method = output["actualRequest"]["method"].as_str()?;
    let url = output["actualRequest"]["url"].as_str()?;
    let status = output["status"].as_i64()?;
    let duration = output["durationMs"].as_f64()?;
    let id = next_id().ok()?;
    let write = || -> rusqlite::Result<()> {
        let tx = db.unchecked_transaction()?;
        tx.execute("INSERT INTO http_send_log(id,method,url,status,duration_ms,created_at,snapshot_json) VALUES(?,?,?,?,?,unixepoch(),'null')",params![id,method,url,status,duration])?;
        tx.execute("DELETE FROM http_send_log WHERE id IN (SELECT id FROM http_send_log ORDER BY created_at DESC,id DESC LIMIT -1 OFFSET 100)",[])?;
        tx.commit()
    };
    Some(
        write()
            .map(|_| success(output.clone()))
            .map_err(|e| e.to_string()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::{redis, Key, Worker};
    use tokio::sync::mpsc;

    #[test]
    fn fresh_workspace_and_native_routes_do_not_create_a_vm() {
        let dir = tempfile::tempdir().unwrap();
        let (sender, _rx) = mpsc::channel(8);
        let open = |kind| {
            Worker::new(
                dir.path(),
                sender.downgrade(),
                false,
                Some(Key::new([21; 32])),
                kind,
            )
            .unwrap()
        };
        let mut primary = open(WorkerKind::Primary);
        let call = |method: &str, path: &str, body: Value| json!({"method":method,"path":path,"body":body,"httpStatus":{},"headers":{"host":"localhost"}});
        let mut api = |method: &str, path: &str, body: Value, code: u16| {
            let packet = primary.call(call(method, path, body)).unwrap();
            assert_eq!(packet["response"]["code"], code, "{packet}");
            assert!(primary.context.is_none(), "{path}");
            packet["response"]["result"].clone()
        };
        assert_eq!(
            api("GET", "httpClient/collections", Value::Null, 200),
            json!([])
        );
        assert_eq!(
            api("GET", "httpClient/environments", Value::Null, 200),
            json!({"environments":[],"activeId":null})
        );
        assert_eq!(api("GET", "httpClient/logs", Value::Null, 200), json!([]));
        let config = api(
            "PUT",
            "tencentCos/imageConvertConfig",
            json!({"format":"png","matteColor":"#ABCDEF"}),
            200,
        );
        assert_eq!(config["matteColor"], "#abcdef");
        assert_eq!(
            config,
            api("GET", "tencentCos/imageConvertConfig", Value::Null, 200)
        );
        let page = "jsonEditor/large/upload/chunks/0";
        let finish = "jsonEditor/large/upload/finish";
        let metrics = "jsonEditor/large/upload/metrics";
        api("PUT", page, json!({"text":r#""a":9007199254740993"#}), 200);
        api("GET", metrics, Value::Null, 404);
        api(
            "POST",
            finish,
            json!({"name":"page","parts":2,"bytes":0,"array":false,"object":true}),
            400,
        );
        api(
            "POST",
            finish,
            json!({"name":"page","parts":1,"bytes":210763776,"array":false,"object":true}),
            200,
        );
        api("PUT", page, json!({"revision":1,"text":r#""a":,"#}), 400);
        api("PUT", page, json!({"revision":1,"text":r#""b":3"#}), 400);
        assert_eq!(
            api("GET", metrics, Value::Null, 200),
            json!({"revision":1,"metrics":[[1,1]]})
        );
        assert_eq!(
            api("GET", page, Value::Null, 200)["text"],
            r#""a":9007199254740993"#
        );
        let expanded = format!(r#""a":"{}""#, "a".repeat(1024 * 1024));
        let manifest = api("PUT", page, json!({"revision":1,"text":expanded}), 200);
        assert!(manifest["bytes"].as_u64().unwrap() > 200 * 1024 * 1024);
        assert_eq!(api("GET", page, Value::Null, 200)["text"], expanded);
        api("PUT", page, json!({"revision":1,"text":r#""a":3"#}), 409);
        api(
            "PUT",
            page,
            json!({"revision":2,"text":r#""a":[{},[]]"#}),
            200,
        );
        assert_eq!(
            api("GET", metrics, Value::Null, 200),
            json!({"revision":3,"metrics":[[1,4]]})
        );
        api("DELETE", "jsonEditor/files/upload", Value::Null, 200);
        let hash = "a".repeat(32);
        let item = api(
            "POST",
            "documentViewer/progress",
            json!({"contentMd5":hash,"fileName":" 文档 ","docType":"pdf","zoom":10,"scrollRatio":-1}),
            200,
        );
        assert_eq!(item["fileName"], "文档");
        assert_eq!(item["zoom"], 4.0);
        assert_eq!(
            item,
            api(
                "GET",
                &format!("documentViewer/progress/{hash}"),
                Value::Null,
                200
            )
        );
        api("GET", "mcpSettings", Value::Null, 200);
        assert_eq!(
            api("POST", "json/base64Encode", json!({"input":"abc"}), 200),
            "YWJj"
        );
        let text = " { \"n\": 9007199254740993 } ";
        let file = api(
            "POST",
            "jsonEditor/files",
            json!({"id":"abc","name":"  文档 ","json_text":text}),
            200,
        );
        assert_eq!(file["bytes"], text.len());
        assert_eq!(file["json_text"], text);
        api(
            "POST",
            "jsonEditor/files",
            json!({"id":"xyz","name":"文档","json_text":"{}"}),
            200,
        );
        api(
            "PUT",
            "jsonEditor/files/abc/preferences",
            json!({"prefs":{"history":["$.abc"]}}),
            200,
        );
        assert_eq!(
            api("GET", "jsonEditor/files/abc/preferences", Value::Null, 200)["prefs"]["history"][0],
            "$.abc"
        );
        assert!(
            api("GET", "jsonEditor/files/xyz/preferences", Value::Null, 200)["prefs"].is_null()
        );
        api(
            "PUT",
            "jsonEditor/active",
            json!({"activeFileId":"abc"}),
            200,
        );
        assert_eq!(
            api("GET", "jsonEditor/files", Value::Null, 200)
                .as_array()
                .unwrap()
                .len(),
            2
        );
        api(
            "PUT",
            "jsonEditor/files/abc",
            json!({"json_text":"broken"}),
            200,
        );
        api("DELETE", "jsonEditor/files/abc", Value::Null, 200);
        assert!(api("GET", "jsonEditor/active", Value::Null, 200)["activeFileId"].is_null());
        let acct = api(
            "POST",
            "tencentCos/connections",
            json!({"name":"test","secretId":"fixture","secretKey":"example"}),
            200,
        );
        let path = format!("tencentCos/connections/{}", acct["id"].as_str().unwrap());
        api("PUT", &path, json!({"name":"renamed"}), 200);
        assert!(!api("GET", "tencentCos/connections", Value::Null, 200)
            .to_string()
            .contains("example"));
        let credentials = primary
            .call(json!({"op":"cos","body":{"connectionId":acct["id"]}}))
            .unwrap();
        assert_eq!(credentials["response"]["result"]["secretKey"], "example");
        let prepared = primary
            .call(json!({"op":"prepare","body":{"url":"https://example.org/"}}))
            .unwrap();
        assert_eq!(prepared["response"]["result"]["data"]["blocked"], json!([]));
        primary.call(json!({"op":"finish","body":{},"output":{"result":{"actualRequest":{"method":"GET","url":"https://example.org/"},"status":200,"durationMs":2}}})).unwrap();
        assert_eq!(
            primary
                .host
                .db
                .query_row("SELECT count(*) FROM http_send_log", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert!(
            redis::dispatch(&mut primary, &call("GET", "redis/connections", Value::Null)).unwrap()
                ["response"]["success"]
                == true
        );
        assert!(primary.context.is_none());
        let mut git = open(WorkerKind::Git);
        git.host
            .db
            .execute(
                "INSERT INTO git_repo(id,name,path,update_at) VALUES(?,?,?,1)",
                [
                    "fd7bb978-e440-44ca-bbf7-407ca0ce06c7",
                    "test",
                    "/tmp/example",
                ],
            )
            .unwrap();
        for action in ["rename", "delete"] {
            let response = git
                .call(call(
                    "POST",
                    &format!("git/repos/fd7bb978-e440-44ca-bbf7-407ca0ce06c7/{action}"),
                    json!({"name":"new"}),
                ))
                .unwrap();
            assert_eq!(response["response"]["code"], 200);
        }
        assert_eq!(
            git.call(call("GET", "git/repos", Value::Null)).unwrap()["response"]["result"],
            json!([])
        );
        assert!(git.context.is_none());
    }
}
