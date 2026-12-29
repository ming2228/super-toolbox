mod connection_sharing;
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
    request(
        router,
        token,
        path,
        if body.is_null() { "GET" } else { "POST" },
        body,
    )
    .await
}
async fn request(router: &Router, token: &str, path: &str, method: &str, body: Value) -> Value {
    let req = Request::builder()
        .uri(path)
        .method(method)
        .header("x-super-toolbox-mcp-settings", "1")
        .header("x-super-toolbox-database", "1")
        .header("host", "127.0.0.1:1234")
        .header("content-type", "application/json")
        .header("x-super-toolbox-desktop", "desktop")
        .header("x-super-toolbox-account", token)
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
    assert_eq!(call(&router,"",change,json!({"action":"assign","targets":[id,"missing"],"items":[{"feature":"mcp-settings","delegate":false}]})).await["success"],false);
    let a = switch(&router, "", "alice").await;
    assert_eq!(success(&router, &a, files, Value::Null).await, json!([]));
    success(&router, &a, "/json/uuid", json!({})).await;
    assert_eq!(
        call(&router, &a, "/mcpSettings", Value::Null).await["code"],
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
    let tree=success(&router,&root,change,json!({"action":"saveRole","name":"MCP","items":[{"feature":"mcp-settings","delegate":true}]})).await;
    success(
        &router,
        &root,
        change,
        json!({"action":"assign","targets":[id],"roleIds":[tree["roles"][0]["id"]]}),
    )
    .await;
    success(&router,&root,change,json!({"action":"assign","targets":null,"items":[{"feature":"project-runner","level":"query","delegate":false}]})).await;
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
        json!({"action":"grant","to":bob,"feature":"mcp-settings"}),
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
        json!({"action":"grant","to":bob,"feature":"mcp-settings"}),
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
    assert!(crate::config_env::var_os("IMPORT_SQLITE").is_none());
    let tmp = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = listener.local_addr().unwrap().to_string();
    let token = uuid::Uuid::new_v4().to_string();
    let logs = tmp.path().join("data/log-ui-fixture");
    std::fs::create_dir_all(&logs).unwrap();
    std::fs::write(
        logs.join("sample.log"),
        "普通行\r\n".repeat(499) + "needle first\n" + &"ordinary\n".repeat(40000) + "NEEDLE last",
    )
    .unwrap();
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
    for actor in &lineage[..4] {
        let feature = "mcp-settings";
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
        let snapshot = tree.snapshot("root", Channel::Desktop);
        let issuers: Vec<_> = snapshot["grants"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g["to"] == "d")
            .map(|g| g["by"].as_str().unwrap())
            .collect();
        assert_eq!(issuers, &lineage[..expected]);
    }
}

#[test]
fn reset_preserves_data_key_and_checks_lineage() {
    let temp = tempfile::tempdir().unwrap();
    let (service, root) = Accounts::open(temp.path(), true, || unreachable!()).unwrap();
    let mut state = service.blocking_write();
    state
        .change(
            Channel::Desktop,
            "",
            json!({"action":"password","password":"initial-root"}),
        )
        .unwrap();
    state
        .change(
            Channel::Desktop,
            "",
            json!({"action":"create","username":"child","password":"test-password"}),
        )
        .unwrap();
    let id = state.tree.id_by_name("child").unwrap();
    let login = |name: &str, password: &str| Some(json!({"username":name,"password":password}));
    state
        .change_session(Channel::Desktop, "", login("child", "test-password"))
        .unwrap();
    let session = state.login.as_ref().unwrap();
    let token = session.token.clone();
    let child = session.workspace.as_ref().unwrap().key.clone();
    assert!(root != child);
    assert!(state
        .change(
            Channel::Desktop,
            &token,
            json!({"action":"resetPassword","id":"root","password":"cannot-change"})
        )
        .is_err());
    state
        .change_session(Channel::Desktop, &token, login("root", "initial-root"))
        .unwrap();
    let token = state.login.as_ref().unwrap().token.clone();
    state
        .change(
            Channel::Desktop,
            &token,
            json!({"action":"resetPassword","id":id,"password":"second-password"}),
        )
        .unwrap();
    assert!(state
        .change_session(Channel::Desktop, &token, login("child", "test-password"))
        .is_err());
    state
        .change_session(Channel::Desktop, &token, login("child", "second-password"))
        .unwrap();
    assert!(
        child
            == state
                .login
                .as_ref()
                .unwrap()
                .workspace
                .as_ref()
                .unwrap()
                .key
    );
    let token = state.login.as_ref().unwrap().token.clone();
    state.change(Channel::Desktop, &token,json!({"action":"password","currentPassword":"second-password","password":"third-password"})).unwrap();
    drop(state);
    drop(service);
    let (service, reopened) = Accounts::open(temp.path(), true, || unreachable!()).unwrap();
    assert!(reopened == root);
    let mut state = service.blocking_write();
    state
        .change_session(Channel::Desktop, "", login("child", "third-password"))
        .unwrap();
    assert!(
        child
            == state
                .login
                .as_ref()
                .unwrap()
                .workspace
                .as_ref()
                .unwrap()
                .key
    );
}

#[tokio::test]
async fn standalone_sessions_setup_permissions_and_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let web = tmp.path().join("web");
    let data = tmp.path().join("data");
    std::fs::create_dir(&web).unwrap();
    std::fs::write(web.join("index.html"), "frontend").unwrap();
    let pass = "test-password";
    let router =
        crate::standalone_router(web.clone(), data.clone(), Some(pass.into()), None).unwrap();
    let files = "/jsonEditor/files";
    let session = "/accounts/session";
    let login = "/accounts/login";
    let change = "/accounts/change";
    assert_eq!(
        success(&router, "", session, Value::Null).await,
        Value::Null
    );
    assert_eq!(call(&router, "", files, Value::Null).await["code"], 401);
    assert_eq!(
        call(&router, "", "/accounts/setup", json!({"password":pass})).await["success"],
        false
    );
    let root = success(
        &router,
        "",
        login,
        json!({"username":"root","password":pass}),
    )
    .await;
    let r = root["token"].as_str().unwrap();
    for invalid in ["", "not valid", "password\n"] {
        assert_eq!(
            call(
                &router,
                r,
                change,
                json!({"action":"password","currentPassword":pass,"password":invalid})
            )
            .await["success"],
            false
        );
    }
    let tree = success(
        &router,
        r,
        change,
        json!({"action":"create","username":"alice","password":pass}),
    )
    .await;
    let id = tree["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["username"] == "alice")
        .unwrap()["id"]
        .clone();
    let alice = json!({"username":"alice","password":pass});
    let a = success(&router, "", login, alice.clone()).await;
    let b = success(&router, "", login, alice.clone()).await;
    let t = a["token"].as_str().unwrap();
    let u = b["token"].as_str().unwrap();
    assert_ne!(t, u);
    let settings = "/mcpSettings/";
    assert_eq!(call(&router, t, settings, Value::Null).await["code"], 403);
    let role=success(&router,r,change,json!({"action":"saveRole","name":"MCP","items":[{"feature":"mcp-settings","delegate":false}]})).await;
    let role_id = &role["roles"][0]["id"];
    let assign = json!({"action":"assign","targets":[id],"roleIds":[role_id]});
    let grants = success(&router, r, change, assign.clone()).await;
    let created = success(
        &router,
        t,
        "/mcpSettings/keys",
        json!({"name":"role","permissions":["strings"]}),
    )
    .await;
    let token = created["token"].as_str().unwrap();
    assert_eq!(list_tools(&router, token).await.0, 200);
    success(
        &router,
        r,
        change,
        json!({"action":"revoke","id":grants["grants"][0]["id"]}),
    )
    .await;
    assert_eq!(list_tools(&router, token).await.0, 401);
    success(&router, r, change, assign).await;
    assert_eq!(list_tools(&router, token).await.0, 200);
    assert_eq!(success(&router, t, files, Value::Null).await, json!([]));
    success(
        &router,
        t,
        files,
        json!({"id":"demo","name":"alice-file","json_text":"{}"}),
    )
    .await;
    assert_eq!(
        success(&router, u, files, Value::Null).await[0]["name"],
        "alice-file"
    );
    assert_eq!(success(&router, r, files, Value::Null).await, json!([]));
    success(&router, t, "/accounts/logout", json!({})).await;
    assert_eq!(call(&router, t, files, Value::Null).await["code"], 401);
    assert_eq!(success(&router, u, session, Value::Null).await["id"], id);
    success(
        &router,
        r,
        change,
        json!({"action":"resetPassword","id":id,"password":"replaced-pass"}),
    )
    .await;
    assert_eq!(call(&router, u, files, Value::Null).await["code"], 401);
    drop(router);
    let (router, _) = crate::build_router(web, data, None, || panic!("unexpected setup")).unwrap();
    assert_eq!(list_tools(&router, token).await.0, 200);
    assert_eq!(
        success(&router, r, session, Value::Null).await["id"],
        "root"
    );
    assert_eq!(success(&router, t, session, Value::Null).await, Value::Null);
    assert_eq!(success(&router, u, session, Value::Null).await, Value::Null);
    let new = success(
        &router,
        "",
        login,
        json!({"username":"alice","password":"replaced-pass"}),
    )
    .await;
    assert_eq!(
        success(&router, new["token"].as_str().unwrap(), files, Value::Null).await[0]["name"],
        "alice-file"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires built frontend, Playwright and Chrome"]
async fn standalone_accounts_ui() {
    let tmp = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = listener.local_addr().unwrap();
    let router = crate::standalone_router(
        "../app-client/dist".into(),
        tmp.path().join("data"),
        Some("test-password".into()),
        None,
    )
    .unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let api = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_host = api.local_addr().unwrap();
    let api_router = crate::standalone_router_with_origins(
        "../app-client/dist".into(),
        tmp.path().join("api"),
        Some("remote-password".into()),
        None,
        false,
        vec![format!("http://{host}")],
    )
    .unwrap();
    let remote = tokio::spawn(async move { axum::serve(api, api_router).await.unwrap() });
    let result = tokio::process::Command::new("node")
        .env("TEST_REMOTE", format!("http://{api_host}"))
        .arg("tests/standalone-ui.mjs")
        .env("TEST_ORIGIN", format!("http://{host}"))
        .status()
        .await
        .unwrap();
    remote.abort();
    server.abort();
    assert!(result.success())
}

#[test]
fn existing_password_with_spaces_can_be_changed_but_not_set_again() {
    let dir = tempfile::tempdir().unwrap();
    let (service, _) = Accounts::open(dir.path(), true, || unreachable!()).unwrap();
    let mut accounts = service.blocking_write();
    let legacy = "legacy password";
    {
        let db = accounts.db.lock().unwrap();
        keys::rewrap(&db, &accounts.master, "root", legacy).unwrap();
        let salt = Uuid::new_v4();
        let mut digest = [0u8; 32];
        pbkdf2::derive(
            pbkdf2::PBKDF2_HMAC_SHA256,
            ITERATIONS,
            salt.as_bytes(),
            legacy.as_bytes(),
            &mut digest,
        );
        db.execute(
            "INSERT INTO credentials VALUES ('root',?1,?2)",
            params![salt.as_bytes().as_slice(), digest.as_slice()],
        )
        .unwrap();
    }
    accounts
        .change_session(
            Channel::Desktop,
            "",
            Some(json!({"username":"root","password":legacy})),
        )
        .unwrap();
    let token = accounts.login.as_ref().unwrap().token.clone();
    assert!(accounts
        .change(
            Channel::Desktop,
            &token,
            json!({"action":"password","currentPassword":legacy,"password":legacy})
        )
        .is_err());
    accounts
        .change(
            Channel::Desktop,
            &token,
            json!({"action":"password","currentPassword":legacy,"password":"new-password"}),
        )
        .unwrap();
    accounts
        .change(
            Channel::Desktop,
            &token,
            json!({"action":"password","currentPassword":"new-password","password":""}),
        )
        .unwrap();
    assert_eq!(
        accounts.session(Channel::Desktop, &token).unwrap()["hasPassword"],
        false
    );
}

#[tokio::test]
#[ignore = "interactive terminal test with disposable credentials"]
async fn console_bootstrap() {
    let dir = tempfile::tempdir().unwrap();
    let (service, _) = Accounts::open(dir.path(), false, || bootstrap::read(None, None)).unwrap();
    assert_eq!(
        service.read().await.session(Channel::Web, "").unwrap(),
        Value::Null
    );
    drop(service);
    Accounts::open(dir.path(), false, || panic!("unexpected second prompt")).unwrap();
}

const GENERATE_KEY: &str = "/accounts/recovery/generate";
const REVOKE_KEY: &str = "/accounts/recovery/revoke";
const RECOVER: &str = "/accounts/recover";
const SESSION: &str = "/accounts/session";

async fn generate_recovery_key(router: &Router, token: &str, body: Value) -> String {
    let result = success(router, token, GENERATE_KEY, body).await;
    let key = result["recoveryKey"].as_str().unwrap();
    let groups: Vec<_> = key.strip_prefix("NTK-").unwrap().split('-').collect();
    assert_eq!(groups.len(), 8);
    assert!(groups.iter().all(|group| group.len() == 4
        && group
            .bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())));
    let session = success(router, token, SESSION, Value::Null).await;
    assert_eq!(session["hasRecoveryKey"], true);
    assert!(!session.to_string().contains(key));
    key.to_owned()
}

#[tokio::test]
async fn recovery_preserves_private_files_and_ends_only_owner_sessions() {
    let tmp = tempfile::tempdir().unwrap();
    let web = tmp.path().join("web");
    std::fs::create_dir(&web).unwrap();
    std::fs::write(web.join("index.html"), "frontend").unwrap();
    let router = crate::standalone_router(
        web,
        tmp.path().join("data"),
        Some("root-password".into()),
        None,
    )
    .unwrap();
    let login = "/accounts/login";
    let change = "/accounts/change";
    let files = "/jsonEditor/files";
    let root = success(
        &router,
        "",
        login,
        json!({"username":"root","password":"root-password"}),
    )
    .await;
    let r = root["token"].as_str().unwrap();
    let create = |name: &str| json!({"action":"create","username":name,"password":"original-pass"});
    let credentials = |name: &str, pass: &str| json!({"username":name,"password":pass});
    success(&router, r, change, create("alice")).await;
    let alice = success(&router, "", login, credentials("alice", "original-pass")).await;
    let a = alice["token"].as_str().unwrap();
    success(&router, a, change, create("bob")).await;
    let bob = success(&router, "", login, credentials("bob", "original-pass")).await;
    let b = bob["token"].as_str().unwrap();
    assert_eq!(bob["hasRecoveryKey"], false);
    success(
        &router,
        b,
        files,
        json!({"id":"demo","name":"private","json_text":"{}"}),
    )
    .await;
    let key = generate_recovery_key(&router, b, json!({"currentPassword":"original-pass"})).await;
    let recover = json!({"username":"bob","recoveryKey":key,"password":"recovered-pass"});
    success(
        &router,
        b,
        change,
        json!({"action":"password","currentPassword":"original-pass","password":"changed-pass"}),
    )
    .await;
    success(
        &router,
        r,
        change,
        json!({"action":"disable","id":alice["id"]}),
    )
    .await;
    assert_eq!(
        call(&router, "", RECOVER, recover.clone()).await["success"],
        false
    );
    success(
        &router,
        r,
        change,
        json!({"action":"enable","id":alice["id"]}),
    )
    .await;

    let changed = credentials("bob", "changed-pass");
    let first = success(&router, "", login, changed.clone()).await;
    let second = success(&router, "", login, changed.clone()).await;
    assert_ne!(first["token"], second["token"]);
    assert_eq!(
        success(&router, "", RECOVER, recover.clone()).await,
        Value::Null
    );
    for session in [&first, &second] {
        let token = session["token"].as_str().unwrap();
        assert_eq!(
            success(&router, token, SESSION, Value::Null).await,
            Value::Null
        );
        assert_eq!(
            call(&router, token, files, Value::Null).await["success"],
            false
        );
    }
    assert_eq!(
        success(&router, r, SESSION, Value::Null).await["id"],
        "root"
    );
    assert_eq!(call(&router, "", login, changed).await["success"], false);
    assert_eq!(call(&router, "", RECOVER, recover).await["success"], false);
    let new = success(&router, "", login, credentials("bob", "recovered-pass")).await;
    assert_eq!(new["hasRecoveryKey"], false);
    assert_eq!(new["id"], bob["id"]);
    let token = new["token"].as_str().unwrap();
    assert_eq!(
        success(&router, token, files, Value::Null).await[0]["name"],
        "private"
    );
}

#[tokio::test]
async fn desktop_recovery_key_rotation_revocation_and_password_checks() {
    let tmp = tempfile::tempdir().unwrap();
    let router = app(tmp.path()).await;
    let recover = |key: &str| json!({"username":"root","recoveryKey":key,"password":"sample-123"});
    let first = generate_recovery_key(&router, "", json!({})).await;
    let second = generate_recovery_key(&router, "", json!({})).await;
    assert_ne!(first, second);
    assert_eq!(
        call(&router, "", RECOVER, recover(&first)).await["success"],
        false
    );
    assert_eq!(
        success(&router, "", REVOKE_KEY, json!({})).await,
        Value::Null
    );
    assert_eq!(
        success(&router, "", SESSION, Value::Null).await["hasRecoveryKey"],
        false
    );
    assert_eq!(
        call(&router, "", RECOVER, recover(&second)).await["success"],
        false
    );

    let key = generate_recovery_key(&router, "", json!({})).await;
    success(
        &router,
        "",
        "/accounts/change",
        json!({"action":"password","password":"initial-pass"}),
    )
    .await;
    for path in [GENERATE_KEY, REVOKE_KEY] {
        for body in [json!({}), json!({"currentPassword":"wrong-pass"})] {
            assert_eq!(call(&router, "", path, body).await["success"], false);
        }
    }
    drop(router);
    let router = app(tmp.path()).await;
    for path in [GENERATE_KEY, REVOKE_KEY] {
        assert_eq!(
            call(&router, "", path, json!({"currentPassword":"initial-pass"})).await["success"],
            false
        );
    }
    for body in [
        json!({"username":"root","password":"sample-123"}),
        recover("wrong"),
        json!({"username":"root","recoveryKey":key,"password":"invalid pass"}),
    ] {
        assert_eq!(call(&router, "", RECOVER, body).await["success"], false);
    }
    assert_eq!(
        success(&router, "", RECOVER, recover(&key)).await,
        Value::Null
    );
    assert_eq!(
        success(&router, "", SESSION, Value::Null).await,
        Value::Null
    );
    switch(&router, "", "root").await;
}

async fn list_tools(router: &Router, key: &str) -> (u16, Value) {
    let (status, result) = rpc(
        router,
        key,
        json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}),
    )
    .await;
    (status, result["result"]["tools"].clone())
}
async fn rpc(router: &Router, key: &str, body: Value) -> (u16, Value) {
    let req = Request::builder()
        .method("POST")
        .uri("/mcp")
        .header("host", "127.0.0.1:1234")
        .header("authorization", format!("Bearer {key}"))
        .header("content-type", "application/json")
        .extension(axum::extract::ConnectInfo(
            "127.0.0.1:50000".parse::<std::net::SocketAddr>().unwrap(),
        ))
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = router.clone().oneshot(req).await.unwrap();
    let status = response.status().as_u16();
    let body = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        serde_json::from_slice::<Value>(&body).unwrap_or_default(),
    )
}

#[tokio::test]
async fn personal_mcp_keys_follow_live_permissions() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    std::fs::write(dir.join("index.html"), "frontend").unwrap();
    let (router, tray) = crate::router_with_tray(
        dir.into(),
        dir.join("data"),
        crate::Desktop {
            host: "127.0.0.1:1234".into(),
            token: "desktop".into(),
            media: "media".into(),
            download_dir: None,
        },
    )
    .unwrap();
    assert!(tray.can_manage().await);
    let change = "/accounts/change";
    let keys = "/mcpSettings/keys";
    let settings = "/mcpSettings/";
    let create = json!({"name":"personal","permissions":["strings"]});
    let original = success(&router, "", keys, create.clone()).await;
    let original = original["token"].as_str().unwrap();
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
    let id = &tree["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|u| u["username"] == "alice")
        .unwrap()["id"];
    let grant = json!({"action":"grant","to":id,"feature":"mcp-settings"});
    let tree = success(&router, "", change, grant.clone()).await;
    let mcp_id = &tree["grants"][0]["id"];
    let a = switch(&router, "", "alice").await;
    assert!(!tray.can_manage().await);
    assert!(tray.set_enabled(false).is_err());
    let info = success(&router, &a, settings, Value::Null).await;
    assert_eq!(info["keys"], json!([]));
    let permissions = info["allowedPermissions"].as_array().unwrap();
    for scope in ["strings", "redis.read", "database.read", "http.read"] {
        assert!(permissions.contains(&json!(scope)));
    }
    for scope in ["git", "project", "logs.read"] {
        assert!(!permissions.contains(&json!(scope)));
    }
    assert_eq!(info["isRoot"], false);
    for path in ["/mcpSettings/lan", "/mcpSettings/log-directories"] {
        assert_eq!(
            request(&router, &a, path, "PUT", json!({})).await["code"],
            403
        );
    }
    assert_eq!(
        call(
            &router,
            &a,
            keys,
            json!({"name":"extra","permissions":["git"]})
        )
        .await["code"],
        403
    );
    let active = success(&router, &a, keys, create.clone()).await;
    let token = active["token"].as_str().unwrap();
    let other = success(&router, &a, keys, create).await;
    let removed = success(
        &router,
        &a,
        keys,
        json!({"name":"temporary","permissions":["strings"]}),
    )
    .await;
    let path = format!("{keys}/{}", removed["key"]["id"].as_str().unwrap());
    assert_eq!(
        request(
            &router,
            &a,
            &path,
            "PATCH",
            json!({"permissions":["logs.read"]})
        )
        .await["code"],
        403
    );
    assert_eq!(
        request(&router, &a, &path, "DELETE", Value::Null).await["success"],
        true
    );
    assert_eq!(
        list_tools(&router, removed["token"].as_str().unwrap())
            .await
            .0,
        401
    );
    let path = format!("{keys}/{}", other["key"]["id"].as_str().unwrap());
    assert_eq!(
        request(&router, &a, &path, "PATCH", json!({"enabled":false})).await["success"],
        true
    );
    success(&router, &a, "/accounts/logout", json!({})).await;
    assert!(!tray.can_manage().await);
    assert!(list_tools(&router, token).await.1.as_array().unwrap().len() > 0);
    let root = switch(&router, "", "root").await;
    assert_eq!(
        success(&router, &root, settings, Value::Null).await["keys"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    tray.set_enabled(false).unwrap();
    assert_eq!(list_tools(&router, token).await.0, 403);
    tray.set_enabled(true).unwrap();
    let encode = json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"string_base64","arguments":{"operation":"encode","input":"abc"}}});
    assert!(rpc(&router, token, encode.clone()).await.1["result"]
        .to_string()
        .contains("YWJj"));
    success(
        &router,
        &root,
        change,
        json!({"action":"revoke","id":mcp_id}),
    )
    .await;
    assert_eq!(list_tools(&router, token).await.0, 401);
    assert_eq!(list_tools(&router, original).await.0, 200);
    success(&router, &root, change, grant).await;
    assert!(rpc(&router, token, encode).await.1["result"]
        .to_string()
        .contains("YWJj"));
    let tree = success(
        &router,
        &root,
        change,
        json!({"action":"create","username":"parent","password":"sample-123"}),
    )
    .await;
    let parent = &tree["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|u| u["username"] == "parent")
        .unwrap()["id"];
    success(
        &router,
        &root,
        change,
        json!({"action":"move","id":id,"parentId":parent}),
    )
    .await;
    for (action, status) in [
        ("delete", 401),
        ("restore", 200),
        ("delete", 401),
        ("purge", 401),
    ] {
        success(&router, &root, change, json!({"action":action,"id":parent})).await;
        assert_eq!(
            list_tools(&router, token).await.0,
            status,
            "parent {action}"
        );
    }
    success(
        &router,
        &root,
        change,
        json!({"action":"move","id":id,"parentId":"root"}),
    )
    .await;
    assert_eq!(list_tools(&router, token).await.0, 200);
    for (action, status) in [
        ("disable", 401),
        ("enable", 200),
        ("delete", 401),
        ("restore", 200),
        ("delete", 401),
        ("purge", 401),
    ] {
        success(&router, &root, change, json!({"action":action,"id":id})).await;
        assert_eq!(list_tools(&router, token).await.0, status, "{action}");
        assert_eq!(
            list_tools(&router, other["token"].as_str().unwrap())
                .await
                .0,
            401
        );
    }
}

#[tokio::test]
async fn app_browser_sessions_are_isolated_but_account_changes_are_shared() {
    let dir = tempfile::tempdir().unwrap();
    let (service, _) = Accounts::open(dir.path(), true, || unreachable!()).unwrap();
    let desktop = Router::new()
        .fallback(|| async { crate::ok(json!(true)) })
        .layer(axum::middleware::from_fn_with_state(service.clone(), gate));
    let (listener, stop) = tokio::sync::watch::channel(());
    let web = desktop.clone().layer(axum::Extension(Browser(stop)));
    let session = "/accounts/session";
    let change = "/accounts/change";
    let login = "/accounts/login";
    let settings = "/serverSettings";
    let root = json!({"username":"root","password":"sample-123"});
    let child = json!({"username":"child","password":"sample-123"});

    assert_eq!(success(&web, "", session, Value::Null).await, Value::Null);
    assert_eq!(call(&web, "", settings, Value::Null).await["code"], 401);
    assert_eq!(
        call(&web, "", login, json!({"username":"root","password":""})).await["success"],
        false
    );
    success(
        &desktop,
        "",
        change,
        json!({"action":"password","password":"sample-123"}),
    )
    .await;
    success(
        &desktop,
        "",
        change,
        json!({"action":"create","username":"child","password":"sample-123"}),
    )
    .await;
    let id = service.read().await.tree.id_by_name("child").unwrap();
    let desktop_token = switch(&desktop, "", "root").await;
    assert_eq!(
        success(&web, &desktop_token, session, Value::Null).await,
        Value::Null
    );
    let browser = success(&web, "", login, root.clone()).await;
    let token = browser["token"].as_str().unwrap();
    assert_ne!(token, desktop_token);
    let features = browser["features"].as_array().unwrap();
    assert!(features.contains(&json!("server-settings")));
    assert!(features.contains(&json!("ai")));
    success(&web,token,"/ai",json!({"action":"status"})).await;
    assert!(features.contains(&json!("git")));
    assert!(!features.contains(&json!("lan-share")));
    assert!(service.read().await.is_root_session(token, true));
    assert!(!service.read().await.is_root_session(token, false));
    assert_eq!(
        call(&desktop, token, settings, Value::Null).await["code"],
        401
    );
    success(&web, token, settings, Value::Null).await;
    assert_eq!(
        call(
            &web,
            token,
            change,
            json!({"action":"grant","to":id,"feature":"server-settings"})
        )
        .await["success"],
        false
    );
    assert_eq!(
        call(
            &web,
            token,
            change,
            json!({"action":"password","currentPassword":"sample-123","password":""})
        )
        .await["success"],
        false
    );
    success(&web, token, "/accounts/logout", json!({})).await;
    assert!(service.read().await.is_root_session(&desktop_token, false));
    assert!(!service.read().await.is_root_session(token, true));

    let child_web = success(&web, "", login, child).await;
    let child_token = child_web["token"].as_str().unwrap();
    assert_eq!(call(&web,child_token,"/ai",json!({"action":"download"})).await["code"],403);
    assert!(!child_web["features"].as_array().unwrap().contains(&json!("ai")));
    assert_eq!(
        call(&web, child_token, settings, Value::Null).await["code"],
        403
    );
    let child_desktop = switch(&desktop, &desktop_token, "child").await;
    let browser = success(&web, "", login, root).await;
    let token = browser["token"].as_str().unwrap();
    for action in ["disable", "enable"] {
        success(&web, token, change, json!({"action":action,"id":id})).await;
    }
    assert_eq!(
        success(&desktop, &child_desktop, session, Value::Null).await,
        Value::Null
    );
    assert_eq!(
        success(&web, child_token, session, Value::Null).await,
        Value::Null
    );

    let desktop_token = switch(&desktop, "", "root").await;
    success(
        &desktop,
        &desktop_token,
        change,
        json!({"action":"password","currentPassword":"sample-123","password":"updated-password"}),
    )
    .await;
    assert!(!service.read().await.is_root_session(token, true));
    let browser = success(
        &web,
        "",
        login,
        json!({"username":"root","password":"updated-password"}),
    )
    .await;
    drop(listener);
    service.write().await.clear_browser_sessions().unwrap();
    assert_eq!(
        call(
            &web,
            "",
            login,
            json!({"username":"root","password":"updated-password"})
        )
        .await["success"],
        false
    );
    assert!(!service
        .read()
        .await
        .is_root_session(browser["token"].as_str().unwrap(), true));
    assert!(service.read().await.is_root_session(&desktop_token, false));
}

#[tokio::test]
async fn legacy_project_and_debug_keys_follow_local_root_without_rotation() {
    let tmp = tempfile::tempdir().unwrap();
    let router = app(tmp.path()).await;
    let key = success(
        &router,
        "",
        "/mcpSettings/keys",
        json!({"name":"test","permissions":["strings"]}),
    )
    .await;
    let token = key["token"].as_str().unwrap();
    let path = format!("/mcpSettings/keys/{}", key["key"]["id"].as_str().unwrap());
    let list = json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
        "params":{"name":"debug_list_projects","arguments":{}}});
    assert_eq!(
        rpc(&router, token, list.clone()).await.1["error"]["code"],
        -32602
    );
    let patch =
        |scope: &'static str| request(&router, "", &path, "PATCH", json!({"permissions":[scope]}));
    for scope in ["project.debug", "project.query", "project.full"] {
        let bad = json!({"name":"invalid","permissions":[scope]});
        assert_eq!(
            call(&router, "", "/mcpSettings/keys", bad).await["code"],
            403
        );
        assert_eq!(patch(scope).await["code"], 403);
    }
    // Simulate old installations without issuing new keys or changing their enabled state.
    let db = Connection::open(tmp.path().join("data/app-store.db")).unwrap();
    for old in [
        json!(["project.query"]),
        json!(["project.full"]),
        json!(["project.query", "project.full", "project.debug"]),
        json!(["project.debug"]),
    ] {
        assert_eq!(
            db.execute(
                "UPDATE mcp_key SET permissions=?1 WHERE id=?2",
                params![old.to_string(), key["key"]["id"].as_str().unwrap()]
            )
            .unwrap(),
            1
        );
        let info = success(&router, "", "/mcpSettings/", Value::Null).await;
        assert_eq!(info["keys"][0]["permissions"], json!(["project"]));
        let (status, tools) = list_tools(&router, token).await;
        assert_eq!(status, 200);
        let tools = tools.as_array().unwrap();
        for name in [
            "project_environment_delete",
            "project_start",
            "debug_list_projects",
            "debug_start",
            "debug_wait_event",
            "debug_hot_swap",
        ] {
            assert!(
                tools.iter().any(|tool| tool["name"] == name),
                "{old} -> {name}"
            );
        }
    }
    drop(db);
    let mut invalid = list.clone();
    invalid["params"]["arguments"] = json!({"action":"start"});
    assert_eq!(
        rpc(&router, token, invalid).await.1["error"]["code"],
        -32602
    );
    let (status, reply) = rpc(&router, token, list.clone()).await;
    assert_eq!(status, 200);
    assert!(reply["result"]["structuredContent"].is_object(), "{reply}");
    assert!(reply.get("debugRequest").is_none());
    let forwarded = Request::builder()
        .method("POST")
        .uri("/mcp")
        .header("host", "127.0.0.1:1234")
        .header("x-forwarded-for", "192.168.1.2")
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(list.to_string()))
        .unwrap();
    let response = router.clone().oneshot(forwarded).await.unwrap();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    let denied: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(denied["error"]["code"], -32602);
    assert_eq!(patch("strings").await["success"], true);
    assert_eq!(patch("project.debug").await["success"], false);
    assert_eq!(rpc(&router, token, list).await.1["error"]["code"], -32602);
}

#[tokio::test]
async fn persisted_web_sessions_renew_and_logout_independently() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path().join("data");
    let web = tmp.path().join("web");
    std::fs::create_dir(&web).unwrap();
    std::fs::write(web.join("index.html"), "frontend").unwrap();
    let pass = "temporary-test";
    let open =
        || crate::standalone_router(web.clone(), data.clone(), Some(pass.into()), None).unwrap();
    let router = open();
    let login = "/accounts/login";
    let renew = "/accounts/renew";
    let session = "/accounts/session";
    let user = json!({"username":"root","password":pass});
    let before = sessions::now();
    let first = success(&router, "", login, user.clone()).await;
    let second = success(&router, "", login, user).await;
    let a = first["token"].as_str().unwrap();
    let b = second["token"].as_str().unwrap();
    assert!(a != b);
    let expiry = first["expiresAt"].as_i64().unwrap();
    assert!((before + sessions::TTL..=sessions::now() + sessions::TTL).contains(&expiry));
    assert_eq!(
        success(&router, a, renew, json!({})).await["expiresAt"],
        expiry
    );
    drop(router);
    let db = Connection::open(data.join("accounts.db")).unwrap();
    let digest = |token: &str| ring::digest::digest(&ring::digest::SHA256, token.as_bytes());
    let adjust = |token: &str, at: i64| {
        assert_eq!(
            db.execute(
                "UPDATE web_sessions SET expires_at=?1 WHERE digest=?2",
                params![at, digest(token).as_ref()]
            )
            .unwrap(),
            1
        )
    };
    adjust(a, sessions::now() + 60_000);
    let router = open();
    let t = sessions::now();
    let renewed = success(&router, a, renew, json!({})).await;
    assert!(renewed["token"] == a);
    assert!(renewed["expiresAt"].as_i64().unwrap() >= t + sessions::TTL);
    assert_eq!(
        success(&router, b, session, Value::Null).await["expiresAt"],
        second["expiresAt"]
    );
    drop(router);
    let router = open();
    assert_eq!(
        success(&router, a, session, Value::Null).await["expiresAt"],
        renewed["expiresAt"]
    );
    success(&router, a, "/accounts/logout", json!({})).await;
    drop(router);
    let router = open();
    assert_eq!(call(&router, a, renew, json!({})).await["code"], 401);
    assert_eq!(
        success(&router, b, session, Value::Null).await["id"],
        "root"
    );
    drop(router);
    adjust(b, sessions::now() - 1);
    let router = open();
    assert_eq!(call(&router, b, renew, json!({})).await["code"], 401);
    assert!(success(&router, b, session, Value::Null).await.is_null());
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM web_sessions", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn remote_root_can_manage_runner_and_storage_but_not_desktop_or_git_installations() {
    let dir = tempfile::tempdir().unwrap();
    let (service, _) = Accounts::open(dir.path(), true, || unreachable!()).unwrap();
    let desktop = crate::project_runner::routes(dir.path(), Key::new([7; 32]), true)
        .fallback(|| async { crate::ok(json!(true)) })
        .layer(axum::middleware::from_fn_with_state(service, gate));
    success(
        &desktop,
        "",
        "/accounts/change",
        json!({"action":"password","password":"sample-123"}),
    )
    .await;
    let (_listener, stop) = tokio::sync::watch::channel(());
    let web = desktop.layer(axum::Extension(Browser(stop)));
    let login = success(
        &web,
        "",
        "/accounts/login",
        json!({"username":"root","password":"sample-123"}),
    )
    .await;
    let token = login["token"].as_str().unwrap();
    assert!(login["features"].as_array().unwrap().contains(&json!(PROJECT)));
    assert_eq!(login["projectLevel"], "full");
    let list = success(&web, token, "/projectRunner/list", json!({})).await;
    assert!(list["grant"].is_null() && list["issues"].is_array());
    let root = dir.path().join("project");
    std::fs::create_dir(&root).unwrap();
    success(&web, token, "/projectRunner/browse", json!({"root":root})).await;
    let dirs = success(&web, token, "/projectRunner/directories", json!({})).await;
    success(
        &web,
        token,
        "/projectRunner/saveDirectory",
        json!({"revision":dirs["revision"],"root":root}),
    )
    .await;
    let env = "/projectRunner/environment";
    let storage = success(&web, token, env, json!({"action":"storage"})).await;
    let preview = success(&web, token, env, json!({"action":"previewStorage","path":dir.path()})).await;
    assert_eq!(preview["root"], storage["root"]);
    let saved = success(&web, token, env, json!({
        "action":"saveStorage","path":dir.path(),"revision":preview["revision"],"migrate":false
    })).await;
    assert_eq!(saved["root"], preview["target"]);
    assert_eq!(success(&web, token, env, json!({"action":"storage"})).await["root"], saved["root"]);
    assert_eq!(call(&web, token, env, json!({"action":"cancelStorage","id":"missing"})).await["code"], 400);
    assert_eq!(call(&web, token, env, json!({"action":"reveal"})).await["code"], 403);
    assert_eq!(call(&web, token, "/projectRunner/gitEnvironment", json!({"action":"add"})).await["code"], 403);
}

#[tokio::test]
async fn legacy_project_grants_are_root_only_scoped_and_revocable() {
    let tmp = tempfile::tempdir().unwrap();
    let router = app(tmp.path()).await;
    let change = "/accounts/change";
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
        json!({"action":"create","username":"guest","password":"sample-123"}),
    )
    .await;
    let id = tree["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|u| u["username"] == "guest")
        .unwrap()["id"]
        .clone();
    let session = success(&router, "", "/accounts/session", Value::Null).await;
    let token = session["token"].as_str().unwrap();
    let mut dirs = success(&router, token, "/projectRunner/directories", json!({})).await;
    let mut paths = vec![];
    for name in ["public", "private"] {
        let path = tmp.path().join(name);
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join("pom.xml"), "<project/>").unwrap();
        dirs = success(
            &router,
            token,
            "/projectRunner/saveDirectory",
            json!({"revision":dirs["revision"],"root":path}),
        )
        .await;
        paths.push(path.canonicalize().unwrap());
    }
    let assign = json!({"target":id,"grant":"query","previous":null});
    let save = "/projectRunner/savePermissions";
    for invalid in [
        json!({"target":id,"previous":null}),
        json!({"target":id,"grant":"admin","previous":null}),
        json!({"target":id,"grants":{},"previous":null}),
    ] {
        assert_eq!(call(&router, token, save, invalid).await["success"], false);
    }
    success(&router, token, save, assign.clone()).await;
    assert_eq!(
        call(&router, token, save, assign.clone()).await["success"],
        false
    );
    let guest = switch(&router, token, "guest").await;
    assert_eq!(success(&router, &guest, "/projectRunner/list", json!({})).await["roots"], json!([]));
    let mut scan = success(&router, &guest, "/projectRunner/startScan", json!({})).await;
    for _ in 0..200 {
        if scan["running"] != true {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        scan = success(&router, &guest, "/projectRunner/scanStatus", json!({"id":scan["id"]})).await;
    }
    paths.sort();
    assert_eq!(scan["running"], false);
    assert_eq!(scan["projects"], json!(paths));
    success(&router, &guest, "/projectRunner/addProjects", json!({"id":scan["id"],"projects":paths})).await;
    let list = success(&router, &guest, "/projectRunner/list", json!({})).await;
    assert_eq!(list["roots"], json!(paths));
    assert_eq!(list["grant"], "query");
    assert!(list.get("scanRoots").is_none());
    assert_eq!(call(&router, &guest, save, assign).await["code"], 403);
    for action in [
        "browse",
        "directories",
        "debug",
        "saveConfig",
        "editValues",
        "import",
        "scan",
        "permissions",
    ] {
        assert_eq!(
            call(
                &router,
                &guest,
                &format!("/projectRunner/{action}"),
                json!({"root":paths[0]})
            )
            .await["code"],
            403
        );
    }
    let root = switch(&router, &guest, "root").await;
    assert_eq!(success(&router, &root, "/projectRunner/list", json!({})).await["roots"], json!([]));
    success(
        &router,
        &root,
        save,
        json!({"target":id,"grant":null,"previous":"query"}),
    )
    .await;
    let guest = switch(&router, &root, "guest").await;
    assert_eq!(
        call(&router, &guest, "/projectRunner/list", json!({})).await["code"],
        403
    );
}

#[tokio::test]
async fn project_mcp_key_follows_the_owner_across_upgrade_downgrade_and_revoke() {
    let tmp = tempfile::tempdir().unwrap();
    let router = app(tmp.path()).await;
    let change = "/accounts/change";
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
        json!({"action":"create","username":"runner","password":"sample-123"}),
    )
    .await;
    let id = tree["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|u| u["username"] == "runner")
        .unwrap()["id"]
        .clone();
    success(
        &router,
        "",
        change,
        json!({"action":"grant","to":id,"feature":"mcp-settings"}),
    )
    .await;
    let save = "/projectRunner/savePermissions";
    success(
        &router,
        "",
        save,
        json!({"target":id,"grant":"query","previous":null}),
    )
    .await;
    let user = switch(&router, "", "runner").await;
    for action in [
        "scan",
        "browse",
        "directories",
        "pick",
        "saveDirectory",
        "deleteDirectory",
    ] {
        assert_eq!(
            call(
                &router,
                &user,
                &format!("/projectRunner/{action}"),
                json!({})
            )
            .await["code"],
            403
        );
    }
    let key = success(
        &router,
        &user,
        "/mcpSettings/keys",
        json!({"name":"runner","permissions":["project"]}),
    )
    .await;
    let token = key["token"].as_str().unwrap();
    let has =
        |tools: &Value, name: &str| tools.as_array().unwrap().iter().any(|t| t["name"] == name);
    let (_, tools) = list_tools(&router, token).await;
    assert!(has(&tools, "project_list") && !has(&tools, "project_start"));
    assert!(!has(&tools, "project_environment_list") && !has(&tools, "debug_start"));
    let root = switch(&router, &user, "root").await;
    success(
        &router,
        &root,
        save,
        json!({"target":id,"previous":"query","grant":"full"}),
    )
    .await;
    let user = switch(&router, &root, "runner").await;
    for action in ["saveDirectory", "deleteDirectory"] {
        assert_eq!(
            call(
                &router,
                &user,
                &format!("/projectRunner/{action}"),
                json!({})
            )
            .await["code"],
            403
        );
    }
    let root = switch(&router, &user, "root").await;
    let (_, tools) = list_tools(&router, token).await;
    assert!(has(&tools, "project_start") && has(&tools, "project_list"));
    assert!(has(&tools, "project_environment_delete"));
    let env = json!({"jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"project_environment_list","arguments":{}}});
    assert!(
        rpc(&router, token, env.clone()).await.1["result"]["structuredContent"]["tools"].is_array()
    );
    success(
        &router,
        &root,
        save,
        json!({"target":id,"previous":"full","grant":"query"}),
    )
    .await;
    let (_, tools) = list_tools(&router, token).await;
    assert!(has(&tools, "project_list") && !has(&tools, "project_start"));
    assert!(!has(&tools, "project_environment_delete"));
    assert_eq!(rpc(&router, token, env).await.1["error"]["code"], -32602);
    let (_,reply)=rpc(&router,token,json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"project_list","arguments":{}}})).await;
    assert_eq!(reply["result"]["structuredContent"]["grant"], "query");
    assert!(reply.get("projectRequest").is_none());
    success(
        &router,
        &root,
        save,
        json!({"target":id,"previous":"query","grant":null}),
    )
    .await;
    let (_, tools) = list_tools(&router, token).await;
    assert!(!has(&tools, "project_list"));

    // The existing key also follows grants from the unified account editor.
    let assigned = success(&router,&root,change,json!({"action":"assign","targets":[id],"items":[{"feature":"project-runner","level":"query"}]})).await;
    let direct = assigned["grants"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["feature"] == PROJECT)
        .unwrap();
    let role = success(&router,&root,change,json!({"action":"saveRole","name":"run","items":[{"feature":"project-runner","level":"full"}]})).await;
    let role_id = &role["roles"][0]["id"];
    success(
        &router,
        &root,
        change,
        json!({"action":"assign","targets":[id],"roleIds":[role_id]}),
    )
    .await;
    let (_, tools) = list_tools(&router, token).await;
    assert!(has(&tools, "project_start"));
    success(
        &router,
        &root,
        change,
        json!({"action":"deleteRole","id":role_id}),
    )
    .await;
    let (_, tools) = list_tools(&router, token).await;
    assert!(has(&tools, "project_list") && !has(&tools, "project_start"));
    success(
        &router,
        &root,
        change,
        json!({"action":"revoke","id":direct["id"]}),
    )
    .await;
    let (_, tools) = list_tools(&router, token).await;
    assert!(!has(&tools, "project_list"));
    let audit = success(
        &router,
        &root,
        "/projectRunner/permissions",
        json!({"target":""}),
    )
    .await;
    let grants = audit["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|event| {
            event["action"] == "runner.grant" && event["target"] == id && event["actor"] == "root"
        })
        .count();
    // Four legacy edits plus assign, role assignment, role deletion and revoke.
    assert_eq!(grants, 8);
}
