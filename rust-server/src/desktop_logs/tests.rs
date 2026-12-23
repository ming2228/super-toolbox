use super::*;
use std::{fs, time::Duration};
use tokio::{
    sync::Semaphore,
    time::{sleep, timeout},
};

fn fixture(text: &str) -> (tempfile::TempDir, Arc<Source>) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    #[cfg(unix)]
    let root = &root.canonicalize().unwrap();
    fs::write(root.join("a.log"), text).unwrap();
    fs::write(root.join("b.txt"), "hit B").unwrap();
    let source = Source::open(root.into(), true, hash(b"local/root/"), root.join("cache")).unwrap();
    (dir, Arc::new(source))
}

fn search() -> Value {
    json!({"method":"search","job":Uuid::new_v4().to_string(),"fileIds":[0,1],"query":{"text":"hit"}})
}

async fn finish(source: &Source, request: &Value) -> Result<Value> {
    timeout(Duration::from_secs(10), async {
        loop {
            let status = source.status(&json!({"method":"status","job":request["job"]}))?;
            if status["done"] == true {
                assert_eq!(status["percent"], 100);
                return Ok(status["value"].clone());
            }
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn background_search_pages_cache_and_locate() {
    let (_dir, source) = fixture("\u{feff}HIT 1\r\nhit 2\n2026-11-24 11:30\nhit 4");
    let scans = Arc::new(Semaphore::new(1));
    let first = search();
    source.clone().start(first.clone(), scans.clone()).unwrap();
    // Observe publication without sending any status or rows requests.
    timeout(Duration::from_secs(10), async {
        while source.search.lock().unwrap().is_none() {
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    let result = finish(&source, &first).await.unwrap();
    assert_eq!(result["total"], 4);
    assert_eq!(result["cachedFiles"], 0);
    let page = json!({"job":first["job"],"offset":1,"limit":2});
    assert_eq!(
        source.rows(&page).unwrap(),
        json!([
            {"fileId":0,"number":2,"text":"hit 2"},{"fileId":0,"number":4,"text":"hit 4"}
        ])
    );
    let locate = json!({"method":"locate","job":Uuid::new_v4().to_string(),"fileIds":[0,1],"input":"2026-11-24 11:31"});
    source.clone().start(locate.clone(), scans.clone()).unwrap();
    let located = finish(&source, &locate).await.unwrap();
    assert_eq!(located[0]["number"], 3);
    assert_eq!(located[0]["distance"], 60000);
    assert_eq!(
        source
            .rows(&json!({"job":first["job"],"offset":2,"limit":5}))
            .unwrap()[1],
        json!({"fileId":1,"number":1,"text":"hit B"})
    );

    let next = search();
    source.clone().start(next.clone(), scans).unwrap();
    assert_eq!(finish(&source, &next).await.unwrap()["cachedFiles"], 2);
    assert!(source.rows(&page).is_err());
    let keep = source.cache.join("other.json");
    fs::write(&keep, "{}").unwrap();
    assert_eq!(source.clear_cache().unwrap(), 2);
    assert!(keep.exists());
    fs::write(source.root.join("a.log"), "changed").unwrap();
    assert!(source
        .rows(&json!({"job":next["job"],"offset":0,"limit":1}))
        .unwrap_err()
        .contains("变动"));
}

#[tokio::test]
async fn cancel_queued_search() {
    let (_dir, source) = fixture("hit");
    let scans = Arc::new(Semaphore::new(0));
    let request = search();
    source
        .clone()
        .start(request.clone(), scans.clone())
        .unwrap();
    source
        .status(&json!({"method":"cancel","job":request["job"]}))
        .unwrap();
    scans.add_permits(1);
    assert_eq!(finish(&source, &request).await.unwrap_err(), "已停止");
    assert!(source.search.lock().unwrap().is_none());
    assert!(!source.cache.exists());
}

#[test]
fn preview_seeks_and_splits_at_utf8_boundary() {
    let long = format!("{}😀尾", "x".repeat(8191));
    let (_dir, source) = fixture(&format!("{}{long}", "short\r\n".repeat(500)));
    let preview = |body| source.preview(&body).unwrap();
    assert_eq!(preview(json!({"method":"total","fileId":0})), 501);
    let page = preview(json!({"method":"block","fileId":0,"block":2}));
    assert_eq!(page["lines"][0]["segment"], json!({"index":0,"count":2}));
    let last = preview(json!({"method":"segment","fileId":0,"number":501,"segment":1}));
    assert_eq!(last["text"], "尾");
    assert_eq!(last["from"], 8193);
    assert_eq!(last["whole"], long);
}

#[tokio::test]
async fn source_requires_owner_and_current_id() {
    let (dir, mut source) = fixture("hit");
    let logs = Logs::new(dir.path());
    let connections = Connections::new(dir.path());
    let (accounts, _) =
        crate::accounts::Accounts::open(dir.path(), true, || unreachable!()).unwrap();
    let request = |id: &str| {
        axum::http::Request::post("/")
            .extension(accounts.clone())
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                json!({"method":"total","source":id,"fileId":0}).to_string(),
            ))
            .unwrap()
    };
    *logs.current.lock().unwrap() = Some(source.clone());
    assert_eq!(
        logs.handle(request(&source.id), &connections)
            .await
            .unwrap(),
        1
    );
    assert!(logs.handle(request("stale"), &connections).await.is_err());
    logs.current.lock().unwrap().take();
    Arc::get_mut(&mut source).unwrap().owner = "another-session".into();
    *logs.current.lock().unwrap() = Some(source.clone());
    assert!(logs
        .handle(request(&source.id), &connections)
        .await
        .is_err());
}
