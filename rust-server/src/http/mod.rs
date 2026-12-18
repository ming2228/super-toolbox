mod connections;
mod cos;
mod doc;
mod downloads;
pub(crate) mod engine;
mod fonts;
mod images;
pub(crate) mod mysql;
mod network;
mod redis_client;
mod shared;
mod workbench;
use super::error;
use crate::storage::Storage;
use axum::response::{IntoResponse, Response};
use axum::{
    extract::{ConnectInfo, DefaultBodyLimit, FromRequest, Multipart, Query, Request, State},
    routing::any,
    Json, Router,
};
use serde_json::Value;
use std::{collections::HashMap, net::SocketAddr, sync::Arc};
use tokio::sync::Semaphore;

#[derive(Clone)]
pub(crate) struct HttpState {
    shared: shared::State,
    images: images::Jobs,
    exports: crate::AppDownloads,
    downloads: downloads::Downloads,
    sessions: workbench::Workbench,
    store: Storage,
    slots: Arc<Semaphore>,
    client: reqwest::Client,
    desktop: bool,
}
pub fn routes(
    listener: Option<(std::path::PathBuf, u16)>,
    directory: Option<std::path::PathBuf>,
    store: Storage,
    data: std::path::PathBuf,
) -> Result<Router, reqwest::Error> {
    let exports = crate::AppDownloads::new(&data, directory);
    let shared = shared::State::new(data);
    let desktop = listener.is_some();
    if let Some((web, port)) = listener {
        shared::lan::watch(shared.clone(), store.clone(), web, port)
    }
    let state = HttpState {
        exports,
        shared,
        images: Default::default(),
        downloads: Default::default(),
        sessions: workbench::Workbench::new(),
        store,
        slots: Arc::new(Semaphore::new(4)),
        desktop,
        client: reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::limited(5))
            .build()?,
    };
    let mut routes = Router::new()
        .route("/appDownloads", any(handle))
        .route("/mcp", any(handle))
        .route("/mcpSettings", any(handle))
        .route("/mcpSettings/", any(handle));
    for prefix in [
        "iconfont",
        "httpClient",
        "vault",
        "jsonEditor",
        "databaseManager",
        "redis",
        "quickSql",
        "dbMigrate",
        "mcpSettings",
        "mindMap",
        "git",
        "batchDownload",
        "dataShare",
        "mysqlConn",
        "documentViewer",
        "json",
        "codeConvert",
    ] {
        routes = routes.route(&format!("/{prefix}/{{*path}}"), any(handle));
    }
    Ok(routes
        .layer(DefaultBodyLimit::max(32 * 1024 * 1024))
        .route(
            "/appDownloads/{*path}",
            any(handle).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/tencentCos/{*path}",
            any(handle).layer(DefaultBodyLimit::max(128 * 1024 * 1024)),
        )
        .route(
            "/localFiles/{*path}",
            any(handle).layer(DefaultBodyLimit::max(128 * 1024 * 1024)),
        )
        .route(
            "/imageTools/{*path}",
            any(handle).layer(DefaultBodyLimit::max(65 * 1024 * 1024)),
        )
        .with_state(state))
}
fn local(req: &Request) -> bool {
    let Some(peer) = req.extensions().get::<ConnectInfo<SocketAddr>>() else {
        return false;
    };
    let Some(host) = req.headers().get("host").and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Ok(authority) = host.parse::<axum::http::uri::Authority>() else {
        return false;
    };
    peer.0.ip().is_loopback()
        && matches!(authority.host(), "127.0.0.1" | "[::1]" | "localhost")
        && req
            .headers()
            .get("origin")
            .is_none_or(|v| v == format!("http://{host}").as_str())
        && req
            .headers()
            .get("sec-fetch-site")
            .is_none_or(|v| v == "same-origin" || v == "none")
}
async fn handle(
    State(mut state): State<HttpState>,

    Query(query): Query<HashMap<String, String>>,
    req: Request,
) -> Response {
    if let Some(workspace) = req.extensions().get::<crate::accounts::Workspace>() {
        let dir = workspace.dir.clone();
        let directory = state.exports.directory().ok();
        let scoped = workspace
            .state
            .get_or_try_init(|| async {
                tokio::task::spawn_blocking(move || {
                    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                    if dir.is_symlink() {
                        return Err("账号目录无效".to_string());
                    }
                    Ok(HttpState {
                        store: Storage::start(dir.clone(), false)?,
                        exports: crate::AppDownloads::new(&dir, directory),
                        shared: shared::State::new(dir),
                        images: Default::default(),
                        downloads: Default::default(),
                        sessions: workbench::Workbench::new(),
                        slots: Arc::new(Semaphore::new(4)),
                        client: reqwest::Client::builder()
                            .redirect(reqwest::redirect::Policy::limited(5))
                            .build()
                            .map_err(|e| e.to_string())?,
                        desktop: true,
                    })
                })
                .await
                .map_err(|e| e.to_string())?
            })
            .await;
        match scoped {
            Ok(s) => state = s.clone(),
            Err(msg) => return error(500, &msg).into_response(),
        }
    }
    if req.uri().path().starts_with("/localFiles/") {
        let admin = state.desktop || local(&req);
        return shared::handle(state.shared, admin, query, req)
            .await
            .unwrap_or_else(|e| error(400, &e).into_response());
    }
    if !state.desktop && !local(&req) {
        return error(403, "仅限本机同源访问").into_response();
    }
    let path = req.uri().path().trim_start_matches('/').to_owned();
    if path == "appDownloads" || path.starts_with("appDownloads/") {
        if !state.desktop {
            return error(403, "仅限桌面端").into_response();
        }
        return match state.exports.handle(&path, query, req).await {
            Ok(value) => crate::ok(value).into_response(),
            Err(msg) => error(400, &msg).into_response(),
        };
    }
    if let Some(route) = path.strip_prefix("imageTools/") {
        return images::handle(state.images, route, req, &state.exports)
            .await
            .unwrap_or_else(|e| error(400, &e).into_response());
    }
    if let Some(action) = path.strip_prefix("tencentCos/") {
        if req.method() == "POST" && action != "connections" {
            return cos::handle(&state, action, req)
                .await
                .unwrap_or_else(|e| error(400, &e).into_response());
        }
    }
    if path == "documentViewer/doc-to-html" && req.method() == "POST" {
        return doc::handle(req)
            .await
            .unwrap_or_else(|e| error(400, &e).into_response());
    }
    if let Some(route) = path.strip_prefix("iconfont/") {
        return fonts::handle(route, query, req)
            .await
            .unwrap_or_else(|e| error(400, &e).into_response());
    }
    if path == "mcpSettings/lan" {
        // Desktop requests already passed the session and origin checks in router().
        if !state.desktop {
            return error(403, "仅限本机桌面应用").into_response();
        }
        return shared::lan::settings(&state.shared, &state.store, req)
            .await
            .unwrap_or_else(|e| error(400, &e).into_response());
    }
    if path == "mcp" {
        return mcp(state.store, req, &state.shared, false).await;
    }
    let mut packet = match dispatch(state, path, query, req).await {
        Ok(v) => v,
        Err(e) => return error(400, &e).into_response(),
    };
    let mut response = Json(packet["response"].take()).into_response();
    response
        .headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    if let Some(cookie) = packet["cookie"].as_str().and_then(|s| s.parse().ok()) {
        response.headers_mut().insert("set-cookie", cookie);
    }
    response
}
async fn mcp(store: Storage, req: Request, state: &shared::State, lan: bool) -> Response {
    use axum::http::StatusCode;
    let allowed = || state.mcp_enabled() && (!lan || shared::lan::mcp_enabled(state));
    if !allowed() {
        return StatusCode::FORBIDDEN.into_response();
    }
    if req.method() != "POST" {
        return (StatusCode::BAD_REQUEST, "Only POST is supported").into_response();
    }
    let authorization = req
        .headers()
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let Ok(Json(body)) = Json::<Value>::from_request(req, &()).await else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if !allowed() {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Ok(mut packet) = store
        .call(serde_json::json!({"op":"mcp","authorization":authorization,"body":body}))
        .await
    else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    if let Some(ticket) = packet["response"]["result"]["pending"]
        .as_str()
        .map(str::to_owned)
    {
        let end = std::time::Instant::now() + std::time::Duration::from_secs(155);
        loop {
            if std::time::Instant::now() >= end {
                return StatusCode::GATEWAY_TIMEOUT.into_response();
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            if !state.mcp_enabled() {
                return StatusCode::FORBIDDEN.into_response();
            }
            let Ok(mut poll) = store
                .call(serde_json::json!({"op":"mcpPoll","id":ticket}))
                .await
            else {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            };
            let done = &mut poll["response"]["result"];
            if done.is_null() {
                continue;
            }
            if let Some(status) = done["status"].as_u64() {
                packet["response"]["code"] = serde_json::json!(status);
                packet["response"]["success"] = Value::Bool(false);
            }
            packet["response"]["result"] = done["result"].take();
            break;
        }
    }
    if !allowed() {
        return StatusCode::FORBIDDEN.into_response();
    }
    let response = &mut packet["response"];
    if response["code"] == 401 {
        return (StatusCode::UNAUTHORIZED, [("www-authenticate", "Bearer")]).into_response();
    }
    if response["success"] != true {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    if response["result"].is_null() {
        return StatusCode::ACCEPTED.into_response();
    }
    Json(response["result"].take()).into_response()
}

async fn dispatch(
    state: HttpState,
    path: String,
    query: HashMap<String, String>,
    req: Request,
) -> Result<Value, String> {
    let method = req.method().clone();
    let headers: HashMap<_, _> = req
        .headers()
        .iter()
        .filter(|(k, _)| {
            matches!(
                k.as_str(),
                "host"
                    | "cookie"
                    | "x-node-tools-database"
                    | "x-node-tools-mcp-settings"
                    | "sec-fetch-site"
            )
        })
        .map(|(k, v)| {
            (
                k.as_str().to_owned(),
                v.to_str().unwrap_or_default().to_owned(),
            )
        })
        .collect();
    let mut files = network::Files::new();
    let mut body = if matches!(method.as_str(), "GET" | "DELETE")
        || req
            .headers()
            .get("content-length")
            .is_some_and(|v| v == "0")
    {
        Value::Null
    } else if matches!(path.as_str(), "httpClient/send" | "httpClient/loop/start")
        && req
            .headers()
            .get("content-type")
            .is_some_and(|v| v.as_bytes().starts_with(b"multipart/form-data"))
    {
        let mut form = Multipart::from_request(req, &())
            .await
            .map_err(|e| e.to_string())?;
        let mut input = None;
        while let Some(field) = form.next_field().await.map_err(|e| e.to_string())? {
            if field.name() == Some("payload") {
                input = Some(
                    serde_json::from_slice(&field.bytes().await.map_err(|e| e.to_string())?)
                        .map_err(|e| e.to_string())?,
                );
            } else if let Some(id) = field.name().and_then(|n| n.strip_prefix("__file_")) {
                files.insert(
                    id.to_owned(),
                    (
                        field.file_name().unwrap_or("file").into(),
                        field
                            .content_type()
                            .unwrap_or("application/octet-stream")
                            .into(),
                        field.bytes().await.map_err(|e| e.to_string())?.to_vec(),
                    ),
                );
            }
        }
        input.ok_or("缺少 payload")?
    } else {
        Json::<Value>::from_request(req, &())
            .await
            .map_err(|e| e.to_string())?
            .0
    };
    if path == "httpClient/loop/start" && method == "POST" {
        use base64::{engine::general_purpose::STANDARD, Engine};
        let uploads:Vec<_>=files.into_iter().map(|(id,(filename,mime,data))|serde_json::json!({"formItemId":id,"filename":filename,"contentType":mime,"bytes":STANDARD.encode(data)})).collect();
        return state.store.call(serde_json::json!({"path":path,"method":"POST","headers":headers,"query":query,"body":body,"uploads":uploads})).await;
    }
    if let Some(route) = path.strip_prefix("batchDownload/") {
        return downloads::handle(&state, route, method.as_str(), body).await;
    }
    if let Some(action) = connections::action(method.as_str(), &path) {
        if action.0 == "databaseManager"
            && method != "GET"
            && headers
                .get("x-node-tools-database")
                .is_none_or(|v| v != "1")
        {
            return Err("请求来源未授权".into());
        }
        return connections::run(&state, action, headers, query, body).await;
    }
    if method != "POST" || !matches!(path.as_str(), "httpClient/send" | "httpClient/sendSnapshot") {
        if path.starts_with("vault/") && method != "GET" {
            state.sessions.clear(None);
            redis_client::clear();
        }
        if method == "POST"
            && path
                .strip_prefix("redis/connections/")
                .and_then(|p| p.split_once('/'))
                .is_some_and(|(_, op)| matches!(op, "update" | "delete"))
        {
            redis_client::clear();
        }
        if matches!(method.as_str(), "PATCH" | "DELETE") {
            if let Some(id) = path.strip_prefix("databaseManager/connections/") {
                state.sessions.clear(Some(id));
            }
        }
        return state.store.call(serde_json::json!({"path":path,"method":method.as_str(),"headers":headers,"query":query,"body":body})).await;
    }
    if path == "httpClient/sendSnapshot" {
        let mut snap = body["snapshot"].clone();
        if !snap.is_object() {
            return Err("缺少请求快照".into());
        }
        snap["environmentId"] = body["environmentId"].clone();
        snap["bodyText"] = snap["body"].clone();
        body = snap;
    }
    let permit = state
        .slots
        .try_acquire_owned()
        .map_err(|_| "正在执行的请求过多")?;
    let mut job = state
        .store
        .call(serde_json::json!({"op":"prepare","body":body}))
        .await?;
    if job["response"]["success"] != true {
        return Ok(job);
    }
    let raw = job["response"]["result"].take().to_string();
    // Dropping the HTTP handler also stops pending waits and nested requests.
    let (_cancel, disconnected) = tokio::sync::oneshot::channel::<()>();
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        tokio::runtime::Handle::current().block_on(engine::execute(
            raw,
            files,
            state.client,
            disconnected,
        ))
    })
    .await
    .map_err(|e| e.to_string())??;
    state
        .store
        .call(serde_json::json!({"op":"finish","body":body,"output":result}))
        .await
}
