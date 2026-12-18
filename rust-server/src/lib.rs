mod accounts;
mod app_downloads;
use app_downloads::AppDownloads;
pub mod cache;
mod http;
mod mcp_switch;
pub use mcp_switch::{mcp_enabled, set_mcp_enabled, subscribe_mcp_changes};
mod storage;
use axum::{
    extract::Request,
    http::{HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{path::PathBuf, time::Duration};
use tower_http::services::{ServeDir, ServeFile};

#[derive(Deserialize)]
struct Input {
    input: String,
    space: Option<u32>,
}
fn ok(value: impl Serialize) -> Json<Value> {
    Json(json!({"code":200,"success":true,"message":"success","result":value}))
}
fn error(code: u16, msg: &str) -> Json<Value> {
    Json(json!({"code":code,"success":false,"message":msg,"result":null}))
}
async fn format_json(Json(body): Json<Input>) -> Json<Value> {
    let Ok(value) = serde_json::from_str::<Value>(&body.input) else {
        return error(500, "Invalid JSON");
    };
    let n = body.space.unwrap_or(2).min(10) as usize;
    if n == 0 {
        return ok(value.to_string());
    }
    let mut buf = Vec::new();
    let indent = vec![b' '; n];
    let pretty = serde_json::ser::PrettyFormatter::with_indent(&indent);
    if value
        .serialize(&mut serde_json::Serializer::with_formatter(
            &mut buf, pretty,
        ))
        .is_err()
    {
        return error(500, "Invalid JSON");
    }
    ok(String::from_utf8_lossy(&buf))
}
fn api() -> Router {
    Router::new()
        .route("/healthz", get(async || ok("rust")))
        .route("/json/jsonFormat", post(format_json))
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
pub fn router(
    web: PathBuf,
    data: PathBuf,
    desktop: Option<Desktop>,
) -> Result<Router, Box<dyn std::error::Error>> {
    if !web.join("index.html").is_file() {
        return Err(format!("Missing web/index.html in {}", web.display()).into());
    }
    std::fs::create_dir_all(&data)?;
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
    let files = ServeDir::new(&web);
    let index = ServeFile::new(web.join("index.html"));
    let accounts = desktop
        .as_ref()
        .map(|_| accounts::Accounts::open(&data))
        .transpose()?;
    let mut app = api().merge(http::routes(
        desktop
            .as_ref()
            .map(|d| {
                d.host
                    .parse::<std::net::SocketAddr>()
                    .map(|addr| (web.clone(), addr.port()))
            })
            .transpose()?,
        desktop.as_ref().and_then(|d| d.download_dir.clone()),
        storage::Storage::open(data.clone())?,
        data,
    )?);
    if let Some(service) = accounts {
        app = app
            .route(
                "/accounts/{*path}",
                axum::routing::any(|| async { StatusCode::NOT_FOUND }),
            )
            .layer(middleware::from_fn_with_state(service, accounts::gate));
    }
    app = app.fallback_service(files);
    app = app.layer(middleware::from_fn(move |mut req: Request, next: Next| {
        let desktop = desktop.as_ref();
        let media = desktop.is_some_and(|d| media_access(&req, d));
        let html = !media
            && !req.uri().path().starts_with("/localFiles/")
            && req.method() == "GET"
            && req
                .headers()
                .get("accept")
                .is_some_and(|v| v.to_str().unwrap_or("").contains("text/html"));
        let mcp = req.uri().path() == "/mcp";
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
                        && !req.uri().path().starts_with("/bundled/")
                        && req.uri().path() != "/favicon.svg"
                        && !req
                            .headers()
                            .get("x-node-tools-desktop")
                            .is_some_and(|v| v == d.token.as_str()))
            });
        let mut index = index.clone();
        async move {
            if denied {
                return StatusCode::FORBIDDEN.into_response();
            }
            if html {
                return index
                    .try_call(req)
                    .await
                    .map(IntoResponse::into_response)
                    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
            }
            if media {
                req.extensions_mut().insert(accounts::DesktopMedia);
            }
            let res: Response = next.run(req).await;
            if matches!(
                res.status(),
                StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED
            ) {
                return (
                    StatusCode::NOT_IMPLEMENTED,
                    error(501, "此接口尚未迁移，请使用 Node.js 服务"),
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

    #[tokio::test]
    async fn desktop_origin_auth_and_spa() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let web = root.join("web");
        std::fs::create_dir_all(&web).unwrap();
        std::fs::write(web.join("index.html"), "React").unwrap();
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
                .header("x-node-tools-desktop", token)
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
        let req = Request::builder()
            .uri("/json")
            .header("host", "127.0.0.1:1234")
            .header("accept", "text/html")
            .body(Body::empty())
            .unwrap();
        let res = app.oneshot(req).await.unwrap();
        assert_eq!(to_bytes(res.into_body(), 1024).await.unwrap(), "React");
        let _ = std::fs::remove_dir_all(root);
    }
}
