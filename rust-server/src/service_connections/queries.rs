//! Desktop proxy ownership of retained remote console runs and exports.
use super::{
    destination, origin, to_bytes, Body, Client, Deserialize, Duration, Serialize, Value, OFFLINE,
};
use crate::guardian::Registration;
use axum::http::{request::Parts, Method};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex},
};
use tokio::sync::{watch, Semaphore, SemaphorePermit};

// Keep outstanding registrations through normal process exit as well as a
// crash. Dropping a window, router or request must not unregister a live run.
static RUNS: LazyLock<Mutex<HashMap<Target, Arc<Active>>>> = LazyLock::new(Default::default);
static SLOTS: Semaphore = Semaphore::const_new(32);

struct Active {
    _registration: Registration,
    _slot: SemaphorePermit<'static>,
    export_activity: Option<watch::Sender<()>>,
}

#[derive(Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
struct Target {
    base: String,
    account: String,
    connection: String,
    session: String,
    run: String,
    #[serde(default)]
    export: bool,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Input {
    session: String,
    run_id: String,
    action: String,
    managed: bool,
    retain_on_disconnect: bool,
}

pub(super) struct Query {
    target: Target,
    action: Action,
}

#[derive(PartialEq)]
enum Action {
    Submit,
    Release,
    Download,
}

// Cover abandoned WebViews too. The server expires idle exports after at most
// ten minutes. Drop the timer immediately on a normal download or cancel.
fn track_export(target: Target) -> watch::Sender<()> {
    let (tx, mut rx) = watch::channel(());
    tokio::spawn(async move {
        while let Ok(changed) = tokio::time::timeout(Duration::from_secs(660), rx.changed()).await {
            if changed.is_err() {
                return;
            }
        }
        RUNS.lock().unwrap().remove(&target);
    });
    tx
}

fn token(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn valid_id(s: &str) -> bool {
    (1..=128).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

pub(super) async fn inspect(
    parts: &Parts,
    base: &str,
    body: &mut Body,
) -> Result<Option<Query>, &'static str> {
    let Some((id, op)) = parts
        .uri
        .path()
        .strip_prefix("/databaseManager/connections/")
        .and_then(|p| p.split_once('/'))
    else {
        return Ok(None);
    };
    let submit = op == "query"
        || op
            .strip_prefix("query/results/")
            .is_some_and(|batch| token(batch.strip_suffix("/refresh").unwrap_or(batch)));
    if parts.method != Method::POST
        || (!submit && op != "query/control" && op != "export" && !op.starts_with("export/"))
        || !valid_id(id)
        || parts
            .headers
            .get("x-super-toolbox-database")
            .is_none_or(|v| v != "1")
    {
        return Ok(None);
    }
    let Some(account) = parts
        .headers
        .get("x-super-toolbox-account")
        .and_then(|v| v.to_str().ok())
        .filter(|v| !v.is_empty())
    else {
        return Ok(None);
    };
    if op == "export" || op.starts_with("export/") {
        let (run, action) = if op == "export" {
            (uuid::Uuid::new_v4().simple().to_string(), Some(Action::Submit))
        } else {
            let Some((job, operation)) = op.strip_prefix("export/").and_then(|s| s.split_once('/'))
            else {
                return Ok(None);
            };
            if !token(job) {
                return Ok(None);
            }
            let action = match operation {
                "cancel" => Some(Action::Release),
                "download" => Some(Action::Download),
                "progress" | "next" | "submit" => None,
                _ => return Ok(None),
            };
            (job.to_owned(), action)
        };
        let target = Target {
            base: base.to_owned(),
            account: account.to_owned(),
            connection: id.to_owned(),
            session: String::new(),
            run,
            export: true,
        };
        if action != Some(Action::Submit) {
            let runs = RUNS.lock().unwrap();
            let Some(active) = runs.get(&target) else {
                return Ok(None);
            };
            if let Some(activity) = &active.export_activity {
                activity.send_replace(());
            }
        }
        return Ok(action.map(|action| Query { target, action }));
    }
    // Same JSON limit as the database router. Skip SQL and replay data while
    // decoding and forward the original bytes, including any unknown fields.
    let bytes = to_bytes(std::mem::take(body), 32 * 1024 * 1024)
        .await
        .map_err(|_| "无法读取数据库请求")?;
    let input = serde_json::from_slice::<Input>(&bytes);
    *body = Body::from(bytes);
    let Ok(input) = input else { return Ok(None) };
    if !token(&input.session)
        || !token(&input.run_id)
        || (submit && !(input.managed && input.retain_on_disconnect))
        || (!submit && !matches!(input.action.as_str(), "ack" | "close"))
    {
        return Ok(None);
    }
    let target = Target {
        base: base.to_owned(),
        account: account.to_owned(),
        connection: id.to_owned(),
        session: input.session,
        run: input.run_id,
        export: false,
    };
    if !submit && !RUNS.lock().unwrap().contains_key(&target) {
        return Ok(None);
    }
    Ok(Some(Query {
        target,
        action: if submit { Action::Submit } else { Action::Release },
    }))
}

impl Query {
    // Run independently of the local HTTP caller, which can disappear as
    // soon as the WebView closes. Never hold a registry lock across I/O.
    pub(super) async fn forward(
        self,
        mut request: reqwest::RequestBuilder,
    ) -> Result<(reqwest::Response, Option<Vec<u8>>), &'static str> {
        let target = self.target;
        let submit = self.action == Action::Submit;
        if self.action == Action::Download {
            let remote = request.send().await.map_err(|_| OFFLINE)?;
            // The server transfers file ownership before sending these headers.
            // JSON errors leave the job registered for the client's cancel.
            if remote.status() == reqwest::StatusCode::OK
                && remote
                    .headers()
                    .get("content-type")
                    .is_some_and(|v| v == "application/octet-stream")
            {
                RUNS.lock().unwrap().remove(&target);
            }
            return Ok((remote, None));
        }
        let registration = if submit {
            const FAILED: &str = "无法向守护进程登记远程查询";
            let slot = SLOTS.try_acquire().map_err(|_| "远程查询任务过多")?;
            let value = serde_json::to_value(&target).map_err(|_| FAILED)?;
            let guard = Arc::new(Active {
                _registration: Registration::remote_async(value)
                    .await
                    .map_err(|_| FAILED)?,
                _slot: slot,
                export_activity: target.export.then(|| track_export(target.clone())),
            });
            let mut runs = RUNS.lock().unwrap();
            if runs.contains_key(&target) {
                return Err("远程查询已登记");
            }
            runs.insert(target.clone(), guard.clone());
            request = request.header("x-node-tools-app-query", "1");
            if target.export {
                request = request.header("x-node-tools-export-id", &target.run);
            }
            Some(guard)
        } else {
            RUNS.lock().unwrap().get(&target).cloned()
        };
        let receipt = read_receipt(request, submit, &target).await;
        let success = receipt.as_ref().is_ok_and(|(_, _, ok)| *ok);
        if submit && receipt.is_err() {
            // A transport failure can happen after the server accepted the run.
            close(&target).await;
        }
        if submit != success {
            let mut runs = RUNS.lock().unwrap();
            if let Some(guard) = registration.as_ref() {
                if runs.get(&target).is_some_and(|r| Arc::ptr_eq(r, guard)) {
                    runs.remove(&target);
                }
            }
        }
        receipt.map(|(remote, bytes, _)| (remote, Some(bytes)))
    }
}

// Only submit and ack/close return tiny receipts. Never buffer status results.
async fn read_receipt(
    request: reqwest::RequestBuilder,
    submit: bool,
    target: &Target,
) -> Result<(reqwest::Response, Vec<u8>, bool), &'static str> {
    let request = if target.export && !submit {
        // Cancellation waits for the export stream to drain.
        request
    } else {
        request.timeout(Duration::from_secs(8))
    };
    let mut remote = request.send().await.map_err(|_| OFFLINE)?;
    let mut bytes = Vec::new();
    while let Some(chunk) = remote.chunk().await.map_err(|_| OFFLINE)? {
        if bytes.len() + chunk.len() > 64 * 1024 {
            return Err("远程查询响应过大");
        }
        bytes.extend_from_slice(&chunk);
    }
    let ok = remote.status().is_success()
        && serde_json::from_slice::<Value>(&bytes).is_ok_and(|v| {
            v["success"] == true
                && (!submit
                    || (v["result"]["retained"] == true
                        && (!target.export || v["result"]["jobId"] == target.run)))
        });
    Ok((remote, bytes, ok))
}

pub(crate) async fn close_orphan(value: Value) {
    if let Ok(target) = serde_json::from_value::<Target>(value) {
        close(&target).await;
    }
}

async fn close(target: &Target) {
    if origin(&target.base).as_ref() != Ok(&target.base)
        || !valid_id(&target.connection)
        || (!target.export && !token(&target.session))
        || !token(&target.run)
        || target.account.is_empty()
    {
        return;
    }
    let (operation, body) = if target.export {
        (format!("export/{}/cancel", target.run), serde_json::json!({}))
    } else {
        ("query/control".to_owned(), serde_json::json!({
            "session": target.session, "runId": target.run, "action": "close"
        }))
    };
    let path = format!("/databaseManager/connections/{}/{operation}", target.connection);
    let Ok(uri) = path.parse() else { return };
    let Some(url) = destination(&target.base, &uri) else {
        return;
    };
    let Ok(client) = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(8))
        .build()
    else {
        return;
    };
    let _ = client
        .post(url)
        .header("x-node-tools-account", &target.account)
        .header("x-node-tools-database", "1")
        .json(&body)
        .send()
        .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        extract::Path,
        http::{HeaderMap, Request},
        routing::post,
        Json, Router,
    };
    use serde_json::json;

    #[tokio::test]
    async fn export_proxy_registers_before_start_and_releases_on_cancel_or_streaming_download() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let start = async |headers: HeaderMap, Json(body): Json<Value>| {
            assert_eq!(headers.get_all("x-node-tools-app-query").iter().count(), 1);
            assert_eq!(headers["x-node-tools-app-query"], "1");
            assert_eq!(headers.get_all("x-node-tools-export-id").iter().count(), 1);
            let job = headers["x-node-tools-export-id"].to_str().unwrap();
            assert!(token(job));
            assert_ne!(job, "a".repeat(32));
            assert!(RUNS.lock().unwrap().keys().any(|t| t.export && t.run == job));
            crate::ok(json!({"jobId":job, "retained":body["retain"]}))
        };
        let cancel = move |headers: HeaderMap, Path(job): Path<String>, Json(body): Json<Value>| {
            let tx = tx.clone();
            async move {
                assert_eq!(headers["x-node-tools-database"], "1");
                assert_eq!(headers["x-node-tools-account"], "account");
                assert!(!headers.contains_key("x-node-tools-app-query"));
                assert!(!headers.contains_key("x-node-tools-export-id"));
                assert_eq!(body, json!({}));
                tx.send(job).unwrap();
                crate::ok(Value::Null)
            }
        };
        let download = async || {
            ([("content-type", "application/octet-stream")], vec![42u8; 128 * 1024])
        };
        let app = Router::new()
            .route("/databaseManager/connections/42/export", post(start))
            .route("/databaseManager/connections/42/export/{job}/cancel", post(cancel))
            .route("/databaseManager/connections/42/export/{job}/download", post(download));
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let store = super::super::Connections::new(dir.path());
        let req = |path: &str, body: Value| {
            Request::post(format!("/databaseManager/connections/42/export{path}"))
                .header("x-super-toolbox-account", "account")
                .header("x-super-toolbox-database", "1")
                .header("content-type", "application/json")
                .header("x-super-toolbox-app-query", "0")
                .header("x-super-toolbox-export-id", "a".repeat(32))
                .body(Body::from(body.to_string())).unwrap()
        };
        for action in ["cancel", "download", "unretained"] {
            let start = store
                .proxy(req("", json!({"retain":action != "unretained"})), &base)
                .await
                .unwrap();
            let bytes = to_bytes(start.into_body(), 1024).await.unwrap();
            let response: Value = serde_json::from_slice(&bytes).unwrap();
            let job = response["result"]["jobId"].as_str().unwrap();
            let active = || {
                RUNS.lock().unwrap().keys().find(|t| t.base == base && t.run == job).cloned()
            };
            if action == "unretained" {
                assert!(active().is_none());
                continue;
            }
            let target = active().unwrap();
            if action == "cancel" {
                close_orphan(serde_json::to_value(target).unwrap()).await;
                assert_eq!(rx.try_recv().unwrap(), job);
            }
            let result = store
                .proxy(req(&format!("/{job}/{action}"), json!({})), &base)
                .await
                .unwrap();
            assert!(active().is_none());
            if action == "download" {
                let bytes = to_bytes(result.into_body(), 128 * 1024).await.unwrap();
                assert_eq!(bytes.len(), 128 * 1024);
            } else {
                assert_eq!(rx.try_recv().unwrap(), job);
            }
        }
        task.abort();
    }

    #[tokio::test]
    async fn only_explicit_managed_queries_are_tagged() {
        let session = "a".repeat(32);
        let run = "b".repeat(32);
        let batch = "c".repeat(32);
        for (op, managed, retain, expected) in [
            ("query".to_string(), true, true, true),
            (format!("query/results/{batch}/refresh"), true, true, true),
            ("query".to_string(), false, true, false),
            ("query".to_string(), true, false, false),
            ("query/control".to_string(), true, true, false),
            ("query/results/../x".to_string(), true, true, false),
        ] {
            let text = json!({
                "session": session, "runId": run, "sql": "SELECT 1",
                "managed": managed, "retainOnDisconnect": retain, "action": "status"
            })
            .to_string();
            let (parts, mut body) =
                Request::post(format!("/databaseManager/connections/share-1/{op}"))
                    .header("x-super-toolbox-account", "account")
                    .header("x-super-toolbox-database", "1")
                    .body(Body::from(text.clone()))
                    .unwrap()
                    .into_parts();
            let query = inspect(&parts, "https://example.org", &mut body)
                .await
                .unwrap();
            assert_eq!(query.is_some(), expected);
            assert_eq!(to_bytes(body, 1024).await.unwrap(), text);
        }
    }

    #[tokio::test]
    async fn orphan_cleanup_only_posts_close_to_the_registered_service() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let app = Router::new().route(
            "/databaseManager/connections/42/query/control",
            post(
                move |headers: HeaderMap, Json(body): Json<Value>| async move {
                    tx.send((headers, body)).unwrap();
                },
            ),
        );
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut target = json!({
            "base": url, "connection": "42", "account": "account",
            "session": "a".repeat(32), "run": "b".repeat(32),
            "action": "stop", "url": "https://example.org"
        });
        close_orphan(target.clone()).await;
        let (headers, body) = rx.try_recv().unwrap();
        assert_eq!(headers["x-node-tools-account"], "account");
        assert_eq!(headers["x-node-tools-database"], "1");
        assert_eq!(
            body,
            json!({"action":"close", "session":target["session"], "runId":target["run"]})
        );
        target["connection"] = json!("evil/../42");
        close_orphan(target).await;
        assert!(rx.try_recv().is_err());
        task.abort();
    }
}
