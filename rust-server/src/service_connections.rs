use crate::{error, ok};
use axum::{
    body::{to_bytes, Body, HttpBody},
    extract::Request,
    http::{header, HeaderMap, Method, Uri},
    response::{IntoResponse, Response},
};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    io::ErrorKind,
    net::Ipv4Addr,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
    time::Duration,
};
use uuid::Uuid;

mod queries;
pub(crate) use queries::close_orphan;

pub(crate) const OFFLINE: &str = "无法连接服务，请检查地址和网络";

#[derive(Clone, Serialize, Deserialize)]
struct Connection {
    id: String,
    name: String,
    url: String,
}

pub(crate) struct Connections {
    file: PathBuf,
    entries: Mutex<Option<Vec<Connection>>>,
    client: reqwest::Result<Client>,
}

const INVALID_URL: &str =
    "请输入 HTTPS 服务地址，或本机、私有 IPv4 的 HTTP 地址，不含路径、账号、参数或片段";
const READ_ERROR: &str = "无法读取服务连接配置";
const WRITE_ERROR: &str = "无法保存服务连接配置";
const NOT_FOUND: &str = "服务连接不存在，请重新选择";

fn origin(raw: &str) -> Result<String, &'static str> {
    let raw = raw.trim();
    let (_, authority) = raw.split_once("://").ok_or(INVALID_URL)?;
    let authority = authority.strip_suffix('/').unwrap_or(authority);
    if authority.is_empty()
        || authority.contains(['/', '\\', '@', '?', '#', '%'])
        || authority.chars().any(char::is_whitespace)
        || authority.chars().any(char::is_control)
    {
        return Err(INVALID_URL);
    }
    let url = Url::parse(raw).map_err(|_| INVALID_URL)?;
    let host = url.host_str().ok_or(INVALID_URL)?;
    let local = matches!(host, "localhost" | "[::1]")
        || host
            .parse::<Ipv4Addr>()
            .is_ok_and(|ip| ip.is_loopback() || ip.is_private());
    if url.port() == Some(0) || !(url.scheme() == "https" || (url.scheme() == "http" && local)) {
        return Err(INVALID_URL);
    }
    Ok(url.origin().ascii_serialization())
}

impl Connections {
    pub(crate) fn new(data: &Path) -> Self {
        let file = data.join("service-connections.json");
        let entries = match std::fs::read(&file) {
            Ok(bytes) => serde_json::from_slice::<Vec<Connection>>(&bytes)
                .ok()
                .filter(|list| {
                    list.iter().all(|entry| {
                        origin(&entry.url) == Ok(entry.url.clone())
                            && Uuid::parse_str(&entry.id).is_ok()
                    })
                }),
            Err(e) if e.kind() == ErrorKind::NotFound => Some(Vec::new()),
            Err(_) => None,
        };
        Self {
            file,
            entries: Mutex::new(entries),
            client: Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .no_proxy()
                .connect_timeout(Duration::from_secs(10))
                .read_timeout(Duration::from_secs(300))
                .build(),
        }
    }

    fn lock(&self) -> Result<MutexGuard<'_, Option<Vec<Connection>>>, &'static str> {
        self.entries.lock().map_err(|_| READ_ERROR)
    }

    fn list(&self) -> Result<Vec<Connection>, &'static str> {
        self.lock()?.clone().ok_or(READ_ERROR)
    }

    // Serialize edits and publish the new snapshot only after the atomic replace succeeds.
    fn edit<T>(
        &self,
        change: impl FnOnce(&mut Vec<Connection>) -> Result<T, &'static str>,
    ) -> Result<T, &'static str> {
        let mut guard = self.lock()?;
        let mut list = guard.clone().ok_or(READ_ERROR)?;
        let result = change(&mut list)?;
        let dir = self.file.parent().ok_or(WRITE_ERROR)?;
        std::fs::create_dir_all(dir).map_err(|_| WRITE_ERROR)?;
        let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|_| WRITE_ERROR)?;
        serde_json::to_writer_pretty(&mut tmp, &list).map_err(|_| WRITE_ERROR)?;
        tmp.persist(&self.file).map_err(|_| WRITE_ERROR)?;
        *guard = Some(list);
        Ok(result)
    }

    pub(crate) fn bootstrap(&self, raw: &str) -> Result<String, String> {
        let url = origin(raw)?;
        if let Some(entry) = self.list()?.into_iter().find(|item| item.url == url) {
            return Ok(entry.id);
        }
        Ok(self.save(None, &url, url.clone())?.id)
    }

    fn save(&self, id: Option<&str>, name: &str, url: String) -> Result<Connection, &'static str> {
        let name = name.trim();
        if name.is_empty() {
            return Err("请输入服务名称");
        }
        self.edit(|list| {
            if list
                .iter()
                .any(|e| e.url == url && Some(e.id.as_str()) != id)
            {
                return Err("该服务地址已存在");
            }
            let mut entry = Connection {
                id: Uuid::new_v4().to_string(),
                name: name.to_owned(),
                url,
            };
            if let Some(id) = id {
                let old = list.iter_mut().find(|e| e.id == id).ok_or(NOT_FOUND)?;
                if old.url == entry.url {
                    entry.id.clone_from(&old.id);
                }
                *old = entry.clone();
            } else {
                list.push(entry.clone());
            }
            Ok(entry)
        })
    }

    pub(crate) async fn handle(&self, req: Request) -> Response {
        self.dispatch(req)
            .await
            .unwrap_or_else(|msg| error(400, msg).into_response())
    }

    async fn dispatch(&self, req: Request) -> Result<Response, &'static str> {
        let path = req.uri().path();
        if path != "/serviceConnections" && !path.starts_with("/serviceConnections/") {
            let url = self.lookup(req.headers())?;
            return self.proxy(req, &url).await;
        }
        let (parts, body) = req.into_parts();
        let id = parts.uri.path().strip_prefix("/serviceConnections/");
        match (parts.method, id) {
            (Method::GET, None) => Ok(ok(self.list()?).into_response()),
            (Method::DELETE, Some(id)) => {
                self.edit(|list| {
                    let i = list.iter().position(|e| e.id == id).ok_or(NOT_FOUND)?;
                    list.remove(i);
                    Ok(())
                })?;
                Ok(ok(Value::Null).into_response())
            }
            (Method::PUT, Some("test")) => Err(NOT_FOUND),
            (Method::POST, None | Some("test")) | (Method::PUT, Some(_)) => {
                let bytes = to_bytes(body, 16 * 1024)
                    .await
                    .map_err(|_| "服务连接参数过大")?;
                let form: Value = serde_json::from_slice(&bytes).map_err(|_| "服务连接参数无效")?;
                let url = origin(form["url"].as_str().ok_or(INVALID_URL)?)?;
                if id == Some("test") {
                    self.test(&url).await?;
                    return Ok(ok(serde_json::json!({"url":url})).into_response());
                }
                let name = form["name"].as_str().unwrap_or_default();
                Ok(ok(self.save(id, name, url)?).into_response())
            }
            _ => Err("不支持的服务连接操作"),
        }
    }

    fn client(&self) -> Result<&Client, &'static str> {
        self.client.as_ref().map_err(|_| "无法初始化服务连接")
    }

    fn lookup(&self, headers: &HeaderMap) -> Result<String, &'static str> {
        let id = headers
            .get("x-super-toolbox-service")
            .and_then(|value| value.to_str().ok())
            .ok_or(NOT_FOUND)?;
        self.lock()?
            .as_ref()
            .ok_or(READ_ERROR)?
            .iter()
            .find(|item| item.id == id)
            .map(|entry| entry.url.clone())
            .ok_or(NOT_FOUND)
    }

    pub(crate) async fn remote_user(&self, headers: &HeaderMap) -> Result<String, String> {
        self.remote_identity(headers, None).await
    }

    pub(crate) async fn remote_identity(
        &self,
        headers: &HeaderMap,
        feature: Option<&str>,
    ) -> Result<String, String> {
        let denied = "请先登录远程服务";
        let token = headers
            .get("x-super-toolbox-account")
            .and_then(|h| h.to_str().ok())
            .filter(|token| !token.is_empty())
            .ok_or(denied)?;
        let url = self.lookup(headers)?;
        let request = self
            .client()?
            .get(format!("{url}/accounts/session"))
            .header("x-node-tools-account", token);
        let session = Self::read_result(request, denied).await?;
        let id = session["id"].as_str().ok_or(denied)?;
        if session["token"] != token || (id != "root" && Uuid::parse_str(id).is_err()) {
            return Err(denied.into());
        }
        if feature.is_some_and(|name| {
            !session["features"]
                .as_array()
                .is_some_and(|list| list.iter().any(|v| v == name))
        }) {
            return Err("没有该功能的使用权限".into());
        }
        Ok(id.to_owned())
    }

    async fn test(&self, url: &str) -> Result<(), &'static str> {
        let invalid = "未检测到 Super Toolbox Rust 服务";
        let request = self.client()?.get(format!("{url}/healthz"));
        if Self::read_result(request, invalid).await? != "rust" {
            return Err(invalid);
        }
        Ok(())
    }

    async fn read_result(
        request: reqwest::RequestBuilder,
        invalid: &'static str,
    ) -> Result<Value, &'static str> {
        let mut response = request
            .timeout(Duration::from_secs(8))
            .send()
            .await
            .map_err(|_| OFFLINE)?;
        if !response.status().is_success() {
            return Err(invalid);
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| invalid)? {
            if bytes.len() + chunk.len() > 16 * 1024 {
                return Err(invalid);
            }
            bytes.extend_from_slice(&chunk);
        }
        let data: Value = serde_json::from_slice(&bytes).map_err(|_| invalid)?;
        if data["success"] != true {
            return Err(invalid);
        }
        Ok(data["result"].clone())
    }

    async fn proxy(&self, req: Request, base: &str) -> Result<Response, &'static str> {
        let (parts, mut body) = req.into_parts();
        let target = destination(base, &parts.uri).ok_or("不支持该远程服务路径")?;
        if !matches!(
            parts.method,
            Method::GET
                | Method::POST
                | Method::PUT
                | Method::DELETE
                | Method::PATCH
                | Method::HEAD
        ) {
            return Err("不支持该远程请求方式");
        }
        let mut request = if parts.uri.path() == "/ai" {
            Client::builder().redirect(reqwest::redirect::Policy::none()).no_proxy()
                .connect_timeout(Duration::from_secs(10))
                .read_timeout(Duration::from_secs(1200))
                .build().map_err(|_| "初始化 AI 连接失败")?
                .request(parts.method.clone(), target)
        } else {
            self.client()?.request(parts.method.clone(), target)
        };
        for key in [
            "x-super-toolbox-account",
            "x-super-toolbox-database",
            "x-super-toolbox-mcp-settings",
            "x-super-toolbox-server-settings",
            "content-type",
            "range",
        ] {
            if let Some(value) = parts.headers.get(key) {
                request = request.header(key.replace("x-super-toolbox-", "x-node-tools-"), value);
            }
        }
        let query = queries::inspect(&parts, base, &mut body).await?;
        if !matches!(parts.method, Method::GET | Method::HEAD) {
            // The server distinguishes an empty POST from a missing JSON document.
            if let Some(size) = body.size_hint().exact() {
                request = request.header(header::CONTENT_LENGTH, size);
            }
            request = request.body(reqwest::Body::wrap_stream(body.into_data_stream()));
        }
        let (remote, receipt) = match query {
            Some(query) => tokio::spawn(query.forward(request))
                .await
                .map_err(|_| OFFLINE)??,
            None => (
                request
                    .send()
                    .await
                    .map_err(|_| "远程服务请求失败，请检查服务地址和网络")?,
                None,
            ),
        };
        if remote.status().is_redirection() {
            return Err("远程服务返回重定向，请直接配置目标地址");
        }
        let mime = remote
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|h| h.to_str().ok())
            .unwrap_or_default()
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        // Unknown and active document types are data only, never local-origin pages or scripts.
        let safe_type = match mime.as_str() {
            "application/json" | "application/zip" | "text/plain" | "image/jpeg" | "image/png"
            | "image/gif" | "image/webp" | "video/mp4" | "audio/mpeg" => mime.as_str(),
            _ => "application/octet-stream",
        };
        let mut response = Response::builder()
            .status(remote.status())
            .header("x-super-toolbox-origin", base)
            .header("x-node-tools-origin", base)
            .header(header::CONTENT_TYPE, safe_type)
            .header(header::CACHE_CONTROL, "no-store")
            .header("x-content-type-options", "nosniff")
            .header("content-security-policy", "sandbox; default-src 'none'");
        for key in [
            header::CONTENT_LENGTH,
            header::CONTENT_RANGE,
            header::ACCEPT_RANGES,
        ] {
            if let Some(value) = remote.headers().get(&key) {
                response = response.header(key, value);
            }
        }
        if let Some(disposition) = remote
            .headers()
            .get(header::CONTENT_DISPOSITION)
            .filter(|v| v.as_bytes().starts_with(b"attachment;"))
        {
            response = response.header(header::CONTENT_DISPOSITION, disposition);
        } else if safe_type == "application/octet-stream" {
            response = response.header(header::CONTENT_DISPOSITION, "attachment");
        }
        response
            .body(match receipt {
                Some(bytes) => Body::from(bytes),
                None => Body::from_stream(remote.bytes_stream()),
            })
            .map_err(|_| "远程服务响应无效")
    }
}

pub(super) fn remote_api(path: &str) -> bool {
    matches!(
        path.split('/').nth(1).unwrap_or_default(),
        "healthz"
            | "accounts"
            | "serverSettings"
            | "ai"
            | "iconfont"
            | "httpClient"
            | "vault"
            | "jsonEditor"
            | "databaseManager"
            | "redis"
            | "quickSql"
            | "dbMigrate"
            | "mcpSettings"
            | "mindMap"
            | "git"
            | "batchDownload"
            | "dataShare"
            | "mysqlConn"
            | "documentViewer"
            | "json"
            | "codeConvert"
            | "tencentCos"
            | "localFiles"
            | "imageTools"
    )
}

fn destination(base: &str, uri: &Uri) -> Option<Url> {
    let path = uri.path();
    // Never proxy local batch inputs or JSON computation to another service.
    if !remote_api(path)
        || path.starts_with("/batchDownload/")
        || path.starts_with("/imageTools/")
        || path.starts_with("/jsonEditor/compute/")
        || path.starts_with("/jsonEditor/local/")
    {
        return None;
    }
    for segment in path.split('/') {
        let decoded = percent_encoding::percent_decode_str(segment)
            .decode_utf8()
            .ok()?;
        if matches!(decoded.as_ref(), "." | "..") || decoded.contains(['/', '\\', '\0', '%']) {
            return None;
        }
    }
    let mut target = Url::parse(base).ok()?;
    target.set_path(path);
    target.set_query(uri.query());
    if target.query_pairs().any(|(key, _)| key == "__media") {
        return None;
    }
    Some(target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        routing::{get, post},
        Router,
    };

    #[test]
    fn restricts_origins_and_paths() {
        for raw in [
            "https://example.com/a/..",
            "http://example.com",
            "http://8.8.8.8",
            "https://user:secret@example.com",
            "https://example.com?",
            "https://example.com#",
            "https://example.com\\other",
            "file:///tmp",
        ] {
            assert!(origin(raw).is_err(), "{raw}");
        }
        assert_eq!(
            origin("https://EXAMPLE.com:443/").unwrap(),
            "https://example.com"
        );
        for raw in [
            "http://localhost",
            "http://[::1]",
            "http://127.0.0.1:8080",
            "http://10.0.0.2",
        ] {
            assert_eq!(origin(raw).unwrap(), raw);
        }
        for path in [
            "/mcp",
            "/appDownloads/file",
            "/jsonEditor/compute/index",
            "/jsonEditor/local/files",
            "/jsonEditor/compute/text",
            "/serviceConnections",
            "//other.com",
            "/accounts/%2E./mcp",
            "/accounts/a%2fb",
            "/localFiles/a?%5f_media=secret",
        ] {
            assert!(
                destination("https://example.com", &path.parse().unwrap()).is_none(),
                "{path}"
            );
        }
    }

    #[test]
    fn reconnecting_preserves_id_only_for_the_same_origin() {
        let data = tempfile::tempdir().unwrap();
        let store = Connections::new(data.path());
        let id = store.bootstrap("https://example.com").unwrap();
        assert_eq!(store.bootstrap("https://example.com/").unwrap(), id);
        let rename = store
            .save(Some(&id), "renamed", "https://example.com".into())
            .unwrap();
        assert_eq!(rename.id, id);
        let changed = store
            .save(Some(&id), "new", "https://other.com".into())
            .unwrap();
        assert_ne!(changed.id, id);
        let restored = Connections::new(data.path()).list().unwrap();
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].id, changed.id);
    }

    #[tokio::test]
    async fn proxy_filters_credentials_redirects_and_active_content() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new()
            .route("/healthz", get(async || ok("rust")))
            .route(
                "/accounts/session",
                get(async |headers: HeaderMap| {
                    assert_eq!(headers["x-node-tools-account"], "remote");
                    ok(serde_json::json!({"id":"root", "token":"remote"}))
                }),
            )
            .route(
                "/accounts/login",
                post(async |headers: HeaderMap, body: axum::body::Bytes| {
                    for key in [
                        "x-super-toolbox-desktop",
                        "cookie",
                        "authorization",
                        "x-super-toolbox-service",
                    ] {
                        assert!(!headers.contains_key(key));
                    }
                    assert_eq!(headers["x-node-tools-account"], "remote");
                    (
                        [("content-type", "text/html"), ("set-cookie", "remote=1")],
                        body,
                    )
                }),
            )
            .route(
                "/accounts/redirect",
                get(async || axum::response::Redirect::temporary("/healthz")),
            );
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let data = tempfile::tempdir().unwrap();
        let store = Connections::new(data.path());
        store.test(&url).await.unwrap();
        let id = store.bootstrap(&url).unwrap();
        let req = axum::http::Request::post("/accounts/login")
            .header("x-super-toolbox-service", &id)
            .header("x-super-toolbox-account", "remote")
            .header("x-super-toolbox-desktop", "private")
            .header("cookie", "private")
            .header("authorization", "private")
            .body(Body::from(vec![0u8, 255]))
            .unwrap();
        assert_eq!(store.remote_user(req.headers()).await.unwrap(), "root");
        let response = store.handle(req).await;
        assert_eq!(
            response.headers()["content-type"],
            "application/octet-stream"
        );
        assert!(!response.headers().contains_key("set-cookie"));
        assert_eq!(
            &to_bytes(response.into_body(), 10).await.unwrap()[..],
            &[0, 255]
        );
        let redirect = axum::http::Request::get("/accounts/redirect")
            .body(Body::empty())
            .unwrap();
        assert!(store.proxy(redirect, &url).await.is_err());
        task.abort();
    }
}
