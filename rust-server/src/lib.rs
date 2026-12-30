mod accounts;
mod ai;
mod app_downloads;
mod background;
use app_downloads::AppDownloads;
pub mod cache;
pub mod config_env;
mod guardian;
pub use guardian::run_if_guardian;
mod http;
mod json_preview;
pub use http::mcp_runtime::run_script_worker_if_requested;
mod mcp_switch;
pub use mcp_switch::{mcp_enabled, set_mcp_enabled, subscribe_mcp_changes, McpTray};
mod cors;
mod desktop_logs;
mod project_runner;
pub use project_runner::has_desktop_project_runs;
pub fn stop_project_runners() {
    project_runner::shutdown();
    guardian::shutdown();
}
mod desktop_services;
pub mod desktop_migration;
mod service_connections;
mod storage;
mod web_access;
use axum::{
    extract::Request,
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
pub use desktop_services::bootstrap_service_connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{path::PathBuf, time::Duration};
use tower_http::services::{ServeDir, ServeFile};

#[derive(Deserialize)]
struct Input {
    input: String,
}
fn ok(value: impl Serialize) -> Json<Value> {
    Json(json!({"code":200,"success":true,"message":"success","result":value}))
}
fn error(code: u16, msg: &str) -> Json<Value> {
    Json(json!({"code":code,"success":false,"message":msg,"result":null}))
}
fn api() -> Router {
    Router::new()
        .route("/healthz", get(async || ok("rust")))
        .route(
            "/json/uuid",
            post(async || ok(uuid::Uuid::new_v4().to_string())),
        )
        .route(
            "/json/base64Encode",
            post(async |Json(body): Json<Input>| ok(STANDARD.encode(body.input))),
        )
        .route(
            "/json/base64Decode",
            post(
                async |Json(body): Json<Input>| match STANDARD.decode(body.input) {
                    Ok(bytes) => ok(String::from_utf8_lossy(&bytes)),
                    Err(_) => error(500, "Invalid Base64"),
                },
            ),
        )
}
#[derive(Clone)]
pub struct Desktop {
    pub host: String,
    pub token: String,
    pub media: String,
    pub download_dir: Option<PathBuf>,
}
fn media_access(req: &Request, desktop: &Desktop) -> bool {
    if !matches!(req.method().as_str(), "GET" | "HEAD") {
        return false;
    }
    let Some(raw) = req.uri().path().strip_prefix("/localFiles/") else {
        return false;
    };
    let Ok(path) = percent_encoding::percent_decode_str(raw).decode_utf8() else {
        return false;
    };
    let mut parts = path.trim_matches('/').split('/');
    let scope = match parts.next() {
        Some("inbox") => parts.next() == Some("download"),
        Some("zip-jobs") => parts.nth(1) == Some("file"),
        Some("meta") => parts.next() == Some("cover"),
        Some("projects" | "fs" | "tree" | "tree-children") | None => false,
        _ => parts.next().is_some(),
    };
    scope
        && req.uri().query().is_some_and(|query| {
            query
                .split('&')
                .any(|part| part.strip_prefix("__media=") == Some(desktop.media.as_str()))
        })
}
fn allowed(headers: &HeaderMap, desktop: &Desktop) -> bool {
    headers
        .get("host")
        .is_some_and(|v| v == desktop.host.as_str())
        && headers
            .get("origin")
            .is_none_or(|v| v == format!("http://{}", desktop.host).as_str())
        && headers
            .get("sec-fetch-site")
            .is_none_or(|v| v == "same-origin" || v == "none")
}
pub fn router_with_tray(
    web: PathBuf,
    data: PathBuf,
    desktop: Desktop,
) -> Result<(Router, McpTray), Box<dyn std::error::Error>> {
    build_router(web, data, Some(desktop), || unreachable!())
}

pub fn router(
    web: PathBuf,
    data: PathBuf,
    desktop: Option<Desktop>,
) -> Result<Router, Box<dyn std::error::Error>> {
    build_router(web, data, desktop, || {
        accounts::bootstrap::read(
            crate::config_env::var_os("ROOT_PASSWORD"),
            crate::config_env::var_os("ROOT_PASSWORD_FILE"),
        )
    })
    .map(|(app, _)| app)
}

pub fn standalone_router(
    web: PathBuf,
    data: PathBuf,
    initial: Option<std::ffi::OsString>,
    file: Option<std::ffi::OsString>,
) -> Result<Router, Box<dyn std::error::Error>> {
    standalone_router_with_web(web, data, initial, file, true)
}

pub fn standalone_router_with_web(
    web: PathBuf,
    data: PathBuf,
    initial: Option<std::ffi::OsString>,
    file: Option<std::ffi::OsString>,
    web_enabled: bool,
) -> Result<Router, Box<dyn std::error::Error>> {
    build_with_web(web, data, None, web_enabled, || {
        accounts::bootstrap::read(initial, file)
    })
    .map(|(app, _)| app)
}

pub fn standalone_router_with_origins(
    web: PathBuf,
    data: PathBuf,
    initial: Option<std::ffi::OsString>,
    file: Option<std::ffi::OsString>,
    web_enabled: bool,
    origins: Vec<String>,
) -> Result<Router, Box<dyn std::error::Error>> {
    let origins = cors::Origins::parse(origins)?;
    let app = standalone_router_with_web(web, data, initial, file, web_enabled)?;
    Ok(origins.apply(app))
}

fn build_router(
    web: PathBuf,
    data: PathBuf,
    desktop: Option<Desktop>,
    initial: impl FnOnce() -> Result<accounts::bootstrap::InitialPassword, String>,
) -> Result<(Router, McpTray), Box<dyn std::error::Error>> {
    build_with_web(web, data, desktop, true, initial)
}
fn build_with_web(
    web: PathBuf,
    data: PathBuf,
    desktop: Option<Desktop>,
    web_enabled: bool,
    initial: impl FnOnce() -> Result<accounts::bootstrap::InitialPassword, String>,
) -> Result<(Router, McpTray), Box<dyn std::error::Error>> {
    if web_enabled && !web.join("index.html").is_file() {
        return Err(format!("Missing web/index.html in {}", web.display()).into());
    }
    std::fs::create_dir_all(&data)?;
    if desktop.is_none() {
        if web_enabled && data.canonicalize()?.starts_with(web.canonicalize()?) {
            return Err("数据目录不能位于静态资源目录内".into());
        }
        if crate::config_env::var_os("IMPORT_SQLITE").is_some() {
            return Err("用户工作区不支持直接导入旧 SQLite，请使用 .ntshare 备份".into());
        }
    }
    storage::check_workspace(&data)?;
    if !data.join("accounts.db").try_exists()?
        && (data.join(".accounts-master-v1").try_exists()?
            || data.join("user-data").try_exists()?)
    {
        return Err("账号库缺失，请恢复原工作区".into());
    }
    let (service, key) = accounts::Accounts::open(&data, desktop.is_some(), initial)?;
    let runner = project_runner::routes(&data, key.clone(), desktop.is_some());
    let store = storage::Storage::start(data.clone(), false, Some(key))?;
    let mut cache = cache::Cache::open(&data.join("rust-cache.db"))?;
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            let Ok(next) = tokio::task::spawn_blocking(move || {
                if let Err(err) = cache.sweep() {
                    eprintln!("cache cleanup: {err}")
                }
                cache
            })
            .await
            else {
                break;
            };
            cache = next;
        }
    });
    accounts::Accounts::start_cleanup(&service);
    let tray = McpTray::new(data.clone(), &service);
    let mut app = api().merge(runner).merge(http::routes(
        desktop
            .as_ref()
            .map(|d| {
                d.host
                    .parse::<std::net::SocketAddr>()
                    .map(|addr| (web.clone(), addr.port()))
            })
            .transpose()?,
        desktop.as_ref().and_then(|d| d.download_dir.clone()),
        store.clone(),
        data.clone(),
        service.clone(),
    )?);
    app = app
        .merge(ai::routes(
            data.clone(),
            desktop.as_ref().and_then(|_| web.parent()).map(|p| p.join("ocr")),
        ))
        .route(
            "/serverSettings",
            get(web_access::settings).put(web_access::settings),
        )
        .route(
            "/accounts/{*path}",
            axum::routing::any(|| async { StatusCode::NOT_FOUND }),
        )
        .layer(middleware::from_fn_with_state(
            service.clone(),
            accounts::gate,
        ))
        .layer(axum::Extension(store));
    if let Some(local) = &desktop {
        let control = web_access::Control::new(&data, service.clone(), local.host.clone());
        let browser = transport(app.clone(), &web, None, true, &data)?.layer(axum::Extension(
            web_access::Mode::App(std::sync::Arc::downgrade(&control)),
        ));
        control.start(
            browser,
            data.canonicalize()?.starts_with(web.canonicalize()?),
        );
        app = app
            .layer(axum::Extension(web_access::Mode::App(
                std::sync::Arc::downgrade(&control),
            )))
            .layer(axum::Extension(control));
    } else {
        app = app.layer(axum::Extension(web_access::Mode::Server(web_enabled)));
    }
    let app = transport(app, &web, desktop, web_enabled, &data)?;
    Ok((app.layer(axum::Extension(service)), tray))
}

// Normalize before authentication and routing. Never select between two credentials.
fn normalize_toolbox_headers(headers: &mut HeaderMap) -> bool {
    for (legacy, name) in [
        ("x-node-tools-account", "x-super-toolbox-account"),
        ("x-node-tools-database", "x-super-toolbox-database"),
        ("x-node-tools-desktop", "x-super-toolbox-desktop"),
        ("x-node-tools-service", "x-super-toolbox-service"),
        ("x-node-tools-app-query", "x-super-toolbox-app-query"),
        ("x-node-tools-export-id", "x-super-toolbox-export-id"),
        ("x-node-tools-server-settings", "x-super-toolbox-server-settings"),
        ("x-node-tools-mcp-settings", "x-super-toolbox-mcp-settings"),
    ] {
        if headers.get_all(legacy).iter().count() + headers.get_all(name).iter().count() > 1 {
            return false;
        }
        if let Some(value) = headers.remove(legacy) {
            headers.insert(name, value);
        }
    }
    true
}

fn transport(
    mut app: Router,
    web: &std::path::Path,
    desktop: Option<Desktop>,
    web_enabled: bool,
    data: &std::path::Path,
) -> Result<Router, regex::Error> {
    let fingerprinted = regex::Regex::new(r"^/bundled/[^/]+-[A-Za-z0-9_-]{8}\.(?:js|css|wasm)$")?;
    let index = ServeFile::new(web.join("index.html"));
    if web_enabled {
        app = app.fallback_service(ServeDir::new(web).precompressed_gzip());
    } else {
        app = app.fallback(async || StatusCode::NOT_FOUND);
    }
    if let Some(local) = desktop.as_ref() {
        let services = std::sync::Arc::new(desktop_services::Services::new(data, local));
        app = app.layer(middleware::from_fn(move |req: Request, next: Next| {
            let services = services.clone();
            async move { services.dispatch(req, next).await }
        }));
    }
    app = app.layer(middleware::from_fn(move |mut req: Request, next: Next| {
        let valid_headers = normalize_toolbox_headers(req.headers_mut());
        let desktop = desktop.as_ref();
        let media = desktop.is_some_and(|d| media_access(&req, d));
        let html = web_enabled
            && !media
            && !req.uri().path().starts_with("/localFiles/")
            && req.method() == "GET"
            && req
                .headers()
                .get("accept")
                .is_some_and(|v| v.to_str().unwrap_or("").contains("text/html"));
        let mcp = req.uri().path() == "/mcp";
        let watch = http::query_watch::is_upgrade(&req);
        let cross_origin = desktop.is_none()
            && req.extensions().get::<cors::Allowed>().is_none()
            && !(watch && http::query_watch::desktop_origin(req.headers()))
            && !mcp
            && !html
            && (req
                .headers()
                .get("sec-fetch-site")
                .is_some_and(|v| v != "same-origin" && v != "none")
                || req.headers().get(header::ORIGIN).is_some_and(|origin| {
                    !req.headers()
                        .get(header::HOST)
                        .and_then(|h| h.to_str().ok())
                        .is_some_and(|host| {
                            origin == format!("https://{host}").as_str()
                                || origin == format!("http://{host}").as_str()
                        })
                }));
        let denied = (!mcp
            && req
                .headers()
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.to_ascii_lowercase().starts_with("bearer ntmcp_")))
            || desktop.is_some_and(|d| {
                !allowed(req.headers(), d)
                    || (!html
                        && !media
                        && !mcp
                        && !watch
                        && !req.uri().path().starts_with("/bundled/")
                        && req.uri().path() != "/favicon.svg"
                        && !req
                            .headers()
                            .get("x-super-toolbox-desktop")
                            .is_some_and(|v| v == d.token.as_str()))
            });
        let asset = req.uri().path().starts_with("/bundled/");
        let immutable = !html && fingerprinted.is_match(req.uri().path());
        let mut index = index.clone();
        async move {
            if !valid_headers {
                return StatusCode::BAD_REQUEST.into_response();
            }
            if cross_origin {
                return error(403, "仅允许同源访问").into_response();
            }
            if denied {
                return StatusCode::FORBIDDEN.into_response();
            }
            if html {
                // An older CEF profile can still send validators from the previous build.
                req.headers_mut().remove(header::IF_MODIFIED_SINCE);
                req.headers_mut().remove(header::IF_NONE_MATCH);
                let mut response = index
                    .try_call(req)
                    .await
                    .map(IntoResponse::into_response)
                    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
                response
                    .headers_mut()
                    .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                return response;
            }
            if media {
                req.extensions_mut().insert(accounts::DesktopMedia);
            }
            let mut res: Response = next.run(req).await;
            if res.status().is_success() {
                if res
                    .headers()
                    .get(header::CONTENT_TYPE)
                    .is_some_and(|v| v.as_bytes().starts_with(b"text/html"))
                {
                    res.headers_mut()
                        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                } else if immutable {
                    res.headers_mut()
                        .append(header::VARY, HeaderValue::from_static("Accept-Encoding"));
                    res.headers_mut().insert(
                        header::CACHE_CONTROL,
                        HeaderValue::from_static("public, max-age=31536000, immutable"),
                    );
                }
            }
            if asset && res.status() == StatusCode::NOT_FOUND {
                res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                return res;
            }
            // MCP uses a JSON-RPC 404 for unknown methods.
            if web_enabled
                && !mcp
                && matches!(
                    res.status(),
                    StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED
                )
            {
                return (
                    StatusCode::NOT_IMPLEMENTED,
                    error(501, "接口不存在或未实现"),
                )
                    .into_response();
            }
            res
        }
    }));
    Ok(app)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{to_bytes, Body};
    use tower::ServiceExt;

    #[test]
    fn old_headers_are_normalized_without_mixing_credentials() {
        let mut headers = HeaderMap::new();
        headers.insert("x-node-tools-account", HeaderValue::from_static("old"));
        assert!(normalize_toolbox_headers(&mut headers));
        assert_eq!(headers["x-super-toolbox-account"], "old");
        assert!(!headers.contains_key("x-node-tools-account"));
        headers.insert("x-node-tools-account", HeaderValue::from_static("conflict"));
        assert!(!normalize_toolbox_headers(&mut headers));
    }

    #[tokio::test]
    async fn desktop_origin_auth_and_spa() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let web = root.join("web");
        std::fs::create_dir_all(&web).unwrap();
        std::fs::write(web.join("index.html"), "React").unwrap();
        std::fs::create_dir(web.join("bundled")).unwrap();
        for name in [
            "index-Bm6_1a-Z.js",
            "theme-AbCdEfg1.css",
            "java-Bm6_1a-Z.wasm",
            "plain.js",
        ] {
            std::fs::write(web.join("bundled").join(name), "fixture").unwrap();
        }
        std::fs::write(web.join("bundled/java-Bm6_1a-Z.wasm.gz"), "precompressed").unwrap();
        let app = router(
            web,
            root.join("data"),
            Some(Desktop {
                download_dir: None,
                host: "127.0.0.1:1234".into(),
                token: "test".into(),
                media: "media-test".into(),
            }),
        )
        .unwrap();
        for (host, token, origin, status) in [
            ("127.0.0.1:1234", "test", "http://127.0.0.1:1234", 200),
            ("127.0.0.1:1234", "", "http://127.0.0.1:1234", 403),
            ("other", "test", "http://127.0.0.1:1234", 403),
            ("127.0.0.1:1234", "test", "https://other.example", 403),
        ] {
            let req = Request::builder()
                .uri("/healthz")
                .header("host", host)
                .header("origin", origin)
                .header("x-super-toolbox-desktop", token)
                .body(Body::empty())
                .unwrap();
            assert_eq!(app.clone().oneshot(req).await.unwrap().status(), status);
        }
        for route in [
            "/localFiles/projects",
            "/localFiles/%66s/browse",
            "/healthz",
            "/localFiles/inbox/settings",
        ] {
            let req = Request::builder()
                .uri(format!("{route}?__media=media-test"))
                .header("host", "127.0.0.1:1234")
                .body(Body::empty())
                .unwrap();
            assert_eq!(app.clone().oneshot(req).await.unwrap().status(), 403);
        }
        for route in [
            "/?build=0.1.11-abc",
            "/index.html",
            "/json",
            "/database-manager",
        ] {
            let req = Request::builder()
                .uri(route)
                .header("host", "127.0.0.1:1234")
                .header("accept", "text/html")
                .header("if-modified-since", "Thu, 01 Jan 2099 00:00:00 GMT")
                .body(Body::empty())
                .unwrap();
            let res = app.clone().oneshot(req).await.unwrap();
            assert_eq!(res.headers()[header::CACHE_CONTROL], "no-store");
            assert_eq!(to_bytes(res.into_body(), 1024).await.unwrap(), "React");
        }
        for name in [
            "index-Bm6_1a-Z.js",
            "theme-AbCdEfg1.css",
            "java-Bm6_1a-Z.wasm",
            "plain.js",
        ] {
            let req = Request::builder()
                .uri(format!("/bundled/{name}"))
                .header("host", "127.0.0.1:1234")
                .body(Body::empty())
                .unwrap();
            let res = app.clone().oneshot(req).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            assert_eq!(
                res.headers()
                    .get(header::CACHE_CONTROL)
                    .map(|v| v.to_str().unwrap()),
                (name != "plain.js").then_some("public, max-age=31536000, immutable")
            );
        }
        let req = Request::builder()
            .uri("/bundled/java-Bm6_1a-Z.wasm")
            .header("host", "127.0.0.1:1234")
            .header("accept-encoding", "gzip")
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.headers()[header::CONTENT_ENCODING], "gzip");
        assert_eq!(res.headers()[header::CONTENT_TYPE], "application/wasm");
        assert_eq!(res.headers()[header::VARY], "Accept-Encoding");
        assert_eq!(to_bytes(res.into_body(), 1024).await.unwrap(), "precompressed");
        let req = Request::builder()
            .uri("/bundled/MindMapPage-Old12345.js")
            .header("host", "127.0.0.1:1234")
            .body(Body::empty())
            .unwrap();
        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        assert_eq!(res.headers()[header::CACHE_CONTROL], "no-store");
        let _ = std::fs::remove_dir_all(root);
    }
}
