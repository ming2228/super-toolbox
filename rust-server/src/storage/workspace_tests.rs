use super::*;
use serde_json::json;

async fn request(store: &Storage, path: &str, body: Value) -> Value {
    let method = if body.is_null() { "GET" } else { "POST" };
    store
        .call(json!({"path":path,"method":method,"body":body,"query":{},
        "allowedPermissions":["strings"],"headers":{"x-super-toolbox-database":"1","x-super-toolbox-mcp-settings":"1"}}))
        .await
        .unwrap()["response"]
        .clone()
}
async fn ok(store: &Storage, path: &str, body: Value) -> Value {
    let packet = request(store, path, body).await;
    assert_eq!(packet["success"], true, "{}: {}", path, packet["message"]);
    packet["result"].clone()
}
async fn mysql(store: &Storage) -> Value {
    ok(store,"databaseManager/connections",json!({"name":"demo","host":"localhost","port":3306,"user":"demo",
        "password":"fixture-db","transport":{"ssh":{"auth":"password","host":"test","port":22,"user":"demo","fingerprint":"SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}},"sshSecret":"fixture-tunnel","settings":{"readOnly":true}})).await["id"].clone()
}
async fn check_login(store: &Storage, id: &Value) {
    let packet = store
        .call(json!({"op":"credentials","area":"databaseManager","id":id,"body":{},"headers":{}}))
        .await
        .unwrap();
    let login = &packet["response"]["result"];
    assert!(
        login["password"] == "fixture-db"
            && login["sshSecret"] == "fixture-tunnel"
            && login["settings"]["readOnly"] == true
    );
}
fn workspace(dir: &Path) -> Result<Storage, String> {
    Storage::start(dir.into(), false, Some(Key::new([17; 32])))
}
#[tokio::test]
async fn share_import_restart_and_background_mcp() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let original = tempfile::tempdir().unwrap();
    let old = Storage::open(original.path().into()).unwrap();
    ok(&old,"vault/set-key",json!({"key":"legacy-key","confirmKey":"legacy-key","idleTimeout":10,"idleUnit":"minutes","hint":"sample"})).await;
    let id = mysql(&old).await;
    let envelope = ok(
        &old,
        "dataShare/export",
        json!({"categories":["mysql"],"shareKey":"portable-key","confirmShareKey":"portable-key"}),
    )
    .await;
    drop(old);
    let store = workspace(dir).unwrap();
    assert!(!dir.join("app-store.before-user-keys.db").exists());
    for path in [
        "vault/status",
        "vault/unlock",
        "vault/lock",
        "vault/set-key",
    ] {
        let body = if path == "vault/status" {
            Value::Null
        } else {
            json!({})
        };
        assert_eq!(request(&store, path, body).await["code"], 404);
    }
    let token = ok(
        &store,
        "mcpSettings/keys",
        json!({"name":"fixture","permissions":["strings"]}),
    )
    .await["token"]
        .clone();
    drop(store);
    assert!(Storage::start(dir.into(), false, Some(Key::new([9; 32]))).is_err());
    let store = workspace(dir).unwrap();

    let result=store.call(json!({"op":"mcp","authorization":format!("Bearer {}",token.as_str().unwrap()),"body":{"jsonrpc":"2.0","method":"initialize","params":{},"id":1}})).await.unwrap();
    assert_eq!(result["response"]["success"], true);
    ok(
        &store,
        "dataShare/commit",
        json!({"envelope":envelope,"shareKey":"portable-key",
        "decisions":[{"kind":"mysql","sourceId":id,"action":"create"}]}),
    )
    .await;
    let saved = ok(&store, "databaseManager/connections", Value::Null).await;
    check_login(&store, &saved[0]["id"]).await;

    let local = &saved[0]["id"];
    assert_ne!(local, &id);
    let cache = rusqlite::Connection::open(dir.join("cache.db")).unwrap();
    for connection in [local, &id] {
        let key = json!(["mysql-ddl", connection, "fixture", "context"]).to_string();
        cache
            .execute("INSERT INTO cache_entry VALUES(?, '{}', 'json', 0)", [key])
            .unwrap();
    }
    for (action, expected) in [("create", false), ("skip", true), ("overwrite", true)] {
        let packet = store
            .call(json!({
                "path":"dataShare/commit","method":"POST","headers":{},
                "body":{"envelope":envelope,"shareKey":"portable-key",
                    "decisions":[{"kind":"mysql","sourceId":id,"action":action}]}
            }))
            .await
            .unwrap();
        assert_eq!(packet["response"]["success"], expected);
        assert!(packet["response"]["result"].is_null());
        if action == "overwrite" {
            assert_eq!(packet["overwritten"], json!([{"kind":"mysql","id":local}]));
        } else {
            assert!(packet.get("overwritten").is_none());
        }
        for connection in [local, &id] {
            let key = json!(["mysql-ddl", connection, "fixture", "context"]).to_string();
            let present: bool = cache
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM cache_entry WHERE id=?)",
                    [key],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(present, action != "overwrite" || connection != local);
        }
    }
    drop(cache);
    drop(store);
    check_login(&workspace(dir).unwrap(), &saved[0]["id"]).await;
}

#[tokio::test]
async fn unversioned_database_is_left_alone() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let db = rusqlite::Connection::open(dir.join("app-store.db")).unwrap();
    db.execute_batch("CREATE TABLE app_config(id TEXT,content TEXT); INSERT INTO app_config VALUES('user_key_enabled','1')").unwrap();
    assert!(workspace(dir).is_err());
    assert!(!dir.join("app-store.before-user-keys.db").exists());
    assert!(!db.table_exists(None, "cipher_store").unwrap());
    assert_eq!(
        db.query_row("SELECT count(*) FROM app_config", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
}

#[tokio::test]
async fn http_share_legacy_import_and_roundtrip() {
    // Synthetic archive produced by the last standalone Node exporter.
    let tmp = tempfile::tempdir().unwrap();
    let envelope: Value =
        serde_json::from_str(include_str!("../../tests/fixtures/http-legacy.ntshare")).unwrap();
    assert_eq!(envelope["innerVersion"], 2);
    assert!(!envelope.to_string().contains("fixture-http-secret"));

    let store = workspace(tmp.path()).unwrap();
    let mut body = json!({"envelope":envelope,"shareKey":"portable-key"});
    let preview = ok(&store, "dataShare/preview", body.clone()).await;
    let items = preview["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["kind"], "http");
    assert_eq!(items[0]["sourceId"], "workspace");
    assert_eq!(items[0]["conflict"], false);
    assert!(!preview.to_string().contains("fixture-http-secret"));
    assert_eq!(
        ok(&store, "httpClient/collections", Value::Null).await,
        json!([])
    );

    body["decisions"] = json!([{"kind":"http","sourceId":"workspace","action":"create"}]);
    ok(&store, "dataShare/commit", body).await;
    let collections = ok(&store, "httpClient/collections", Value::Null).await;
    assert_eq!(collections[0]["name"], "Node 合集");
    let id = collections[0]["id"].as_str().unwrap();
    let path = format!("httpClient/collections/{id}");
    let vars = ok(&store, &format!("{path}/vars"), Value::Null).await;
    assert_eq!(vars[0]["key"], "token");
    assert_eq!(vars[0]["value"], "fixture-http-secret");
    let tree = ok(&store, &format!("{path}/tree"), Value::Null).await;
    assert_eq!(tree["requests"][0]["name"], "orders");
    // The Rust send path stores JSON null for the redacted request snapshot.
    let result = store
        .call(json!({
            "op":"finish", "body":{"id":tree["requests"][0]["id"]},
            "output":{"collectionWrites":{},"envWrites":{},"result":{
                "status":200,"durationMs":1,"body":"fixture-http-secret",
                "actualRequest":{"method":"GET","url":"https://example.invalid/orders"}
            }}
        }))
        .await
        .unwrap();
    assert_eq!(result["response"]["success"], true);

    ok(
        &store,
        "httpClient/collections",
        json!({"name":"Rust 合集"}),
    )
    .await;
    let exported = ok(
        &store,
        "dataShare/export",
        json!({"categories":["http"],"shareKey":"portable-key","confirmShareKey":"portable-key"}),
    )
    .await;
    assert_eq!(exported["innerVersion"], 2);
    assert!(!exported.to_string().contains("fixture-http-secret"));
    let target = tempfile::tempdir().unwrap();
    let restored = workspace(target.path()).unwrap();
    ok(
        &restored,
        "dataShare/commit",
        json!({
            "envelope": exported, "shareKey":"portable-key",
            "decisions":[{"kind":"http","sourceId":"workspace","action":"create"}]
        }),
    )
    .await;
    let collections = ok(&restored, "httpClient/collections", Value::Null).await;
    let list = collections.as_array().unwrap();
    assert_eq!(list.len(), 2);
    assert!(list.iter().any(|item| item["name"] == "Rust 合集"));
    let id = list
        .iter()
        .find(|item| item["name"] == "Node 合集")
        .unwrap()["id"]
        .as_str()
        .unwrap();
    let path = format!("httpClient/collections/{id}");
    let vars = ok(&restored, &format!("{path}/vars"), Value::Null).await;
    assert_eq!(vars[0]["value"], "fixture-http-secret");
    let tree = ok(&restored, &format!("{path}/tree"), Value::Null).await;
    let order = &tree["requests"][0];
    assert_eq!(order["name"], "orders");
    let result = restored
        .call(json!({
            "path":"httpClient/logs/latest","method":"GET","query":{"requestId":order["id"]},
            "headers":{}
        }))
        .await
        .unwrap();
    assert_eq!(result["response"]["result"]["body"], "fixture-http-secret");
}
