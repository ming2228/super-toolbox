use super::*;
use axum::{
    body::{to_bytes, Body},
    Router,
};
use tower::ServiceExt;

async fn app(root: &Path) -> Router {
    std::fs::write(root.join("index.html"), "frontend").unwrap();
    crate::router(
        root.to_owned(),
        root.join("data"),
        Some(crate::Desktop {
            host: "127.0.0.1:1234".into(),
            token: "desktop".into(),
            media: "media".into(),
            download_dir: Some(root.join("downloads")),
        }),
    )
    .unwrap()
}
async fn call(router: &Router, token: &str, path: &str, body: Value) -> Value {
    let req = Request::builder()
        .uri(path)
        .method(if body.is_null() { "GET" } else { "POST" })
        .header("host", "127.0.0.1:1234")
        .header("content-type", "application/json")
        .header("x-node-tools-desktop", "desktop")
        .header("x-node-tools-account", token)
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = router.clone().oneshot(req).await.unwrap();
    serde_json::from_slice(&to_bytes(response.into_body(), 1024 * 1024).await.unwrap()).unwrap()
}
async fn success(router: &Router, token: &str, path: &str, body: Value) -> Value {
    let res = call(router, token, path, body).await;
    assert_eq!(res["success"], true, "{path} {res}");
    res["result"].clone()
}
async fn switch(router: &Router, token: &str, name: &str) -> String {
    success(
        router,
        token,
        "/accounts/login",
        json!({"username":name,"password":"sample-123"}),
    )
    .await;
    let session = success(router, "", "/accounts/session", Value::Null).await;
    assert_eq!(session["username"], name);
    session["token"].as_str().unwrap().into()
}

#[tokio::test]
async fn desktop_users_roles_and_private_files() {
    let tmp = tempfile::tempdir().unwrap();
    let router = app(tmp.path()).await;
    let change = "/accounts/change";
    let files = "/jsonEditor/files";
    assert_eq!(
        success(&router, "", "/accounts/session", Value::Null).await["id"],
        "root"
    );
    let doc = |name: &str| json!({"id":"demo","name":name,"json_text":"{}"});
    success(&router, "", files, doc("root-file")).await;
    success(
        &router,
        "",
        change,
        json!({"action":"password","password":"sample-123"}),
    )
    .await;
    let tree = success(
        &router,
        "",
        change,
        json!({"action":"create","username":"alice","password":"sample-123"}),
    )
    .await;
    let id = tree["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|u| u["username"] == "alice")
        .unwrap()["id"]
        .clone();
    assert_eq!(call(&router,"",change,json!({"action":"assign","targets":[id,"missing"],"items":[{"feature":"json-editor","delegate":false}]})).await["success"],false);
    let a = switch(&router, "", "alice").await;
    assert_eq!(call(&router, &a, files, Value::Null).await["code"], 403);
    assert_eq!(
        call(&router, &a, "/json/uuid", json!({})).await["code"],
        403
    );
    assert_eq!(
        call(
            &router,
            &a,
            change,
            json!({"action":"grant","to":null,"feature":"git"})
        )
        .await["success"],
        false
    );
    let root = switch(&router, &a, "root").await;
    assert_eq!(call(&router, &a, files, Value::Null).await["code"], 401);
    let tree=success(&router,&root,change,json!({"action":"saveRole","name":"editor","items":[{"feature":"json-editor","delegate":true}]})).await;
    success(
        &router,
        &root,
        change,
        json!({"action":"assign","targets":[id],"roleIds":[tree["roles"][0]["id"]]}),
    )
    .await;
    success(&router,&root,change,json!({"action":"assign","targets":null,"items":[{"feature":"json-tools","delegate":false}]})).await;
    drop(router);
    let router = app(tmp.path()).await;
    assert_eq!(
        success(&router, "", "/accounts/session", Value::Null).await,
        Value::Null
    );
    assert_eq!(call(&router, "", files, Value::Null).await["code"], 401);
    let a = switch(&router, "", "alice").await;
    success(&router, &a, "/json/uuid", json!({})).await;
    assert_eq!(success(&router, &a, files, Value::Null).await, json!([]));
    success(&router, &a, files, doc("alice-file")).await;
    assert_eq!(
        success(&router, &a, files, Value::Null).await[0]["name"],
        "alice-file"
    );
    let tree = success(
        &router,
        &a,
        change,
        json!({"action":"create","username":"bob","password":"sample-123"}),
    )
    .await;
    let bob = tree["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|u| u["username"] == "bob")
        .unwrap()["id"]
        .clone();
    success(
        &router,
        &a,
        change,
        json!({"action":"grant","to":bob,"feature":"json-editor"}),
    )
    .await;
    let b = switch(&router, &a, "bob").await;
    success(&router, &b, files, doc("bob-file")).await;
    let root = switch(&router, &b, "root").await;
    assert_eq!(
        success(&router, &root, files, Value::Null).await[0]["name"],
        "root-file"
    );
    success(&router, &root, change, json!({"action":"delete","id":id})).await;
    assert_eq!(
        call(
            &router,
            &root,
            "/accounts/login",
            json!({"username":"bob","password":"sample-123"})
        )
        .await["success"],
        false
    );
    success(&router, &root, change, json!({"action":"purge","id":id})).await;
    assert!(!tmp
        .path()
        .join("data/user-data")
        .join(id.as_str().unwrap())
        .exists());
    success(
        &router,
        &root,
        change,
        json!({"action":"move","id":bob,"parentId":"root"}),
    )
    .await;
    success(
        &router,
        &root,
        change,
        json!({"action":"grant","to":bob,"feature":"json-editor"}),
    )
    .await;
    let b = switch(&router, &root, "bob").await;
    assert_eq!(
        success(&router, &b, files, Value::Null).await[0]["name"],
        "bob-file"
    );
}

// Optional full-stack check against the built frontend, using a disposable profile.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires a built frontend, local socket, Playwright and Chrome"]
async fn accounts_ui() {
    assert!(std::env::var_os("NODE_TOOLS_IMPORT_SQLITE").is_none());
    let tmp = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = listener.local_addr().unwrap().to_string();
    let token = uuid::Uuid::new_v4().to_string();
    let router = crate::router(
        "../app-client/dist".into(),
        tmp.path().join("data"),
        Some(crate::Desktop {
            host: host.clone(),
            token: token.clone(),
            media: uuid::Uuid::new_v4().to_string(),
            download_dir: Some(tmp.path().join("downloads")),
        }),
    )
    .unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let status = tokio::process::Command::new("node")
        .arg("tests/accounts-ui.mjs")
        .env("TEST_ORIGIN", format!("http://{host}"))
        .env("TEST_DESKTOP_TOKEN", token)
        .status()
        .await
        .unwrap();
    server.abort();
    assert!(status.success())
}

#[test]
fn move_d_preserves_independent_ancestor_paths() {
    let mut tree = Tree::default();
    let lineage = ["root", "a", "b", "c", "d"];
    for pair in lineage.windows(2) {
        tree.apply(
            pair[0],
            &json!({"action":"create","id":pair[1],"username":pair[1]}),
        )
        .unwrap();
    }
    for (i, actor) in lineage[..4].iter().enumerate() {
        let feature = FEATURES[i];
        if *actor != "root" {
            tree.apply(
                "root",
                &json!({"action":"grant","to":actor,"feature":feature,"delegate":true}),
            )
            .unwrap();
        }
        tree.apply(actor, &json!({"action":"grant","to":"d","feature":feature}))
            .unwrap();
    }
    for (parent, expected) in [("b", 3), ("a", 2)] {
        tree.apply("a", &json!({"action":"move","id":"d","parentId":parent}))
            .unwrap();
        for (i, f) in FEATURES[..4].iter().enumerate() {
            assert_eq!(tree.allows("d", f), i < expected);
        }
    }
}
