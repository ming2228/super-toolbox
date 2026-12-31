mod collab;
mod batch_access;
mod connections;
mod cos;
mod debug_mcp;
mod doc;
mod downloads;
pub(crate) mod engine;
mod fonts;
mod images;
mod imports;
mod json_compute;
pub(crate) use json_compute::{chunk_metrics, index_reader, projected_breaks, ProjectedIndex};
mod json_local;
pub(crate) mod json_result;
mod mcp_protocol;
pub(crate) mod mcp_runtime;
#[cfg(test)]
mod mask_tests;
pub(crate) mod mysql;
mod network;
pub(crate) mod query_watch;
mod redis_client;
mod shared;
mod shares;
pub(crate) use shares::validate_resources;
pub(crate) fn private_addresses() -> Vec<std::net::Ipv4Addr> {
    shared::lan::addresses()
}
pub(crate) mod workbench;
use super::error;
use crate::accounts::{Service, Settings, Workspace};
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
    imports: imports::Cache,
    exports: crate::AppDownloads,
    downloads: downloads::Downloads,
    sessions: workbench::Workbench,
    store: Storage,
    slots: Arc<Semaphore>,
    client: reqwest::Client,
    desktop: bool,
}
impl HttpState {
    pub(crate) fn clear_connection(&self, id: &str) {
        self.sessions.clear(Some(id));
        redis_client::clear_account(id);
    }
}
pub fn routes(
    listener: Option<(std::path::PathBuf, u16)>,
    directory: Option<std::path::PathBuf>,
    store: Storage,
    data: std::path::PathBuf,
    accounts: Service,
) -> Result<Router, reqwest::Error> {
    let exports = crate::AppDownloads::new(&data, directory);
    let shared = shared::State::new(data);
    let desktop = listener.is_some();
    if let Some((web, port)) = listener {
        shared::lan::watch(shared.clone(), store.clone(), web, port, accounts.clone())
    }
    let state = HttpState {
        exports,
        shared,
        images: Default::default(),
        imports: Default::default(),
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
        .route(query_watch::PATH, axum::routing::get(query_watch::upgrade))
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
        "mysqlConn",
        "documentViewer",
        "json",
        "codeConvert",
    ] {
        routes = routes.route(&format!("/{prefix}/{{*path}}"), any(handle));
    }
    Ok(routes
        .layer(DefaultBodyLimit::max(32 * 1024 * 1024))
        // The HTTP history can contain 100 saved responses of 1 MiB each
        // before JSON escaping and base64. Keep other routes at their usual limits.
        .route(
            "/dataShare/{*path}",
            any(handle).layer(DefaultBodyLimit::max(192 * 1024 * 1024)),
        )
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
        .layer(axum::Extension(accounts))
        .with_state(state))
}
pub(crate) fn local(req: &Request) -> bool {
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
async fn workspace_store(workspace: &Workspace) -> Result<Storage, String> {
    workspace
        .store
        .get_or_try_init(|| async {
            let dir = workspace.dir.clone();
            let key = workspace.key.clone();
            tokio::task::spawn_blocking(move || {
                std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                if dir.is_symlink() {
                    return Err("账号目录无效".to_string());
                }
                Storage::start(dir, false, Some(key))
            })
            .await
            .map_err(|e| e.to_string())?
        })
        .await
        .cloned()
}

async fn scoped_state(
    workspace: &Workspace,
    desktop: bool,
    directory: Option<std::path::PathBuf>,
) -> Result<HttpState, String> {
    let dir = workspace.dir.clone();
    let store = workspace_store(workspace).await?;
    let scoped = workspace
        .state
        .get_or_try_init(|| async {
            tokio::task::spawn_blocking(move || {
                Ok(HttpState {
                    store,
                    exports: crate::AppDownloads::new(&dir, directory),
                    shared: shared::State::new(dir),
                    images: Default::default(),
                    imports: Default::default(),
                    downloads: Default::default(),
                    sessions: workbench::Workbench::new(),
                    slots: Arc::new(Semaphore::new(4)),
                    client: reqwest::Client::builder()
                        .redirect(reqwest::redirect::Policy::limited(5))
                        .build()
                        .map_err(|e| e.to_string())?,
                    desktop,
                })
            })
            .await
            .map_err(|e| e.to_string())?
        })
        .await;
    scoped.cloned()
}
fn retains_queries(req: &Request, desktop: bool) -> bool {
    // The desktop proxy adds its marker after stripping browser headers.
    // A browser, even on loopback, must always use the WebSocket grace period.
    req.extensions().get::<crate::accounts::Browser>().is_none()
        && (desktop
            || (req.headers().get("x-super-toolbox-app-query").is_some_and(|v| v == "1")
                && !req.headers().contains_key("origin")
                && !req.headers().contains_key("sec-fetch-site")))
}

async fn handle(
    State(mut state): State<HttpState>,
    axum::Extension(accounts): axum::Extension<Service>,

    Query(query): Query<HashMap<String, String>>,
    req: Request,
) -> Response {
    let browser = req.extensions().get::<crate::accounts::Browser>().is_some();
    if req.uri().path().starts_with("/jsonEditor/compute/") {
        return json_compute::handle(req, state.desktop && !browser).await;
    }
    if req.uri().path() == "/localFiles/fs/pick" {
        if !state.desktop
            || req.method() != "POST"
            || req.extensions().get::<crate::accounts::Authenticated>().is_none()
            || !debug_mcp::direct(&req, true)
        {
            return error(403, "仅限 App 内置服务选择本机目录").into_response();
        }
        return match tokio::task::spawn_blocking(|| crate::desktop_logs::picker::pick(true)).await {
            Ok(Ok(path)) => crate::ok(path).into_response(),
            Ok(Err(message)) => error(400, &message).into_response(),
            Err(_) => error(500, "系统目录选择失败").into_response(),
        };
    }
    if !batch_access::allowed(&req, state.desktop && !browser) {
        return error(403, "仅允许本机批处理，远程访问请在客户端处理文件").into_response();
    }
    if req.uri().path() == "/mcpSettings/lan" {
        return shared::lan::settings(&state.shared, &state.store, req)
            .await
            .unwrap_or_else(|e| error(400, &e).into_response());
    }
    if req.uri().path() == "/mcp" {
        let lan = !state.desktop
            && !req
                .extensions()
                .get::<ConnectInfo<SocketAddr>>()
                .is_some_and(|p| p.0.ip().to_canonical().is_loopback());
        if !state.desktop && !shared::lan::allows_mcp(&state.shared, &req) {
            return axum::http::StatusCode::FORBIDDEN.into_response();
        }
        return Box::pin(mcp(
            state.store,
            req,
            &state.shared,
            lan,
            state.desktop,
            accounts,
        ))
        .await;
    }
    let service_dir = state.shared.dir.clone();
    let access = shares::Access {
        root: state.store.clone(),
        access: req
            .extensions()
            .get::<crate::accounts::ShareAccess>()
            .cloned(),
    };
    if let Some(workspace) = req.extensions().get::<Workspace>() {
        state = match scoped_state(workspace, state.desktop, state.exports.directory().ok()).await {
            Ok(s) => s,
            Err(e) => return error(500, &e).into_response(),
        };
    }
    if req.uri().path().starts_with("/jsonEditor/local/") {
        return json_local::handle(state.shared.dir, state.desktop && !browser, query, req).await;
    }
    let local_database_web = |req: &Request| {
        req.method() == "POST"
            && req.extensions().get::<crate::accounts::Authenticated>().is_some()
            && req.headers().get_all("origin").iter().count() == 1
            && req.headers().get_all("host").iter().count() == 1
            && batch_access::direct_web(req)
    };
    if let Some(action) = req.uri().path().strip_prefix("/databaseManager/localExport/") {
        if !matches!(action, "save" | "reveal") || !local_database_web(&req) {
            return error(403, "仅限本机 Web 数据库导出").into_response();
        }
        let save = action == "save";
        return match state.exports.web_export(save, req).await {
            Ok(value) => crate::ok(value).into_response(),
            Err(msg) => error(400, &msg).into_response(),
        };
    }
    let web_destination = (req.uri().path().starts_with("/databaseManager/connections/")
        && (req.uri().path().ends_with("/export") || req.uri().path().ends_with("/download"))
        && local_database_web(&req)).then(|| state.exports.web_exports());
    if browser {
        state.desktop = false;
        state.exports = state.exports.without_directory();
    }
    if req.uri().path().starts_with("/localFiles/") {
        let admin = state.desktop
            || req
                .extensions()
                .get::<crate::accounts::Authenticated>()
                .is_some();
        return shared::handle(state.shared, admin, query, req)
            .await
            .unwrap_or_else(|e| error(400, &e).into_response());
    }
    if !state.desktop
        && !local(&req)
        && req
            .extensions()
            .get::<crate::accounts::Authenticated>()
            .is_none()
    {
        return error(403, "仅限本机同源访问").into_response();
    }
    let retain_queries = retains_queries(&req, state.desktop);
    let path = req.uri().path().trim_start_matches('/').to_owned();
    if let Some((id, op)) = path
        .strip_prefix("databaseManager/connections/")
        .and_then(|rest| rest.split_once('/'))
    {
        if req.method() == "POST" && (op == "export" || op.starts_with("export/")) {
            return Box::pin(workbench::export::handle(&state, access, &path, id, op, req, retain_queries, web_destination))
                .await
                .unwrap_or_else(|e| error(400, &e.to_string()).into_response());
        }
    }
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
            return cos::handle(&state, action, req, access)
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
    let mut output = None;
    let mut packet = match dispatch(state, path, query, req, access, service_dir, &mut output).await {
        Ok(v) => v,
        Err(e) => return error(400, &e).into_response(),
    };
    if packet["response"]["result"]["streamed"] == true {
        if let Some(response) = output.and_then(json_result::Ticket::response) {
            return response;
        }
    }
    let mut response = Json(packet["response"].take()).into_response();
    response
        .headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    if let Some(cookie) = packet["cookie"].as_str().and_then(|s| s.parse().ok()) {
        response.headers_mut().insert("set-cookie", cookie);
    }
    response
}
async fn mcp(
    store: Storage,
    req: Request,
    state: &shared::State,
    lan: bool,
    desktop: bool,
    accounts: Service,
) -> Response {
    use axum::http::StatusCode;
    let allowed = || state.mcp_enabled() && (!lan || shared::lan::mcp_enabled(state));
    if !allowed() {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !desktop && !mcp_protocol::same_origin(req.headers()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if req.method() != "POST" {
        return (StatusCode::METHOD_NOT_ALLOWED, [("allow", "POST")]).into_response();
    }
    let direct = !lan && debug_mcp::direct(&req, desktop);
    let headers = mcp_protocol::headers(req.headers());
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
    let Ok((policy, workspace)) = accounts.read().await.mcp_access(&authorization) else {
        return (StatusCode::UNAUTHORIZED, [("www-authenticate", "Bearer")]).into_response();
    };
    let store = match &workspace {
        Some(ws) => match workspace_store(ws).await {
            Ok(store) => store,
            Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        },
        None => store,
    };
    let mut permissions = policy.permissions.clone();
    if direct && policy.owner == "root" {
        permissions.extend(["project.query", "project.full"]);
    }
    let mut request = serde_json::json!({
        "op":"mcp","mcpHeaders":headers,"allowedPermissions":permissions,"authorization":authorization,"body":body
    });
    let Ok(mut packet) = store.call(request.clone()).await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    // Only a validated tool call can request a Git session. Recheck the key in
    // its own workspace after preparing the shared executable, before any write.
    if let Some(git) = packet["response"]["result"].get("gitRequest") {
        use crate::project_runner::git_environment;
        if policy.owner != "root"
            || !permissions.contains(&"git")
            || !allowed()
            || !accounts.read().await.still_authorized(&policy)
        {
            return StatusCode::FORBIDDEN.into_response();
        }
        let method = git["method"].as_str().unwrap_or_default();
        let path = git["path"].as_str().unwrap_or_default();
        if !matches!(method, "GET" | "POST") || !path.starts_with("git/") {
            return StatusCode::FORBIDDEN.into_response();
        }
        request["gitReady"] = Value::Bool(true);
        request["gitPath"] = Value::String(path.to_owned());
        request["method"] = Value::String(method.to_owned());
        request["gitAdmin"] = Value::Bool(policy.owner == "root");
        let result = if git_environment::requires_git(method, path) {
            let session = match git_environment::session(&state.dir, path).await {
                Ok(session) => session,
                Err(message) => {
                    let mut reply = packet["response"]["result"].take();
                    reply.as_object_mut().unwrap().remove("gitRequest");
                    reply["result"] = serde_json::json!({
                        "isError":true,"content":[{"type":"text","text":message}]
                    });
                    return mcp_protocol::respond(reply);
                }
            };
            if !allowed() || !accounts.read().await.still_authorized(&policy) {
                return StatusCode::FORBIDDEN.into_response();
            }
            store.call_git(request, session).await
        } else {
            store.call(request).await
        };
        let Ok(done) = result else {
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        };
        packet = done;
    }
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
            if !allowed() {
                return StatusCode::FORBIDDEN.into_response();
            }
            let Ok(mut poll) = store
                .call(serde_json::json!({"op":"mcpPoll","id":ticket,"authorization":authorization}))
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
    if !accounts.read().await.still_authorized(&policy) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let response = &mut packet["response"];
    if response["code"] == 403 {
        return StatusCode::FORBIDDEN.into_response();
    }
    if response["code"] == 401 {
        return (StatusCode::UNAUTHORIZED, [("www-authenticate", "Bearer")]).into_response();
    }
    if response["success"] != true {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    if response["result"].is_null() {
        return StatusCode::ACCEPTED.into_response();
    }
    let reply = &mut response["result"];
    if let Some(input) = reply.as_object_mut().and_then(|r| r.remove("dataRequest")) {
        reply["result"] = workbench::mcp_data::execute(&policy.owner, input).await;
        if !allowed() || !accounts.read().await.still_authorized(&policy) {
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    if let Some(input) = reply
        .as_object_mut()
        .and_then(|r| r.remove("projectRequest"))
    {
        let scope = input["scope"].as_str().unwrap_or_default();
        if !matches!(scope, "project.query" | "project.full") || !permissions.contains(&scope) {
            return StatusCode::FORBIDDEN.into_response();
        }
        reply["result"] = Box::pin(debug_mcp::project(
            &state.dir,
            &accounts,
            &policy.owner,
            input,
        ))
        .await;
        if !allowed() || !accounts.read().await.still_authorized(&policy) {
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    mcp_protocol::respond(reply.take())
}

async fn dispatch(
    state: HttpState,
    path: String,
    query: HashMap<String, String>,
    req: Request,
    access: shares::Access,
    service_dir: std::path::PathBuf,
    output: &mut Option<json_result::Ticket>,
) -> Result<Value, String> {
    let mcp_host = req
        .extensions()
        .get::<crate::web_access::McpHost>()
        .cloned();
    let git_admin = req
        .extensions()
        .get::<crate::accounts::GitAccess>()
        .map(|a| a.0);
    let local_root = git_admin == Some(true) && debug_mcp::direct(&req, state.desktop);
    let mut settings = req.extensions().get::<Settings>().cloned();
    if let Some(settings) = &mut settings {
        if settings.policy.owner == "root"
            && debug_mcp::direct(&req, state.desktop)
            && (!state.desktop || req.headers().contains_key("x-super-toolbox-desktop"))
        {
            settings.policy.permissions.push("project");
        } else if settings.policy.permissions.contains(&"project.query") {
            // Settings expose a single capability. RPC still resolves the live
            // account level for each tool listing and call.
            settings
                .policy
                .permissions
                .retain(|s| !matches!(*s, "project.query" | "project.full"));
            settings.policy.permissions.push("project");
        }
    }
    let retain_queries = retains_queries(&req, state.desktop);
    let method = req.method().clone();
    let headers: HashMap<_, _> = req
        .headers()
        .iter()
        .filter(|(k, _)| {
            matches!(
                k.as_str(),
                "host"
                    | "cookie"
                    | "x-super-toolbox-database"
                    | "x-super-toolbox-mcp-settings"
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
    let session = req.headers().get("x-super-toolbox-account").cloned();
    let session = session.as_ref().map_or(&[][..], |v| v.as_bytes());
    let receipt = method == "POST" && query.get("receipt").is_some_and(|v| v == "1");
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
                        field.bytes().await.map_err(|e| e.to_string())?,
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
    if method == "POST" {
        if path.starts_with("jsonEditor/large/") && path.ends_with("/preview") {
            *output = json_result::Ticket::bind(&mut body, &path, session, &service_dir);
        }
        if let Some(packet) = state.imports.restore(&path, session, &mut body) {
            return Ok(packet);
        }
    }
    if let Some(Settings { policy, accounts }) = settings {
        let mut packet=state.store.call(serde_json::json!({"path":path,"method":method.as_str(),"headers":headers,"query":query,"body":body,"allowedPermissions":policy.permissions})).await?;
        if packet["response"]["success"] == true {
            let result = &mut packet["response"]["result"];
            let root = policy.owner == "root";
            if method == "GET" && path.trim_end_matches('/') == "mcpSettings" {
                result["allowedPermissions"] = serde_json::json!(policy.permissions);
                result["isRoot"] = Value::Bool(root);
                if let Some(host) = mcp_host {
                    result["addresses"] = serde_json::json!([format!("http://{}/mcp", host.0)]);
                }
                if !root {
                    result["logDirectories"] = serde_json::json!([]);
                }
            } else if !root && method == "POST" && path == "mcpSettings/keys" {
                let id = result["key"]["id"].as_str().ok_or("缺少密钥标识")?;
                let token = result["token"].as_str().ok_or("缺少密钥")?;
                accounts.index_key(&policy.owner, id, Some(token))?;
            } else if !root && method == "DELETE" {
                if let Some(id) = path.strip_prefix("mcpSettings/keys/") {
                    accounts.index_key(&policy.owner, id, None)?;
                }
            }
        }
        return Ok(packet);
    }
    if path == "httpClient/loop/start" && method == "POST" {
        use base64::{engine::general_purpose::STANDARD, Engine};
        let uploads:Vec<_>=files.into_iter().map(|(id,(filename,mime,data))|serde_json::json!({"formItemId":id,"filename":filename,"contentType":mime,"bytes":STANDARD.encode(data)})).collect();
        return collab::call(access, &state.store, serde_json::json!({"path":path,"method":"POST","headers":headers,"query":query,"body":body,"uploads":uploads})).await;
    }
    if let Some(route) = path.strip_prefix("batchDownload/") {
        return downloads::handle(&state, route, method.as_str(), body).await;
    }
    let sending =
        method == "POST" && matches!(path.as_str(), "httpClient/send" | "httpClient/sendSnapshot");
    if !sending {
        if path.starts_with("httpClient/") {
            let packet = collab::call(access, &state.store, serde_json::json!({"path":path,"method":method.as_str(),"headers":headers,"query":query,"body":body})).await?;
            return Ok(state.imports.finish(packet, &path, session, &body, receipt));
        }
        let shares = access.resolve(&path, method.as_str(), &body).await?;
        if let Some(action) = connections::action(method.as_str(), &path) {
            if action.0 == "databaseManager"
                && method != "GET"
                && headers
                    .get("x-super-toolbox-database")
                    .is_none_or(|v| v != "1")
            {
                return Err("请求来源未授权".into());
            }
            if !retain_queries {
                if let Some(input) = body.as_object_mut() {
                    input.remove("retainOnDisconnect");
                }
            }
            return connections::run(&state, action, headers, query, body, shares).await;
        }
        let redis_preference = matches!(
            path.trim_end_matches('/'),
            "vault/redis-key-filter" | "vault/redis-selected-dbs"
        );
        if path.starts_with("vault/") && method != "GET" && !redis_preference {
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
        let input = serde_json::json!({"localRoot":local_root,"gitAdmin":git_admin,"shares":shares,"path":path,"method":method.as_str(),"headers":headers,"query":query,"body":body});
        if path.starts_with("git/")
            && crate::project_runner::git_environment::requires_git(method.as_str(), &path)
        {
            let session =
                crate::project_runner::git_environment::session(&service_dir, &path).await?;
            return state.store.call_git(input, session).await;
        }
        let packet = state.store.call(input).await?;
        if let Some(overwritten) = packet["overwritten"].as_array() {
            for entry in overwritten {
                match (entry["kind"].as_str(), entry["id"].as_str()) {
                    (Some("mysql"), Some(id)) => state.sessions.clear(Some(id)),
                    (Some("redis"), Some(id)) => redis_client::clear_account(id),
                    _ => {}
                }
            }
        }
        return Ok(state.imports.finish(packet, &path, session, &body, receipt));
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
    let mut job = collab::call(
        access,
        &state.store,
        serde_json::json!({"op":"prepare","body":body}),
    )
    .await?;
    if job["response"]["success"] != true {
        return Ok(job);
    }
    let prepared = &mut job["response"]["result"];
    // Only the authorized copy can identify the destination for script writes.
    if let Some(id) = body["id"].as_str().filter(|id| id.starts_with("hc-")) {
        let collection = prepared["data"]["requests"][id]["collectionId"].clone();
        if !collection.as_str().is_some_and(|id| id.starts_with("hc-")) {
            return Err("共享请求缺少所属合集".into());
        }
        body["collectionId"] = collection;
    }
    let input = prepared.take();
    // Dropping the HTTP handler also stops pending waits and nested requests.
    let (_cancel, disconnected) = tokio::sync::oneshot::channel::<()>();
    let result = engine::execute_job(input,None,files,state.client,disconnected).await?;
    drop(permit);
    state
        .store
        .call(serde_json::json!({"op":"finish","body":body,"output":result}))
        .await
}
