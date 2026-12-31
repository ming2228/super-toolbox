// Keep local capabilities separate from the transferable vault. Only a native
// selection can mint an ID. The browser never supplies or receives a path.
use super::{batch_access, debug_mcp, error, HashMap, IntoResponse, Request, Response};
use crate::desktop_logs::picker;
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::{
    fs::{File, Metadata},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

mod save;

type Failure = (u16, &'static str);
type Result<T> = std::result::Result<T, Failure>;
const MISSING: Failure = (404, "本地文件不可用，请检查权限或重新选择");
const CHANGED: Failure = (409, "源文件已变更，请重新读取");
const READ_ONLY: Failure = (403, "本地文件为只读，无法保存");
const STALE: Failure = (409, "本地记录已变更，请重新打开");
const INVALID: Failure = (400, "本地文件参数无效");
const STORAGE: Failure = (500, "本地 JSON 索引读写失败");
const MAX_READ: u64 = 8 * 1024 * 1024;

fn allowed(req: &Request, desktop: bool) -> bool {
    if req
        .extensions()
        .get::<crate::accounts::Authenticated>()
        .is_none()
    {
        return false;
    }
    if desktop {
        return req.headers().get_all("host").iter().count() == 1
            && !req
                .headers()
                .keys()
                .any(|k| k.as_str().starts_with("x-forwarded-"))
            && debug_mcp::direct(req, true);
    }
    // Same-origin browser GETs do not always have an Origin header.
    let origins = req.headers().get_all("origin").iter().count();
    req.headers().get_all("host").iter().count() == 1
        && (origins == 1 || (origins == 0 && req.method() == "GET"))
        && batch_access::direct_web(req)
}

pub(super) async fn handle(
    dir: PathBuf,
    desktop: bool,
    query: HashMap<String, String>,
    req: Request,
) -> Response {
    if !allowed(&req, desktop) {
        return error(403, "仅允许本机直接访问 JSON 文件").into_response();
    }
    let method = req.method().clone();
    let route = req
        .uri()
        .path()
        .trim_start_matches("/jsonEditor/local/")
        .to_owned();
    if let ("POST", ["files", id, "replace"]) = (
        method.as_str(),
        route.split('/').collect::<Vec<_>>().as_slice(),
    ) {
        return respond(save::upload(dir, id.to_string(), query, req).await);
    }
    let session = req.headers().get("x-super-toolbox-account").cloned();
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), 64 * 1024 * 1024).await else {
        return error(413, "请求内容超过 64 MiB").into_response();
    };
    let result = tokio::task::spawn_blocking(move || {
        let mut body = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).map_err(|_| INVALID)?
        };
        let mut db = open(&dir)?;
        let ticket=if method=="POST" && route.ends_with("/preview") {super::json_result::Ticket::bind(&mut body, &route, session.as_ref().map_or(&[], |s| s.as_bytes()), &dir)} else {None};
        run(&mut db, method.as_str(), &route, &query, &body).map(|value|(value,ticket))
    })
    .await
    .unwrap_or(Err(STORAGE));
    match result {
        Ok((v,Some(ticket))) if v["streamed"]==true => ticket.response().unwrap_or_else(||respond(Err(STORAGE))),
        other=>respond(other.map(|(v,_)|v)),
    }
}

fn respond(result: Result<Value>) -> Response {
    let mut response = match result {
        Ok(value) => crate::ok(value),
        Err((code, message)) => error(code, message),
    }
    .into_response();
    response
        .headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    response
}

fn open(dir: &Path) -> Result<Connection> {
    let db = Connection::open(dir.join("json-local.sqlite")).map_err(|_| STORAGE)?;
    db.execute_batch(
        "PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS files(
            id TEXT PRIMARY KEY, path TEXT NOT NULL, name TEXT NOT NULL,
            size INTEGER NOT NULL, mtime_ns INTEGER NOT NULL,
            meta TEXT NOT NULL DEFAULT 'null', revision INTEGER NOT NULL DEFAULT 1);
        CREATE TABLE IF NOT EXISTS fingerprints(
            file_id TEXT PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
            digest BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS changes(
            file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
            part INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY(file_id,part));",
    )
    .map_err(|_| STORAGE)?;
    Ok(db)
}

fn stamp(meta: &Metadata) -> Result<i64> {
    let time = meta.modified().map_err(|_| MISSING)?;
    let ns = match time.duration_since(UNIX_EPOCH) {
        Ok(delta) => delta.as_nanos() as i128,
        Err(e) => -(e.duration().as_nanos() as i128),
    };
    i64::try_from(ns).map_err(|_| INVALID)
}

fn register(db: &Connection, path: &Path) -> Result<Value> {
    let meta = picker::inspect_json(path)
        .map_err(|_| (400, "请选择本机普通 .json 文件，不能使用链接或网络路径"))?;
    let name = path.file_name().and_then(|s| s.to_str()).ok_or(INVALID)?;
    let id = uuid::Uuid::new_v4().to_string();
    let ns = stamp(&meta)?;
    db.execute(
        "INSERT INTO files(id,path,name,size,mtime_ns) VALUES(?,?,?,?,?)",
        params![id, path.to_str().ok_or(INVALID)?, name, meta.len(), ns],
    )
    .map_err(|_| STORAGE)?;
    Ok(
        json!({"id":id,"name":name,"size":meta.len(),"readOnly":meta.permissions().readonly(),"mtime":ns.div_euclid(1_000_000),"revision":1}),
    )
}

fn list(db: &Connection) -> rusqlite::Result<Value> {
    let mut stmt =
        db.prepare("SELECT id,name,size,mtime_ns,revision,meta FROM files ORDER BY rowid DESC")?;
    let rows = stmt.query_map([],|r|{
        let ns = r.get::<_,i64>(3)?;
        let raw = r.get::<_,String>(5)?;
        Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"size":r.get::<_,u64>(2)?,
            "mtime":ns.div_euclid(1_000_000),"revision":r.get::<_,u64>(4)?,
            "meta":serde_json::from_str::<Value>(&raw).map_err(|_|rusqlite::Error::InvalidQuery)?}))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Value::Array(rows))
}

struct Source {
    path: PathBuf,
    size: u64,
    ns: i64,
    revision: u64,
}
impl Source {
    fn lookup(db: &Connection, id: &str) -> Result<Self> {
        let source = db
            .query_row(
                "SELECT path,size,mtime_ns,revision FROM files WHERE id=?",
                [id],
                |row| {
                    Ok(Self {
                        path: PathBuf::from(row.get::<_, String>(0)?),
                        size: row.get(1)?,
                        ns: row.get(2)?,
                        revision: row.get(3)?,
                    })
                },
            )
            .optional()
            .map_err(|_| STORAGE)?
            .ok_or(MISSING)?;
        Ok(source)
    }
    fn load(db: &Connection, id: &str) -> Result<Self> {
        let source = Self::lookup(db, id)?;
        source.check(&picker::inspect_json(&source.path).map_err(|_| MISSING)?)?;
        Ok(source)
    }
    fn check(&self, meta: &Metadata) -> Result<()> {
        if !meta.is_file() || self.size != meta.len() || self.ns != stamp(meta)? {
            return Err(CHANGED);
        }
        Ok(())
    }
    fn open_file(&self, writable: bool) -> Result<File> {
        let mut options = File::options();
        options.read(true).write(writable);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(
                windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT,
            );
        }
        let file = options.open(&self.path).map_err(|err| {
            if writable && err.kind() == std::io::ErrorKind::PermissionDenied {
                READ_ONLY
            } else {
                MISSING
            }
        })?;
        self.check(&file.metadata().map_err(|_| MISSING)?)?;
        Ok(file)
    }
    fn read(&self, query: &HashMap<String, String>) -> Result<Value> {
        let number = |k: &str| {
            query
                .get(k)
                .and_then(|s| s.parse::<u64>().ok())
                .ok_or(INVALID)
        };
        let offset = number("offset")?;
        let length = number("length")?;
        if offset > self.size || length > MAX_READ {
            return Err(INVALID);
        }
        let mut file = self.open_file(false)?;
        let mut buffer = vec![0; length.min(self.size - offset) as usize];
        file.seek(SeekFrom::Start(offset)).map_err(|_| MISSING)?;
        file.read_exact(&mut buffer).map_err(|_| CHANGED)?;
        let meta = file.metadata().map_err(|_| MISSING)?;
        self.check(&meta)?;
        Ok(json!({"data":STANDARD.encode(buffer),"readOnly":meta.permissions().readonly()}))
    }
}

fn run(
    db: &mut Connection,
    method: &str,
    route: &str,
    query: &HashMap<String, String>,
    body: &Value,
) -> Result<Value> {
    match (method, route.split('/').collect::<Vec<_>>().as_slice()) {
        ("POST", ["pick"]) => {
            if !body.is_null() && !body.as_object().is_some_and(|map| map.is_empty()) {
                return Err(INVALID);
            }
            match picker::pick_json().map_err(|_| (400, "无法打开系统文件选择器"))? {
                Some(path) => register(db, &path),
                None => Ok(Value::Null),
            }
        }
        ("GET", ["files"]) => list(db).map_err(|_| STORAGE),
        ("GET", ["files", id, "index"]) => save::index(db, id),
        ("POST", ["files", id, "preview"]) => save::preview(db, id, body),
        ("GET", ["files", id, "read"]) => Source::load(db, id)?.read(query),
        ("GET", ["files", id, "changes", part]) => {
            Source::load(db, id)?;
            let part = part
                .parse::<i64>()
                .ok()
                .filter(|v| *v >= 0)
                .ok_or(INVALID)?;
            let raw: Option<String> = db
                .query_row(
                    "SELECT content FROM changes WHERE file_id=? AND part=?",
                    params![id, part],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|_| STORAGE)?;
            let change = raw
                .map(|s| serde_json::from_str::<Value>(&s))
                .transpose()
                .map_err(|_| STORAGE)?;
            Ok(json!({"change":change}))
        }
        ("PUT", ["files", id]) => save::preferences(db, id, body),
        ("POST", ["files", id, "save"]) => save::replace(db, id, body, false),
        ("POST", ["files", id, "refresh"]) => save::replace(db, id, body, true),
        ("DELETE", ["files", id]) => {
            let revision = query
                .get("revision")
                .map(|v| v.parse::<i64>())
                .transpose()
                .map_err(|_| INVALID)?;
            let tx = db
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(|_| STORAGE)?;
            // Deleting a broken reference must work even if the source is gone.
            let current = tx
                .query_row("SELECT revision FROM files WHERE id=?", [id], |r| {
                    r.get::<_, i64>(0)
                })
                .optional()
                .map_err(|_| STORAGE)?
                .ok_or(MISSING)?;
            if revision.is_some_and(|v| v != current) {
                return Err(STALE);
            }
            tx.execute("DELETE FROM files WHERE id=?", [id])
                .map_err(|_| STORAGE)?;
            tx.commit().map_err(|_| STORAGE)?;
            Ok(json!({"ok":true}))
        }
        _ => Err((404, "未知本地 JSON 操作")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, extract::ConnectInfo};
    use std::fs;

    #[test]
    fn requires_authenticated_local_origin_and_no_proxy() {
        let mut req = Request::post("/jsonEditor/local/pick")
            .header("host", "127.0.0.1:4000")
            .extension(ConnectInfo(
                "127.0.0.1:1000".parse::<std::net::SocketAddr>().unwrap(),
            ))
            .body(Body::empty())
            .unwrap();
        assert!(!allowed(&req, true));
        req.extensions_mut().insert(crate::accounts::Authenticated);
        assert!(allowed(&req, true));
        assert!(!allowed(&req, false));
        req.headers_mut()
            .insert("origin", "http://localhost:5173".parse().unwrap());
        assert!(allowed(&req, false));
        req.headers_mut()
            .insert("origin", "https://example.org".parse().unwrap());
        assert!(!allowed(&req, false));
        req.headers_mut().remove("origin");
        *req.method_mut() = axum::http::Method::GET;
        assert!(allowed(&req, false));
        req.headers_mut()
            .insert("x-super-toolbox-service", "remote".parse().unwrap());
        assert!(!allowed(&req, false));
        assert!(!allowed(&req, true));
    }

    #[test]
    fn local_file_ranges_and_drafts_survive_restart_without_copying_source() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().canonicalize().unwrap();
        let path = dir.join("文档.JSON");
        let content = format!("[1,\"{}😸\",1]", "a".repeat(1024 * 1024 - 6));
        fs::write(&path, &content).unwrap();
        let mut db = open(&dir).unwrap();
        let args = HashMap::new();
        assert_eq!(
            run(&mut db, "POST", "pick", &args, &json!({"path":path})),
            Err(INVALID)
        );
        let source = register(&db, &path).unwrap();
        assert!(source.get("path").is_none());
        let id = source["id"].as_str().unwrap();
        let file = format!("files/{id}");
        let indexed = run(
            &mut db,
            "GET",
            &format!("{file}/index"),
            &args,
            &Value::Null,
        )
        .unwrap();
        assert_eq!(indexed["array"], true);
        assert_eq!(indexed["ranges"][1], json!([3, 1024 * 1024 + 3]));
        let mut query = HashMap::from([
            ("offset".into(), (1024 * 1024 - 2).to_string()),
            ("length".into(), "4".into()),
        ]);
        let read = format!("{file}/read");
        assert_eq!(
            run(&mut db, "GET", &read, &query, &Value::Null).unwrap()["data"],
            STANDARD.encode("😸")
        );
        query.insert("length".into(), (MAX_READ + 1).to_string());
        assert_eq!(
            run(&mut db, "GET", &read, &query, &Value::Null),
            Err(INVALID)
        );
        let change = json!({"start":2,"end":3,"text":"Z"});
        let write = json!({"revision":1,"meta":{"index":indexed},"part":0,"change":change});
        assert_eq!(save::preferences(&mut db, id, &write), Err(INVALID));
        // A pre-upgrade row must remain readable.
        db.execute(
            "UPDATE files SET meta=?,revision=4 WHERE id=?",
            params![write["meta"].to_string(), id],
        )
        .unwrap();
        db.execute(
            "INSERT INTO changes VALUES(?,0,?)",
            params![id, change.to_string()],
        )
        .unwrap();
        assert_eq!(save::preferences(&mut db, id, &write), Err(STALE));
        drop(db);
        assert!(dir.join("json-local.sqlite").metadata().unwrap().len() < content.len() as u64);
        let mut db = open(&dir).unwrap();
        let listed = list(&db).unwrap();
        assert!(listed[0].get("path").is_none());
        assert_eq!(listed[0]["meta"]["index"], indexed);
        let changes = format!("{file}/changes/0");
        assert_eq!(
            run(&mut db, "GET", &changes, &args, &Value::Null).unwrap()["change"],
            change
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), content);
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(UNIX_EPOCH)
            .unwrap();
        assert_eq!(
            run(&mut db, "GET", &read, &query, &Value::Null),
            Err(CHANGED)
        );
        assert_eq!(save::preferences(&mut db, id, &write), Err(CHANGED));
        fs::remove_file(&path).unwrap();
        assert_eq!(
            run(&mut db, "GET", &changes, &args, &Value::Null),
            Err(MISSING)
        );
        let mut removal = HashMap::from([("revision".into(), "3".into())]);
        assert_eq!(
            run(&mut db, "DELETE", &file, &removal, &Value::Null)
                .unwrap_err()
                .0,
            409
        );
        assert_eq!(list(&db).unwrap()[0]["revision"], 4);
        removal.insert("revision".into(), "4".into());
        run(&mut db, "DELETE", &file, &removal, &Value::Null).unwrap();
        assert_eq!(
            db.query_row("SELECT count(*) FROM changes", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
    #[test]
    fn explicit_save_and_refresh_are_revision_checked_and_preserve_bom() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().canonicalize().unwrap();
        let path = dir.join("same.json");
        let content = "\u{feff}{\"a\":1}";
        fs::write(&path, content).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        }
        let mut db = open(&dir).unwrap();
        let row = register(&db, &path).unwrap();
        let id = row["id"].as_str().unwrap();
        let meta = json!({"prefs":{"indent":2,"undo":{"text":"secret"}},"version":2,"updatedAt":2});
        let init = json!({"meta":meta,"revision":1});
        save::preferences(&mut db, id, &init).unwrap();
        assert_eq!(save::preferences(&mut db, id, &init), Err(STALE));
        assert!(list(&db).unwrap()[0]["meta"]["prefs"].get("undo").is_none());
        let save = format!("files/{id}/save");
        let refresh = format!("files/{id}/refresh");
        let query = HashMap::new();
        db.execute("INSERT INTO changes VALUES(?,0,'{}')", [id])
            .unwrap();
        let mut body = json!({"meta":meta,"revision":2,"parts":[{"part":0,"text":"{"}]});
        assert_eq!(
            run(&mut db, "POST", &save, &query, &body).unwrap_err().0,
            400
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), content);
        assert_eq!(
            db.query_row("SELECT count(*) FROM changes", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        body["parts"][0]["text"] = json!("[123]");
        let saved = run(&mut db, "POST", &save, &query, &body).unwrap();
        assert_eq!(saved, list(&db).unwrap()[0]);
        assert_eq!(saved["meta"]["bytes"], 8);
        assert_eq!(saved["meta"]["changed"], json!([]));
        assert_eq!(
            db.query_row("SELECT count(*) FROM changes", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), "\u{feff}[123]");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o640);
        }
        assert_eq!(run(&mut db, "POST", &save, &query, &body), Err(STALE));
        let time = path.metadata().unwrap().modified().unwrap();
        fs::write(&path, "\u{feff}[456]").unwrap();
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(time)
            .unwrap();
        body["revision"] = json!(3);
        assert_eq!(run(&mut db, "POST", &save, &query, &body), Err(CHANGED));
        assert_eq!(run(&mut db, "POST", &refresh, &query, &init), Err(STALE));
        let refreshed = run(&mut db, "POST", &refresh, &query, &json!({"revision":3})).unwrap();
        assert_eq!(refreshed["meta"]["version"], 3);
        assert_eq!(refreshed["meta"]["prefs"], json!({"indent":2}));
        assert_eq!(fs::read_to_string(&path).unwrap(), "\u{feff}[456]");
        #[cfg(unix)]
        {
            let target = dir.join("target.json");
            fs::rename(&path, &target).unwrap();
            std::os::unix::fs::symlink(&target, &path).unwrap();
            body["revision"] = json!(4);
            assert_eq!(run(&mut db, "POST", &save, &query, &body), Err(MISSING));
            assert_eq!(run(&mut db, "POST", &refresh, &query, &body), Err(MISSING));
            assert_eq!(fs::read_to_string(&target).unwrap(), "\u{feff}[456]");
        }
    }

    #[tokio::test]
    async fn streaming_replace_keeps_bom_rejects_partial_writes_and_reindexes() {
        use axum::body::Bytes;
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().canonicalize().unwrap();
        let path = dir.join("文档.json");
        let old = "\u{feff}[1]";
        fs::write(&path, old).unwrap();
        let mut db = open(&dir).unwrap();
        let row = register(&db, &path).unwrap();
        let id = row["id"].as_str().unwrap();
        save::preferences(
            &mut db,
            id,
            &json!({"revision":1,"meta":{"updatedAt":1,"prefs":{"indent":2}}}),
        )
        .unwrap();
        let query = HashMap::from([("revision".to_owned(), "2".to_owned())]);
        let post = |data| {
            Request::post(format!("/jsonEditor/local/files/{id}/replace"))
                .header("host", "127.0.0.1:4000")
                .header("origin", "http://localhost:5173")
                .header("content-type", "application/octet-stream")
                .extension(ConnectInfo(
                    "127.0.0.1:1000".parse::<std::net::SocketAddr>().unwrap(),
                ))
                .extension(crate::accounts::Authenticated)
                .body(data)
                .unwrap()
        };
        let interrupted = Body::from_stream(futures_util::stream::iter([
            Ok(Bytes::from_static(b"[]")),
            Err(std::io::Error::other("disconnected")),
        ]));
        for body in [interrupted, Body::from("{")] {
            assert_eq!(
                save::upload(dir.clone(), id.into(), query.clone(), post(body))
                    .await
                    .unwrap_err()
                    .0,
                400
            );
            assert_eq!(fs::read_to_string(&path).unwrap(), old);
        }
        let mut too_big = post(Body::empty());
        too_big
            .headers_mut()
            .insert("content-length", "4294967296".parse().unwrap());
        assert_eq!(
            save::upload(dir.clone(), id.into(), query.clone(), too_big)
                .await
                .unwrap_err()
                .0,
            413
        );
        let row = format!(r#""{}""#, "x".repeat(900_000));
        let content = format!("[{}]", vec![row; 12].join(","));
        let body = Body::from_stream(futures_util::stream::iter([
            Ok::<_, std::io::Error>(Bytes::from_static(b"\xef")),
            Ok(Bytes::from_static(b"\xbb\xbf")),
            Ok(Bytes::from(content.clone())),
        ]));
        let response = handle(dir.clone(), false, query.clone(), post(body)).await;
        let result: Value = serde_json::from_slice(
            &axum::body::to_bytes(response.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(result["result"], list(&db).unwrap()[0]);
        assert_eq!(result["result"]["meta"]["version"], 2);
        assert_eq!(result["result"]["meta"]["prefs"]["indent"], 2);
        assert_eq!(
            result["result"]["meta"]["index"]["ranges"]
                .as_array()
                .unwrap()
                .len(),
            12
        );
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            format!("\u{feff}{content}")
        );
        assert_eq!(
            save::upload(
                dir.clone(),
                id.into(),
                query.clone(),
                post(Body::from("[]"))
            )
            .await,
            Err(STALE)
        );
        let preview = run(
            &mut db,
            "POST",
            &format!("files/{id}/preview"),
            &query,
            &json!({"lang":"javascript","revision":3,"filter":"return index === 1"}),
        )
        .unwrap();
        assert_eq!(preview["ids"], STANDARD.encode(1u32.to_le_bytes()));
        let updated = HashMap::from([("revision".to_owned(), "3".to_owned())]);
        let saved = save::upload(dir.clone(), id.into(), updated, post(Body::from("[]")))
            .await
            .unwrap();
        assert!(saved["meta"]["index"].is_null());
        assert_eq!(fs::read_to_string(&path).unwrap(), "\u{feff}[]");
    }

    #[test]
    fn large_save_uses_original_ranges_and_reindexes() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().canonicalize().unwrap();
        let path = dir.join("large.json");
        let page = format!(" \"{}\"\n", "x".repeat(900_000));
        // Remain above the paging threshold after three large rows shrink.
        let mut parts = vec![page; 15];
        let array = |parts: &[String]| format!("\u{feff}  [ {} ]\r\n", parts.join(","));
        fs::write(&path, array(&parts)).unwrap();
        let mut db = open(&dir).unwrap();
        let row = register(&db, &path).unwrap();
        let id = row["id"].as_str().unwrap();
        let index = save::index(&db, id).unwrap();
        assert_eq!(index["ranges"].as_array().unwrap().len(), parts.len());
        let mut meta = json!({"version":1,"updatedAt":1,"prefs":{},"index":index});
        save::preferences(&mut db, id, &json!({"revision":1,"meta":meta})).unwrap();
        meta["index"]["ranges"][1] = json!([0, 1]);
        meta["version"] = json!(2);
        let body = json!({"revision":2,"meta":meta,"parts":[{"part":12,"text":"true"},{"part":1,"text":"\"猫\""}]});
        let forged = json!({"index":meta["index"],"version":1,"prefs":{}});
        db.execute(
            "UPDATE files SET meta=? WHERE id=?",
            params![forged.to_string(), id],
        )
        .unwrap();
        assert_eq!(save::replace(&mut db, id, &body, false), Err(CHANGED));
        db.execute(
            "UPDATE files SET meta=? WHERE id=?",
            params![
                json!({"index":index,"version":1,"prefs":{}}).to_string(),
                id
            ],
        )
        .unwrap();
        let saved = save::replace(&mut db, id, &body, false).unwrap();
        parts[12] = "true".into();
        parts[1] = "\"猫\"".into();
        let expected = array(&parts);
        assert_eq!(fs::read(&path).unwrap(), expected.as_bytes());
        assert_eq!(saved["meta"]["bytes"], expected.len());
        assert_eq!(saved["meta"]["index"], save::index(&db, id).unwrap());
        assert_ne!(saved["meta"]["index"], index);
        assert_eq!(saved["meta"]["index"]["metrics"][0], json!([2, 2]));
        let refreshed = save::replace(&mut db, id, &json!({"revision":3}), true).unwrap();
        assert_eq!(refreshed["meta"]["index"], saved["meta"]["index"]);

        // Pre-fingerprint records have ranges but no counts. A forged range
        // must still fail before a compatible row can upgrade on save.
        db.execute("DELETE FROM fingerprints WHERE file_id=?", [id])
            .unwrap();
        let mut legacy = saved["meta"]["index"].clone();
        let body = json!({"revision":4,"meta":meta,"parts":[{"part":1,"text":"[1,2]"}]});
        legacy.as_object_mut().unwrap().remove("metrics");
        let mut bad = legacy.clone();
        bad["ranges"][1] = json!([0, 1]);
        db.execute(
            "UPDATE files SET meta=? WHERE id=?",
            params![json!({"index":bad,"version":1,"prefs":{}}).to_string(), id],
        )
        .unwrap();
        assert_eq!(save::replace(&mut db, id, &body, false), Err(CHANGED));
        db.execute(
            "UPDATE files SET meta=? WHERE id=?",
            params![
                json!({"index":legacy,"version":1,"prefs":{}}).to_string(),
                id
            ],
        )
        .unwrap();
        let upgraded = save::replace(&mut db, id, &body, false).unwrap();
        assert_eq!(upgraded["meta"]["index"]["metrics"][0], json!([3, 6]));
    }
}
