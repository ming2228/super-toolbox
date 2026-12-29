use axum::{
    body::{to_bytes, Body},
    extract::Request,
    Router,
};
use super_toolbox_server::{router, standalone_router_with_web, Desktop};
use serde_json::{json, Value};
use tower::ServiceExt;

async fn api(app: &Router, method: &str, path: &str, token: &str, body: Value) -> Value {
    let req = Request::builder()
        .method(method)
        .uri(path)
        .header("host", "127.0.0.1:1234")
        .header("x-node-tools-desktop", "desktop")
        .header("x-node-tools-server-settings", "1")
        .header("x-node-tools-account", token)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = app.clone().oneshot(req).await.unwrap();
    serde_json::from_slice(&to_bytes(response.into_body(), 1024 * 1024).await.unwrap()).unwrap()
}

#[tokio::test]
async fn standalone_without_web_still_serves_authenticated_api() {
    let tmp = tempfile::tempdir().unwrap();
    let web = tmp.path().join("missing");
    let app = standalone_router_with_web(
        web.clone(),
        tmp.path().join("data"),
        Some("sample-123".into()),
        None,
        false,
    )
    .unwrap();
    assert!(!web.exists());
    std::fs::create_dir(&web).unwrap();
    std::fs::write(web.join("index.html"), "private").unwrap();
    for path in ["/", "/index.html", "/server-settings"] {
        let res = app
            .clone()
            .oneshot(
                Request::get(path)
                    .header("accept", "text/html")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), 404);
    }
    let login = api(
        &app,
        "POST",
        "/accounts/login",
        "",
        json!({"username":"root","password":"sample-123"}),
    )
    .await;
    let token = login["result"]["token"].as_str().unwrap();
    let info = api(&app, "GET", "/serverSettings", token, Value::Null).await;
    assert_eq!(info["result"]["webEnabled"], false);
    assert_eq!(info["result"]["desktop"], false);
    assert_eq!(
        api(
            &app,
            "PUT",
            "/serverSettings",
            token,
            json!({"webEnabled":true})
        )
        .await["code"],
        403
    );
    assert_eq!(
        api(&app, "POST", "/json/uuid", token, json!({})).await["success"],
        true
    );
}

#[tokio::test]
async fn browser_port_sessions_and_desktop_boundaries() {
    let tmp = tempfile::tempdir().unwrap();
    let web = tmp.path().join("web");
    std::fs::create_dir(&web).unwrap();
    std::fs::write(web.join("index.html"), "frontend").unwrap();
    let open = || {
        router(
            web.clone(),
            tmp.path().join("data"),
            Some(Desktop {
                host: "127.0.0.1:1234".into(),
                token: "desktop".into(),
                media: "media".into(),
                download_dir: None,
            }),
        )
        .unwrap()
    };
    let app = open();
    let path = "/serverSettings";
    assert_eq!(
        api(&app, "GET", path, "", Value::Null).await["result"]["webEnabled"],
        false
    );
    let start = api(&app, "PUT", path, "", json!({"webEnabled":true})).await;
    let base = start["result"]["addresses"][0].as_str().unwrap();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .unwrap();
    let get = |p: &str| client.get(format!("{base}{p}"));
    assert_eq!(
        get("/accounts")
            .header("accept", "text/html")
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "frontend"
    );
    assert_eq!(
        get("/accounts/session")
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["result"],
        Value::Null
    );
    assert_eq!(
        get(path)
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["code"],
        401
    );
    for blocked in ["/mcp", "/appDownloads", "/localFiles/projects"] {
        assert_eq!(get(blocked).send().await.unwrap().status(), 403);
    }
    assert_eq!(
        get("/healthz")
            .header("host", "external.invalid")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        api(
            &app,
            "POST",
            "/accounts/change",
            "",
            json!({"action":"password","password":"sample-123"})
        )
        .await["success"],
        true
    );
    let login = client
        .post(format!("{base}/accounts/login"))
        .json(&json!({"username":"root","password":"sample-123"}))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let token = login["result"]["token"].as_str().unwrap();
    let dirs = get("/localFiles/fs/browse")
        .query(&[("path", tmp.path().to_str().unwrap())])
        .header("x-node-tools-account", token)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(dirs["success"], true);
    let info = get("/mcpSettings/")
        .header("x-node-tools-account", token)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(
        info["result"]["addresses"],
        json!(["http://127.0.0.1:1234/mcp"])
    );
    assert_eq!(
        api(&app, "PUT", path, "", json!({"webEnabled":false})).await["result"]["webEnabled"],
        false
    );
    assert_eq!(
        api(&app, "GET", "/accounts/session", "", Value::Null).await["result"]["id"],
        "root"
    );
    let restart = api(&app, "PUT", path, "", json!({"webEnabled":true})).await;
    let next = restart["result"]["addresses"][0].as_str().unwrap();
    let session = client
        .get(format!("{next}/accounts/session"))
        .header("x-node-tools-account", token)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(session["result"], Value::Null);
    drop(app);
    let app = open();
    let desktop = api(
        &app,
        "POST",
        "/accounts/login",
        "",
        json!({"username":"root","password":"sample-123"}),
    )
    .await;
    assert_eq!(desktop["success"], true);
    let session = api(&app, "GET", "/accounts/session", "", Value::Null).await;
    let token = session["result"]["token"].as_str().unwrap();
    assert_eq!(
        api(&app, "GET", path, token, Value::Null).await["result"]["webEnabled"],
        true
    );
}

#[tokio::test]
#[ignore = "temporarily binds private interfaces using an isolated fixture"]
async fn private_web_listener_is_independent_from_mcp() {
    let tmp = tempfile::tempdir().unwrap();
    let web = tmp.path().join("web");
    std::fs::create_dir(&web).unwrap();
    std::fs::write(web.join("index.html"), "fixture").unwrap();
    let app = router(
        web,
        tmp.path().join("data"),
        Some(Desktop {
            host: "127.0.0.1:1234".into(),
            token: "desktop".into(),
            media: "media".into(),
            download_dir: None,
        }),
    )
    .unwrap();
    let path = "/serverSettings";
    let start = api(&app, "PUT", path, "", json!({"webEnabled":true})).await;
    assert_eq!(start["result"]["addresses"].as_array().unwrap().len(), 1);
    let info = api(&app, "PUT", path, "", json!({"lanEnabled":true})).await;
    let url = info["result"]["addresses"][1]
        .as_str()
        .expect("requires a private IPv4 interface");
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(6))
        .build()
        .unwrap();
    let get = |p: &str| client.get(format!("{url}{p}"));
    assert_eq!(get("/healthz").send().await.unwrap().status(), 200);
    assert_eq!(get("/mcp").send().await.unwrap().status(), 403);
    assert_eq!(
        get(path)
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["code"],
        401
    );
    let off = api(&app, "PUT", path, "", json!({"lanEnabled":false})).await;
    assert_eq!(off["result"]["addresses"], start["result"]["addresses"]);
    assert!(!get("/healthz")
        .send()
        .await
        .is_ok_and(|r| r.status().is_success()));
}

// Separate listeners exercise the documented same-origin deployment, including
// forwarding the public Host header to an API-only server with no web directory.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires built frontend, Playwright, Chrome and local sockets"]
async fn separate_frontend_accounts_ui() {
    use axum::response::IntoResponse;
    use tokio::net::TcpListener;
    use tower_http::services::{ServeDir, ServeFile};
    let tmp = tempfile::tempdir().unwrap();
    let backend = standalone_router_with_web(
        tmp.path().join("missing"),
        tmp.path().join("data"),
        Some("test-password".into()),
        None,
        false,
    )
    .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let target = listener.local_addr().unwrap();
    let api = tokio::spawn(async move { axum::serve(listener, backend).await.unwrap() });
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let frontend = Router::new()
        .nest_service("/bundled", ServeDir::new("../app-client/dist/bundled"))
        .fallback(move |request: Request| async move {
            if request.method() == "GET"
                && request
                    .headers()
                    .get("accept")
                    .is_some_and(|h| h.to_str().unwrap_or("").contains("text/html"))
            {
                return ServeFile::new("../app-client/dist/index.html")
                    .oneshot(request)
                    .await
                    .unwrap()
                    .into_response();
            }
            let (parts, body) = request.into_parts();
            let response = client
                .request(
                    parts.method,
                    format!("http://{target}{}", parts.uri.path_and_query().unwrap()),
                )
                .headers(parts.headers)
                .body(to_bytes(body, 1024 * 1024).await.unwrap())
                .send()
                .await
                .unwrap();
            (
                response.status(),
                response.headers().clone(),
                response.bytes().await.unwrap(),
            )
                .into_response()
        });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = listener.local_addr().unwrap();
    let web = tokio::spawn(async move { axum::serve(listener, frontend).await.unwrap() });
    let status = tokio::process::Command::new("node")
        .arg("tests/standalone-ui.mjs")
        .env("TEST_ORIGIN", format!("http://{host}"))
        .env("TEST_API_ONLY", "1")
        .status()
        .await
        .unwrap();
    web.abort();
    api.abort();
    assert!(status.success());
}
