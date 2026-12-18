// Opt in because this test briefly binds the App guest listener on private interfaces.
use node_tools_server::{router, Desktop};
use reqwest::{Client, Method, StatusCode};
use serde_json::{json, Value};
use std::time::Duration;

#[tokio::test]
#[ignore = "requires a private IPv4 interface and socket permissions"]
async fn desktop_lan_mcp_round_trip() {
    assert!(std::env::var_os("NODE_TOOLS_IMPORT_SQLITE").is_none());
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("web")).unwrap();
    std::fs::write(dir.path().join("web/index.html"), "fixture").unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let token = uuid::Uuid::new_v4().to_string();
    let app = router(
        dir.path().join("web"),
        dir.path().join("data"),
        Some(Desktop {
            download_dir: None,
            host: addr.to_string(),
            token: token.clone(),
            media: uuid::Uuid::new_v4().to_string(),
        }),
    )
    .unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(8))
        .build()
        .unwrap();
    let local = |method, path: &str| {
        client
            .request(method, format!("http://{addr}/{path}"))
            .header("x-node-tools-desktop", &token)
            .header("x-node-tools-mcp-settings", "1")
    };
    let lan = "mcpSettings/lan";
    let enable = json!({"enabled":true});
    let locked: Value = local(Method::PUT, lan)
        .json(&enable)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(locked["code"], 403);
    let key = uuid::Uuid::new_v4().to_string();
    let setup=local(Method::POST,"vault/set-key").json(&json!({"idleTimeout":10,"idleUnit":"minutes","key":key,"confirmKey":key,"hint":"test"})).send().await.unwrap();
    let cookie = setup.headers()["set-cookie"]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    let admin = |method, path: &str| local(method, path).header("cookie", cookie);
    let before: Value = admin(Method::GET, lan)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(before["result"]["enabled"], false);
    let created: Value = admin(Method::POST, "mcpSettings/keys")
        .json(&json!({"name":"fixture","permissions":["strings"]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let bearer = created["result"]["token"].as_str().unwrap();
    let enabled: Value = admin(Method::PUT, lan)
        .json(&enable)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(enabled["result"]["enabled"], true);
    let url = tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            let status: Value = admin(Method::GET, lan)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if let Some(url) = status["result"]["addresses"][0].as_str() {
                break url.to_owned();
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("LAN listener missing");
    let rpc = || {
        client.post(&url).json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"string_base64","arguments":{"operation":"encode","input":"abc"}}}))
    };
    assert_eq!(
        rpc().send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    let result: Value = rpc()
        .bearer_auth(bearer)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(result["result"]["structuredContent"]["text"], "YWJj");
    // Simulate the tray switch. The separate LAN preference must survive it.
    node_tools_server::set_mcp_enabled(&dir.path().join("data"), false).unwrap();
    let disabled: Value = admin(Method::GET, lan)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(disabled["result"]["enabled"], true);
    assert_eq!(disabled["result"]["serviceEnabled"], false);
    assert_eq!(disabled["result"]["addresses"], json!([]));
    if let Ok(res) = rpc().bearer_auth(bearer).send().await {
        assert_eq!(res.status(), StatusCode::FORBIDDEN)
    }
    node_tools_server::set_mcp_enabled(&dir.path().join("data"), true).unwrap();
    tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            if let Ok(res) = rpc().bearer_auth(bearer).send().await {
                if res.status() == StatusCode::OK {
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("LAN MCP did not resume");
    let off: Value = admin(Method::PUT, lan)
        .json(&json!({"enabled":false}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(off["result"]["addresses"], json!([]));
    if let Ok(res) = rpc().bearer_auth(bearer).send().await {
        assert_eq!(res.status(), StatusCode::FORBIDDEN)
    }
    server.abort();
}

#[tokio::test]
async fn desktop_switch_blocks_local_mcp_only() {
    use axum::{body::Body, http::Request};
    use node_tools_server::{mcp_enabled, set_mcp_enabled, subscribe_mcp_changes};
    use tower::ServiceExt;

    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    std::fs::write(dir.path().join("index.html"), "fixture").unwrap();
    let host = "127.0.0.1:47863";
    let app = router(
        dir.path().into(),
        data.clone(),
        Some(Desktop {
            download_dir: None,
            host: host.into(),
            token: "fixture".into(),
            media: "fixture".into(),
        }),
    )
    .unwrap();
    let rpc = || {
        Request::post("/mcp")
            .header("host", host)
            .header("content-type", "application/json")
            .body(Body::from("{}"))
            .unwrap()
    };
    assert!(mcp_enabled(&data).unwrap());
    assert_eq!(
        app.clone().oneshot(rpc()).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    let manage = |path, body: Value| {
        Request::post(path)
            .header("host", host)
            .header("x-node-tools-desktop", "fixture")
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    };
    let key = uuid::Uuid::new_v4().to_string();
    let setup = app
        .clone()
        .oneshot(manage(
            "/vault/set-key",
            json!({
                "idleTimeout":10,"idleUnit":"minutes","key":key,"confirmKey":key,"hint":"test"
            }),
        ))
        .await
        .unwrap();
    let cookie = setup.headers()["set-cookie"]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    let changes = subscribe_mcp_changes();
    let mut off = manage("/mcpSettings/lan", json!({"serviceEnabled":false}));
    *off.method_mut() = Method::PUT;
    off.headers_mut().insert("cookie", cookie.parse().unwrap());
    off.headers_mut()
        .insert("x-node-tools-mcp-settings", "1".parse().unwrap());
    let result = app.clone().oneshot(off).await.unwrap();
    let body: Value = serde_json::from_slice(
        &axum::body::to_bytes(result.into_body(), 4096)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(body["result"]["serviceEnabled"], false);
    assert!(changes.has_changed().unwrap());
    assert!(!mcp_enabled(&data).unwrap());
    assert_eq!(
        app.clone().oneshot(rpc()).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    let health = Request::get("/healthz")
        .header("host", host)
        .header("x-node-tools-desktop", "fixture")
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        app.clone().oneshot(health).await.unwrap().status(),
        StatusCode::OK
    );
    set_mcp_enabled(&data, true).unwrap();
    assert_eq!(
        app.oneshot(rpc()).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
}
