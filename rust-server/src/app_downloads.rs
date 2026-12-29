use axum::extract::{FromRequest, Multipart, Request};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::io::AsyncWriteExt;

#[derive(Clone)]
pub(crate) struct AppDownloads {
    directory: Option<PathBuf>,
    history: PathBuf,
    db: Arc<Mutex<Option<Connection>>>,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn download_cursor(db: &Connection) -> rusqlite::Result<i64> {
    db.query_row(
        "SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name='downloads'),0)",
        [],
        |r| r.get(0),
    )
}

impl AppDownloads {
    pub fn new(data: &Path, directory: Option<PathBuf>) -> Self {
        Self {
            directory,
            history: data.join("download-history.db"),
            db: Default::default(),
        }
    }
    pub fn without_directory(&self) -> Self {
        Self {
            directory: None,
            ..self.clone()
        }
    }
    pub fn directory(&self) -> Result<PathBuf, String> {
        self.directory
            .clone()
            .ok_or_else(|| "无法获取系统下载目录".into())
    }
    fn with_db<T>(
        &self,
        run: impl FnOnce(&Connection) -> rusqlite::Result<T>,
    ) -> Result<T, String> {
        let mut db = self.db.lock().map_err(|_| "下载记录不可用")?;
        if db.is_none() {
            let conn = Connection::open(&self.history).map_err(err)?;
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS downloads(
              id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, size INTEGER NOT NULL,
              created INTEGER NOT NULL, kind TEXT NOT NULL)",
            )
            .map_err(err)?;
            *db = Some(conn);
        }
        run(db.as_ref().unwrap()).map_err(err)
    }
    pub fn record(&self, path: &Path, kind: &str) -> Result<Value, String> {
        if self.directory.is_none() {
            return Ok(Value::Null);
        }
        let size = path.metadata().map_err(err)?.len();
        let created = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(err)?
            .as_millis() as i64;
        let path = path.to_str().ok_or("文件路径编码无效")?;
        // Explorer expects ordinary drive and UNC paths after canonicalization.
        #[cfg(windows)]
        let display_path = if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{unc}")
        } else {
            path.strip_prefix(r"\\?\").unwrap_or(path).to_owned()
        };
        #[cfg(windows)]
        let path = display_path.as_str();
        self.with_db(|db| {
            db.execute(
                "INSERT INTO downloads(path,size,created,kind) VALUES (?1,?2,?3,?4)",
                params![path, size, created, kind],
            )?;
            Ok(entry(db.last_insert_rowid(), path, size, created, kind))
        })
        .map_err(|e| format!("已保存到 {path}，但下载记录写入失败：{e}"))
    }
    fn list(&self, query: &HashMap<String, String>) -> Result<Value, String> {
        let directory = self.directory()?;
        let param = |name: &str| {
            query
                .get(name)
                .map(|v| v.parse::<i64>())
                .transpose()
                .map_err(err)
        };
        let after = param("after")?;
        let before = param("before")?;
        let limit = param("limit")?.or(before.map(|_| 50));
        if after.is_some() && before.is_some() || limit.is_some_and(|n| !(1..=200).contains(&n)) {
            return Err("无效的下载分页参数".into());
        }
        // Legacy requests without a limit keep the complete descending result.
        // A bounded poll must consume the oldest unseen IDs first, even across gaps.
        let incremental = after.is_some() && limit.is_some();
        self.with_db(|db| {
            let tx = db.unchecked_transaction()?;
            let mut cursor = download_cursor(&tx)?;
            let upper = before.map_or(cursor, |id| id.saturating_sub(1));
            let mut stmt = tx.prepare_cached(if incremental {
                "SELECT id,path,size,created,kind FROM downloads WHERE id>?1 AND id<=?2 ORDER BY id ASC LIMIT ?3"
            } else {
                "SELECT id,path,size,created,kind FROM downloads WHERE id>?1 AND id<=?2 ORDER BY id DESC LIMIT ?3"
            })?;
            let mut records = stmt
                .query_map(params![after.unwrap_or(0), upper, limit.map_or(-1, |n| n+1)], |r| {
                    Ok(entry(
                        r.get(0)?,
                        &r.get::<_, String>(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        &r.get::<_, String>(4)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            drop(stmt);
            tx.commit()?;
            let has_more = limit.is_some_and(|n| records.len() > n as usize);
            if has_more {
                records.pop();
            }
            if incremental {
                records.reverse();
                if has_more {
                    cursor = records[0]["id"].as_i64().unwrap();
                }
            }
            let mut page = json!({"directory":directory,"cursor":cursor});
            page["records"] = Value::Array(records);
            if limit.is_some() {
                page["hasMore"] = json!(has_more);
            }
            Ok(page)
        })
    }
    // Keep browser records per account and separate from desktop history.
    pub(crate) fn web_exports(&self) -> Self {
        Self {
            directory: self
                .directory
                .clone()
                .or_else(|| std::env::home_dir().map(|p| p.join("Downloads"))),
            history: self.history.with_file_name("web-database-exports.db"),
            db: Default::default(),
        }
    }
    pub async fn web_export(&self, save: bool, req: Request) -> Result<Value, String> {
        let exports = self.web_exports();
        let directory = exports.directory()?;
        if save {
            let record = exports.save(req, "database").await?;
            return Ok(json!({"id":record["id"], "name":record["name"]}));
        }
        let file = exports.record_path(req).await?;
        if file.parent() != Some(directory.as_path()) {
            return Err("导出记录不在下载目录".into());
        }
        show_file(&file, true).await
    }

    async fn record_path(&self, req: Request) -> Result<PathBuf, String> {
        let axum::Json(body) = axum::Json::<Value>::from_request(req, &())
            .await
            .map_err(err)?;
        let id = body["id"].as_i64().ok_or("无效下载记录")?;
        self.with_db(|db| {
            db.query_row("SELECT path FROM downloads WHERE id=?1", [id], |r| {
                r.get::<_, String>(0)
            })
        })
        .map(PathBuf::from)
        .map_err(|_| "下载记录不存在".into())
    }

    fn validate_name(name: &str, kind: &str) -> Result<(), String> {
        if name.trim().is_empty()
            || name.ends_with(['.', ' '])
            || name.contains(['/', '\\', ':', '<', '>', '"', '|', '?', '*'])
            || name.chars().any(char::is_control)
        {
            return Err("文件名无效，请检查名称".into());
        }
        if kind == "database"
            && !matches!(
                Path::new(name).extension().and_then(|s| s.to_str()),
                Some("csv" | "xlsx" | "json")
            )
        {
            return Err("仅支持数据库导出格式".into());
        }
        Ok(())
    }

    // Only the already-authorized export job can supply the source file. Never
    // accept paths from the caller, or publish a partial download.
    pub(crate) fn save_export(&self, mut input: std::fs::File, name: &str, desktop: bool) -> Result<Value, String> {
        Self::validate_name(name, "database")?;
        let directory = self.directory()?;
        std::fs::create_dir_all(&directory).map_err(err)?;
        let mut temp = tempfile::NamedTempFile::new_in(&directory).map_err(err)?;
        std::io::copy(&mut input, temp.as_file_mut()).map_err(err)?;
        temp.as_file().sync_all().map_err(err)?;
        let path = publish(temp, &directory.join(name))?;
        if desktop {
            self.record(&path, "export")
        } else {
            let record = self.record(&path, "database")?;
            Ok(json!({"id":record["id"], "name":record["name"]}))
        }
    }

    async fn save(&self, req: Request, kind: &str) -> Result<Value, String> {
        let directory = self.directory()?;
        // Remote service exports enter here before the desktop route's body-limit layer.
        let mut req = req;
        axum::extract::DefaultBodyLimit::disable().apply(&mut req);
        let mut form = Multipart::from_request(req, &()).await.map_err(err)?;
        let mut file = form.next_field().await.map_err(err)?.ok_or("缺少文件")?;
        if file.name() != Some("file") {
            return Err("缺少文件".into());
        }
        let name = file.file_name().ok_or("缺少文件名")?.to_owned();
        Self::validate_name(&name, kind)?;
        tokio::fs::create_dir_all(&directory).await.map_err(err)?;
        let temp = tempfile::NamedTempFile::new_in(&directory).map_err(err)?;
        let mut output = tokio::fs::File::from_std(temp.reopen().map_err(err)?);
        while let Some(chunk) = file.chunk().await.map_err(err)? {
            output.write_all(&chunk).await.map_err(err)?;
        }
        output.flush().await.map_err(err)?;
        output.sync_all().await.map_err(err)?;
        drop(output);
        let target = directory.join(name);
        let exports = self.clone();
        let kind = kind.to_owned();
        tokio::task::spawn_blocking(move || {
            let path = publish(temp, &target)?;
            exports.record(&path, &kind)
        })
        .await
        .map_err(err)?
    }
    pub async fn handle(
        self,
        path: &str,
        query: HashMap<String, String>,
        req: Request,
    ) -> Result<Value, String> {
        let method = req.method().clone();
        if method == "GET" && path == "appDownloads/directory" {
            return Ok(json!({"directory":self.directory()?}));
        }
        if method == "POST" && path == "appDownloads/save" {
            let kind = if query.get("kind").is_some_and(|s| s == "download") {
                "download"
            } else {
                "export"
            };
            return self.save(req, kind).await;
        }
        if method == "POST" && matches!(path, "appDownloads/open" | "appDownloads/reveal") {
            let file = self.record_path(req).await?;
            return show_file(&file, path.ends_with("/reveal")).await;
        }
        if path != "appDownloads" {
            return Err("未知下载操作".into());
        }
        tokio::task::spawn_blocking(move || match method.as_str() {
            "GET" => self.list(&query),
            "DELETE" => self.with_db(|db| {
                let tx = db.unchecked_transaction()?;
                tx.execute("DELETE FROM downloads", [])?;
                let result = if query.contains_key("cursor") {
                    json!({"cursor":download_cursor(&tx)?})
                } else {
                    Value::Null
                };
                tx.commit()?;
                Ok(result)
            }),
            _ => Err("无效操作".into()),
        })
        .await
        .map_err(err)?
    }
}

fn entry(id: i64, path: &str, size: u64, created: i64, kind: &str) -> Value {
    let name = Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(path);
    json!({"id":id,"path":path,"name":name,"size":size,"createdAt":created,"kind":kind})
}

// Publish only complete files. Concurrent exports must never replace each other.
fn publish(mut temp: tempfile::NamedTempFile, target: &Path) -> Result<PathBuf, String> {
    let stem = target
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or("文件名无效")?;
    let suffix = target
        .extension()
        .map(|s| format!(".{}", s.to_string_lossy()))
        .unwrap_or_default();
    let mut path = target.to_owned();
    for i in 1..=10000 {
        match temp.persist_noclobber(&path) {
            Ok(_) => return Ok(path),
            Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => {
                temp = e.file;
                path = target.with_file_name(format!("{stem} ({i}){suffix}"));
            }
            Err(e) => return Err(err(e.error)),
        }
    }
    Err("同名文件过多".into())
}

async fn show_file(path: &Path, reveal: bool) -> Result<Value, String> {
    if !path.is_absolute() || !path.symlink_metadata().is_ok_and(|m| m.is_file()) {
        return Err("文件已移动、删除或不可访问".into());
    }
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !reveal
        && !matches!(
            ext.as_str(),
            "json"
                | "txt"
                | "csv"
                | "ts"
                | "patch"
                | "png"
                | "jpg"
                | "jpeg"
                | "webp"
                | "gif"
                | "svg"
                | "pdf"
                | "mp3"
                | "mp4"
                | "mov"
                | "zip"
                | "ntshare"
                | "xlsx"
                | "docx"
        )
    {
        return Err("此类型请通过“查看文件位置”手动打开".into());
    }
    #[cfg(windows)]
    {
        let mut cmd = tokio::process::Command::new("explorer.exe");
        if reveal {
            cmd.arg("/select,");
        }
        let mut child = cmd.arg(path).spawn().map_err(err)?;
        tokio::spawn(async move {
            let _ = child.wait().await;
        });
    }
    #[cfg(not(windows))]
    {
        #[cfg(target_os = "macos")]
        let status = {
            let mut cmd = tokio::process::Command::new("/usr/bin/open");
            if reveal {
                cmd.arg("-R");
            }
            cmd.arg(path).status().await.map_err(err)?
        };
        #[cfg(not(target_os = "macos"))]
        let status = tokio::process::Command::new("xdg-open")
            .arg(if reveal {
                path.parent().unwrap_or(path)
            } else {
                path
            })
            .status()
            .await
            .map_err(err)?;
        if !status.success() {
            return Err("操作失败，请检查文件关联或使用“查看文件位置”".into());
        }
    }
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{to_bytes, Body};
    use tower::ServiceExt;

    #[test]
    fn direct_exports_preserve_bytes_history_and_existing_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data");
        std::fs::write(&path, b"\xef\xbb\xbfid\r\n9007199254740993").unwrap();
        let read = || std::fs::File::open(&path).unwrap();
        let app = AppDownloads::new(dir.path(), Some(dir.path().to_owned()));
        let web = app.web_exports();
        for name in ["../a.csv", "a.exe", "d:a.csv", "a.csv "] {
            assert!(web.save_export(read(), name, false).is_err());
        }
        let saved = app.save_export(read(), "a.csv", true).unwrap();
        assert_eq!(saved["kind"], "export");
        assert_eq!(saved["name"], "a.csv");
        let saved = web.save_export(read(), "a.csv", false).unwrap();
        assert_eq!(saved, json!({"id":1,"name":"a (1).csv"}));
        for name in ["a.csv","a (1).csv"] {
            assert_eq!(std::fs::read(dir.path().join(name)).unwrap(),std::fs::read(&path).unwrap());
        }
    }

    #[test]
    #[ignore = "manual full history versus first page comparison"]
    fn compare_download_pages() {
        for count in [10_000, 100_000] {
            let tmp = tempfile::tempdir().unwrap();
            let history = AppDownloads::new(tmp.path(), Some(tmp.path().to_owned()));
            history.with_db(|db| db.execute(
                "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?1)
                 INSERT INTO downloads(path,size,created,kind)
                 SELECT printf('/downloads/report-%05d.pdf',i),123456,1800000000000,'export' FROM n",
                [count],
            )).unwrap();
            let mut first = Vec::new();
            for limit in [None, Some(50)] {
                let query = limit
                    .map(|n| ("limit".to_string(), n.to_string()))
                    .into_iter()
                    .collect();
                let start = std::time::Instant::now();
                let page = history.list(&query).unwrap();
                let bytes = serde_json::to_vec(&page).unwrap().len();
                let elapsed = start.elapsed();
                let rows = page["records"].as_array().unwrap();
                assert_eq!(rows.len(), limit.unwrap_or(count));
                if limit.is_none() {
                    first = rows[..50].to_vec();
                } else {
                    assert_eq!(*rows, first);
                }
                eprintln!("downloads n={count} limit={limit:?} bytes={bytes} elapsed={elapsed:?}");
            }
        }
    }

    #[tokio::test]
    async fn download_pages_follow_independent_cursors_and_clear_boundary() {
        let tmp = tempfile::tempdir().unwrap();
        let history = AppDownloads::new(tmp.path(), Some(tmp.path().to_owned()));
        let insert = |count: i64| {
            history
                .with_db(|db| {
                    db.execute(
                        "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?1)
                INSERT INTO downloads(path,size,created,kind) SELECT 'test',0,1,'download' FROM n",
                        [count],
                    )
                })
                .unwrap()
        };
        let list = |params: &[(&str, &str)]| {
            history.list(
                &params
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .collect(),
            )
        };
        insert(51);
        let first = list(&[("limit", "50")]).unwrap();
        assert_eq!(first["records"].as_array().unwrap().len(), 50);
        assert_eq!(first["records"][49]["id"], 2);
        assert_eq!(first["hasMore"], true);
        assert_eq!(first["cursor"], 51);
        insert(101);
        history
            .with_db(|db| db.execute("DELETE FROM downloads WHERE id=56", []))
            .unwrap();
        let older = list(&[("before", "2"), ("limit", "50")]).unwrap();
        assert_eq!(older["records"][0]["id"], 1);
        assert_eq!(older["hasMore"], false);
        let delta = list(&[("after", "51"), ("limit", "50")]).unwrap();
        assert_eq!(delta["records"][49]["id"], 52);
        assert_eq!(delta["cursor"], 102);
        assert_eq!(delta["hasMore"], true);
        let next = list(&[("after", "102"), ("limit", "50")]).unwrap();
        assert_eq!(next["records"][49]["id"], 103);
        assert_eq!(next["cursor"], 152);
        assert_eq!(next["hasMore"], false);
        assert!(list(&[("limit", "0")]).is_err());
        assert!(list(&[("limit", "201")]).is_err());
        assert!(list(&[("before", "1"), ("after", "2")]).is_err());
        let cleared = history
            .clone()
            .handle(
                "appDownloads",
                HashMap::from([("cursor".into(), "1".into())]),
                Request::delete("/appDownloads")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(cleared["cursor"], 152);
        insert(1);
        let fresh = list(&[("after", "152"), ("limit", "50")]).unwrap();
        assert_eq!(fresh["records"][0]["id"], 153);
    }

    fn upload(name: &str, content: &str) -> Request {
        Request::post("/appDownloads/save")
            .header("host","127.0.0.1:1234")
            .header("x-super-toolbox-desktop","fixture")
            .header("content-type","multipart/form-data; boundary=abc")
            .body(Body::from(format!("--abc\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\n\r\n{content}\r\n--abc--\r\n"))).unwrap()
    }
    #[tokio::test]
    async fn local_export_requires_direct_loopback_and_isolates_records() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path().join("data");
        let dir = tmp.path().join("downloads");
        std::fs::write(tmp.path().join("index.html"), "test").unwrap();
        let app = crate::router(
            tmp.path().into(),
            data.clone(),
            Some(crate::Desktop {
                host: "127.0.0.1:1234".into(),
                token: "fixture".into(),
                media: "private".into(),
                download_dir: Some(dir.clone()),
            }),
        )
        .unwrap();
        let make = |name: &str, peer: &str| {
            let mut req = upload(name, "[]");
            *req.uri_mut() = "/databaseManager/localExport/save".parse().unwrap();
            req.extensions_mut().insert(axum::extract::ConnectInfo(
                peer.parse::<std::net::SocketAddr>().unwrap(),
            ));
            req.headers_mut()
                .insert("origin", "http://127.0.0.1:1234".parse().unwrap());
            req
        };
        let local = "127.0.0.1:5678";
        let mut proxy = make("proxy.json", local);
        proxy
            .headers_mut()
            .insert("x-forwarded-host", "localhost".parse().unwrap());
        let mut no_origin = make("missing.json", local);
        no_origin.headers_mut().remove("origin");
        for req in [proxy, no_origin, make("remote.json", "192.0.2.1:5678")] {
            let response = app.clone().oneshot(req).await.unwrap();
            let result: Value =
                serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap())
                    .unwrap();
            assert_eq!(result["code"], 403, "{result}");
        }
        assert!(!dir.exists());
        for (name, expected) in [
            ("../bad.json", false),
            ("script.cmd", false),
            ("表.json", true),
            ("表.json", true),
        ] {
            let response = app.clone().oneshot(make(name, local)).await.unwrap();
            let result: Value =
                serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap())
                    .unwrap();
            assert_eq!(result["success"], expected, "{result}");
            assert!(result["result"].get("path").is_none());
        }
        assert_eq!(
            std::fs::read_to_string(dir.join("表 (1).json")).unwrap(),
            "[]"
        );
        let history = AppDownloads::new(&data, Some(dir.clone()));
        assert_eq!(history.list(&HashMap::new()).unwrap()["records"], json!([]));
        let reveal = |body: Value| {
            Request::post("/databaseManager/localExport/reveal")
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap()
        };
        assert!(history
            .web_export(false, reveal(json!({"path":dir.join("表.json")})))
            .await
            .is_err());
        std::fs::remove_file(dir.join("表 (1).json")).unwrap();
        let error = history
            .web_export(false, reveal(json!({"id":2})))
            .await
            .unwrap_err();
        assert!(error.contains("文件已移动"), "{error}");
    }

    #[tokio::test]
    async fn desktop_export_round_trip() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path().join("data");
        let dir = tmp.path().join("用户 下载");
        std::fs::write(tmp.path().join("index.html"), "test").unwrap();
        let app = crate::router(
            tmp.path().into(),
            data.clone(),
            Some(crate::Desktop {
                host: "127.0.0.1:1234".into(),
                token: "fixture".into(),
                media: "private".into(),
                download_dir: Some(dir.clone()),
            }),
        )
        .unwrap();
        let mut bad = upload("bad.txt", "bad");
        bad.headers_mut().remove("x-super-toolbox-desktop");
        assert_eq!(app.clone().oneshot(bad).await.unwrap().status(), 403);
        for (name, expected) in [
            ("../bad.txt", false),
            ("设计.json", true),
            ("设计.json", true),
        ] {
            let response = app.clone().oneshot(upload(name, "内容")).await.unwrap();
            let result: Value =
                serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap())
                    .unwrap();
            assert_eq!(result["success"], expected, "{result}");
        }
        drop(app);
        assert!(!tmp.path().join("bad.txt").exists());
        let history = AppDownloads::new(&data, Some(dir.clone()));
        let page = history.list(&HashMap::new()).unwrap();
        assert_eq!(page["records"].as_array().unwrap().len(), 2);
        assert_eq!(page["records"][0]["name"], "设计 (1).json");
        assert_eq!(page["records"][0]["size"], 6);
        assert_eq!(
            history
                .list(&HashMap::from([("after".into(), "1".into())]))
                .unwrap()["records"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        history
            .clone()
            .handle(
                "appDownloads",
                HashMap::new(),
                Request::delete("/appDownloads")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(history.list(&HashMap::new()).unwrap()["cursor"], 2);
        assert_eq!(history.list(&HashMap::new()).unwrap()["records"], json!([]));
        for name in ["设计.json", "设计 (1).json"] {
            assert_eq!(std::fs::read_to_string(dir.join(name)).unwrap(), "内容");
        }
        assert!(show_file(&dir.join("missing.json"), true).await.is_err());
    }
}
