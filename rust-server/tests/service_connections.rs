use axum::{
    extract::Request,
    middleware::{self, Next},
    Router,
};
use super_toolbox_server::{router, standalone_router_with_web, Desktop};
use serde_json::{json, Value};
use tokio::{net::TcpListener, task::JoinHandle};
use uuid::Uuid;

struct Service {
    origin: String,
    desktop_token: String,
    server: JoinHandle<()>,
    _profile: tempfile::TempDir,
}

impl Drop for Service {
    fn drop(&mut self) {
        self.server.abort();
    }
}

enum Mode {
    Desktop,
    DesktopUi,
    Remote(&'static str),
}

async fn start(mode: Mode) -> Service {
    assert!(super_toolbox_server::config_env::var_os("IMPORT_SQLITE").is_none());
    let profile = tempfile::tempdir().unwrap();
    let data = profile.path().join("data");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = listener.local_addr().unwrap().to_string();
    let desktop_token = Uuid::new_v4().to_string();
    let app: Router = if let Mode::Remote(password) = mode {
        standalone_router_with_web(
            profile.path().join("missing-web"),
            data,
            Some(password.into()),
            None,
            false,
        )
        .unwrap()
        .layer(middleware::from_fn(|req: Request, next: Next| async move {
            // Inspect the actual upstream request before standalone auth runs.
            for key in ["x-node-tools-desktop", "x-node-tools-service", "cookie"] {
                assert!(!req.headers().contains_key(key), "leaked {key}");
            }
            next.run(req).await
        }))
    } else {
        let web = if matches!(mode, Mode::DesktopUi) {
            "../app-client/dist".into()
        } else {
            let web = profile.path().join("web");
            std::fs::create_dir(&web).unwrap();
            std::fs::write(web.join("index.html"), "fixture").unwrap();
            web
        };
        router(
            web,
            data,
            Some(Desktop {
                host: host.clone(),
                token: desktop_token.clone(),
                media: Uuid::new_v4().to_string(),
                download_dir: Some(profile.path().join("downloads")),
            }),
        )
        .unwrap()
    };
    Service {
        origin: format!("http://{host}"),
        desktop_token,
        server: tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }),
        _profile: profile,
    }
}

#[tokio::test]
async fn expired_download_returns_terminal_code_for_poll_and_cancel() {
    let local = start(Mode::Desktop).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let url = format!("{}/batchDownload/jobs/{}", local.origin, Uuid::new_v4());
    for request in [
        client.get(&url),
        client.post(format!("{url}/cancel")).json(&json!({})),
    ] {
        let response: Value = request
            .header("x-node-tools-desktop", &local.desktop_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(response["success"], false, "{response}");
        assert_eq!(response["code"], 404, "{response}");
    }
}

#[tokio::test]
async fn desktop_proxy_requires_desktop_auth_and_isolates_sessions() {
    let local = start(Mode::Desktop).await;
    let remote = start(Mode::Remote("remote-123")).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let connections = format!("{}/serviceConnections", local.origin);
    let desktop = "x-node-tools-desktop";
    let service = "x-node-tools-service";
    let account = "x-node-tools-account";
    let saved: Value = client
        .post(&connections)
        .header(desktop, &local.desktop_token)
        .json(&json!({"name":"Remote","url":remote.origin}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(saved["success"], true, "{saved}");
    let id = saved["result"]["id"].as_str().unwrap();
    let session = format!("{}/accounts/session", local.origin);
    for path in [&connections, &session] {
        let response = client.get(path).header(service, id).send().await.unwrap();
        assert_eq!(response.status(), 403);
    }
    let login: Value = client
        .post(format!("{}/accounts/login", local.origin))
        .header(desktop, &local.desktop_token)
        .header(service, id)
        .header("cookie", "local=private")
        .json(&json!({"username":"root","password":"remote-123"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = login["result"]["token"].as_str().unwrap();
    assert!(!token.is_empty());
    let get = || client.get(&session).header(desktop, &local.desktop_token);
    let anonymous: Value = get()
        .header(service, id)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(anonymous["success"], true);
    assert!(anonymous["result"].is_null());
    let authenticated: Value = get()
        .header(service, id)
        .header(account, token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(authenticated["result"]["id"], "root");
    assert_eq!(authenticated["result"]["hasPassword"], true);
    let history = format!("{}/appDownloads", local.origin);
    // An export larger than Axum's default multipart limit must still save locally.
    let payload = vec![0x41; 3 * 1024 * 1024];
    let file = reqwest::multipart::Part::bytes(payload.clone()).file_name("remote.txt");
    let saved: Value = client
        .post(format!("{history}/save"))
        .header(desktop, &local.desktop_token)
        .header(service, id)
        .header(account, token)
        .multipart(reqwest::multipart::Form::new().part("file", file))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(saved["success"], true, "{saved}");
    assert!(std::fs::read(local._profile.path().join("downloads/remote.txt")).unwrap() == payload);
    let records = || client.get(&history).header(desktop, &local.desktop_token);
    let own: Value = records()
        .header(service, id)
        .header(account, token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(own["result"]["records"].as_array().unwrap().len(), 1);
    let local_records: Value = records().send().await.unwrap().json().await.unwrap();
    assert_eq!(local_records["result"]["records"], json!([]));
    let unchanged: Value = get().send().await.unwrap().json().await.unwrap();
    assert_eq!(unchanged["result"]["id"], "root");
    assert_eq!(unchanged["result"]["hasPassword"], false);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires a built frontend, local sockets, Playwright and Chrome"]
async fn service_connections_ui() {
    let local = start(Mode::DesktopUi).await;
    let first = start(Mode::Remote("first-123")).await;
    let second = start(Mode::Remote("second-123")).await;
    let status = tokio::process::Command::new("node")
        .arg("tests/service-connections.mjs")
        .env("TEST_ORIGIN", &local.origin)
        .env("TEST_DESKTOP_TOKEN", &local.desktop_token)
        .env("TEST_FIRST", &first.origin)
        .env("TEST_SECOND", &second.origin)
        .status()
        .await
        .unwrap();
    assert!(status.success());
}

#[tokio::test]
async fn desktop_connects_to_another_apps_web_listener() {
    let local = start(Mode::Desktop).await;
    let other = start(Mode::Desktop).await;
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .unwrap();
    let request = |app: &Service, method: reqwest::Method, path: &str| {
        client
            .request(method, format!("{}{path}", app.origin))
            .header("x-node-tools-desktop", &app.desktop_token)
    };
    let change: Value = request(&other, reqwest::Method::POST, "/accounts/change")
        .json(&json!({"action":"password","password":"remote-123"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(change["success"], true);
    let settings: Value = request(&other, reqwest::Method::PUT, "/serverSettings")
        .header("x-node-tools-server-settings", "1")
        .json(&json!({"webEnabled":true}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let url = settings["result"]["addresses"][0].as_str().unwrap();
    let saved: Value = request(&local, reqwest::Method::POST, "/serviceConnections")
        .json(&json!({"name":"Other app","url":url}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id = saved["result"]["id"].as_str().unwrap();
    let login: Value = request(&local, reqwest::Method::POST, "/accounts/login")
        .header("x-node-tools-service", id)
        .json(&json!({"username":"root","password":"remote-123"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = login["result"]["token"].as_str().unwrap();
    let remote: Value = request(&local, reqwest::Method::GET, "/serverSettings")
        .header("x-node-tools-service", id)
        .header("x-node-tools-account", token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(remote["result"]["webEnabled"], true);
    let local_info: Value = request(&local, reqwest::Method::GET, "/serverSettings")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(local_info["result"]["webEnabled"], false);
}
