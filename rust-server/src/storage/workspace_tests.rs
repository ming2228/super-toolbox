use super::*;
use serde_json::json;

async fn request(store: &Storage, path: &str, body: Value) -> Value {
    let method = if body.is_null() { "GET" } else { "POST" };
    store
        .call(json!({"path":path,"method":method,"body":body,"query":{},
        "allowedPermissions":["strings"],"headers":{"x-node-tools-database":"1","x-node-tools-mcp-settings":"1"}}))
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
