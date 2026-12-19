use super::*;

const CHANGE: &str = "/accounts/change";
const MYSQL: &str = "/databaseManager/connections";
const REDIS: &str = "/redis/connections";
const COS: &str = "/tencentCos/connections";
const PASSWORD: &str = "sample-123";

async fn create(router: &Router, token: &str, name: &str) -> Value {
    let snapshot = success(
        router,
        token,
        CHANGE,
        json!({"action":"create","username":name,"password":PASSWORD}),
    )
    .await;
    snapshot["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|u| u["username"] == name)
        .unwrap()["id"]
        .clone()
}

async fn grant(router: &Router, root: &str, target: &Value) {
    success(router,root,CHANGE,json!({"action":"assign","targets":[target],"items":[
        {"feature":"database-manager","delegate":false},{"feature":"redis","delegate":false},{"feature":"tencent-cos","delegate":false}
    ]})).await;
}

fn share(kind: &str, id: &Value, to: &Value, delegate: bool) -> Value {
    json!({"action":"shareResource","kind":kind,"to":to,"resourceId":id,"delegate":delegate})
}

#[tokio::test]
async fn desktop_shared_connections_and_private_sql() {
    let tmp = tempfile::tempdir().unwrap();
    let router = app(tmp.path()).await;
    success(
        &router,
        "",
        CHANGE,
        json!({"action":"password","password":PASSWORD}),
    )
    .await;
    let alice = create(&router, "", "alice").await;
    grant(&router, "", &alice).await;
    assert_eq!(
        call(
            &router,
            "",
            CHANGE,
            share("mysql", &json!("missing"), &alice, true)
        )
        .await["success"],
        false
    );
    for (kind, path, profile) in [
        (
            "mysql",
            MYSQL,
            json!({"name":"mysql","host":"localhost","user":"root","port":3306,"password":"private-value"}),
        ),
        (
            "redis",
            REDIS,
            json!({"name":"redis","host":"localhost","port":6379,"password":"private-value"}),
        ),
        (
            "cos",
            COS,
            json!({"name":"cos","secretId":"sampleid","secretKey":"private-value"}),
        ),
    ] {
        let row = success(&router, "", path, profile).await;
        success(&router, "", CHANGE, share(kind, &row["id"], &alice, false)).await;
    }
    let a = switch(&router, "", "alice").await;
    for path in [MYSQL, REDIS, COS] {
        let list = success(&router, &a, path, Value::Null).await;
        assert_eq!(list.as_array().unwrap().len(), 1);
        let row = &list[0];
        assert_eq!(row["sharedBy"], "root");
        assert_eq!(row["canDelegate"], false);
        assert!(!row.to_string().contains("private-value"));
        let id = row["id"].as_str().unwrap();
        assert!(id.starts_with("share-"));
        if path == MYSQL {
            let consoles = "/databaseManager/query-consoles";
            success(
                &router,
                &a,
                consoles,
                json!({"connectionId":id,"database":"example","sql":"select 123"}),
            )
            .await;
            assert_eq!(
                success(&router, &a, consoles, Value::Null).await[0]["sql"],
                "select 123"
            );
            assert_eq!(
                call(
                    &router,
                    &a,
                    &format!("{MYSQL}/{id}/query"),
                    json!({"sql":123})
                )
                .await["message"],
                "SQL 长度无效"
            );
        }
        let deleted = if path == REDIS {
            call(&router, &a, &format!("{path}/{id}/delete"), json!({})).await
        } else {
            request(&router, &a, &format!("{path}/{id}"), "DELETE", Value::Null).await
        };
        assert_eq!(deleted["success"], false);
    }
}

async fn login(router: &Router, name: &str) -> String {
    success(
        router,
        "",
        "/accounts/login",
        json!({"username":name,"password":PASSWORD}),
    )
    .await["token"]
        .as_str()
        .unwrap()
        .into()
}

#[tokio::test]
async fn standalone_reshare_resolves_offline_owner_and_revokes() {
    let tmp = tempfile::tempdir().unwrap();
    let web = tmp.path().join("web");
    std::fs::create_dir(&web).unwrap();
    std::fs::write(web.join("index.html"), "frontend").unwrap();
    let open = || {
        crate::standalone_router(
            web.clone(),
            tmp.path().join("data"),
            Some(PASSWORD.into()),
            None,
        )
        .unwrap()
    };
    let router = open();
    let r = login(&router, "root").await;
    let alice = create(&router, &r, "alice").await;
    grant(&router, &r, &alice).await;
    let a = login(&router, "alice").await;
    let bob = create(&router, &a, "bob").await;
    grant(&router, &r, &bob).await;
    let b = login(&router, "bob").await;
    let cid = create(&router, &b, "child").await;
    grant(&router, &r, &cid).await;
    let cos = success(
        &router,
        &a,
        COS,
        json!({"name":"private","secretId":"sampleid","secretKey":"private-value"}),
    )
    .await;
    assert_eq!(success(&router, &r, COS, Value::Null).await, json!([]));
    assert_eq!(
        call(&router, &r, CHANGE, share("cos", &cos["id"], &bob, true)).await["success"],
        false
    );
    let grant = success(&router, &a, CHANGE, share("cos", &cos["id"], &bob, true)).await["shares"]
        [0]["id"]
        .clone();
    let inherited = success(&router, &b, COS, Value::Null).await;
    success(
        &router,
        &b,
        CHANGE,
        share("cos", &inherited[0]["id"], &cid, false),
    )
    .await;
    drop(router);
    let router = open();
    let child = login(&router, "child").await;
    let row = success(&router, &child, COS, Value::Null).await;
    assert_eq!(row[0]["sharedBy"], "bob");
    let url = json!({"connectionId":row[0]["id"],"Region":"ap-test","Bucket":"demo-123","Key":"sample.txt","Sign":true});
    let signed = success(&router, &child, "/tencentCos/url", url.clone()).await;
    assert!(signed["Url"].as_str().unwrap().contains("q-signature="));
    assert!(!signed.to_string().contains("private-value"));
    let a = login(&router, "alice").await;
    let update = request(
        &router,
        &a,
        &format!("{COS}/{}", cos["id"].as_str().unwrap()),
        "PUT",
        json!({"name":"renamed","secretId":"sampleid","secretKey":"other-value"}),
    )
    .await;
    assert_eq!(update["success"], true);
    assert_eq!(
        success(&router, &child, COS, Value::Null).await[0]["name"],
        "renamed"
    );
    success(
        &router,
        &a,
        CHANGE,
        json!({"action":"revokeShare","id":grant}),
    )
    .await;
    assert_eq!(success(&router, &child, COS, Value::Null).await, json!([]));
    assert_eq!(
        call(&router, &child, "/tencentCos/url", url).await["success"],
        false
    );
}

#[tokio::test]
#[ignore = "requires redis-server and a local socket"]
async fn redis_share_uses_selected_db_and_rechecks_cached_connections() {
    let tmp = tempfile::tempdir().unwrap();
    let host = "127.0.0.1";
    let port = std::net::TcpListener::bind((host, 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let password = uuid::Uuid::new_v4().to_string();
    std::fs::write(
        tmp.path().join("test.conf"),
        format!("bind {host}\nport {port}\nrequirepass {password}\nsave \"\"\nappendonly no\n"),
    )
    .unwrap();
    let mut server = tokio::process::Command::new("redis-server")
        .arg("test.conf")
        .current_dir(tmp.path())
        .kill_on_drop(true)
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let router = app(tmp.path()).await;
    success(
        &router,
        "",
        CHANGE,
        json!({"action":"password","password":PASSWORD}),
    )
    .await;
    let alice = create(&router, "", "alice").await;
    grant(&router, "", &alice).await;
    assert!(server.try_wait().unwrap().is_none());
    let redis = success(
        &router,
        "",
        REDIS,
        json!({"name":"fixture","host":host,"port":port,"password":password}),
    )
    .await;
    let snapshot = success(
        &router,
        "",
        CHANGE,
        share("redis", &redis["id"], &alice, false),
    )
    .await;
    let a = switch(&router, "", "alice").await;
    let rows = success(&router, &a, "/redis/config/status", Value::Null).await;
    let id = rows["connections"][0]["id"].as_str().unwrap();
    let batch=success(&router,&a,"/redis/batch",json!({"targets":[{"connectionId":id,"db":3}],"deletes":[],"writes":[{"type":"string","key":"demo","value":"ok"}]})).await;
    assert_eq!(batch["results"][0]["written"], json!(["demo"]));
    let scan = format!("{REDIS}/{id}::db:3/keys/scan-tree");
    for _ in 0..2 {
        let result = success(&router, &a, &scan, json!({"pageSize":20})).await;
        assert_eq!(result["nodes"][0]["key"], "demo");
    }
    let r = switch(&router, &a, "root").await;
    success(
        &router,
        &r,
        CHANGE,
        json!({"action":"revokeShare","id":snapshot["shares"][0]["id"]}),
    )
    .await;
    let a = switch(&router, &r, "alice").await;
    assert_eq!(call(&router, &a, &scan, json!({})).await["success"], false);
    server.kill().await.unwrap();
}

#[tokio::test]
async fn standalone_role_and_direct_batch_shares_merge_and_revoke() {
    let tmp = tempfile::tempdir().unwrap();
    let web = tmp.path().join("web");
    std::fs::create_dir(&web).unwrap();
    std::fs::write(web.join("index.html"), "frontend").unwrap();
    let router =
        crate::standalone_router(web, tmp.path().join("data"), Some(PASSWORD.into()), None)
            .unwrap();
    let root = login(&router, "root").await;
    let alice = create(&router, &root, "alice").await;
    let a = login(&router, "alice").await;
    let redis = success(
        &router,
        &root,
        REDIS,
        json!({"name":"cache","host":"localhost","port":6379,"password":"private-value"}),
    )
    .await;
    let cos = success(
        &router,
        &root,
        COS,
        json!({"name":"bucket","secretId":"sampleid","secretKey":"private-value"}),
    )
    .await;
    let saved = success(
        &router,
        &root,
        CHANGE,
        json!({
            "action":"saveRole","name":"ops",
            "items":[{"feature":"redis","delegate":false},{"feature":"tencent-cos","delegate":false}],
            "changes":[{"kind":"redis","resourceId":redis["id"],"delegate":false}]
        }),
    )
    .await;
    let role = &saved["roles"][0]["id"];
    assert!(role.is_string());
    assert_eq!(saved["shares"][0]["roleId"], *role);
    assert_eq!(saved["shares"][0]["roleName"], "ops");
    assert_eq!(saved["shares"][0]["to"], "");
    assert_eq!(call(&router, &a, REDIS, Value::Null).await["code"], 403);
    success(
        &router,
        &root,
        CHANGE,
        json!({"action":"assign","targets":[alice],"roleIds":[role]}),
    )
    .await;
    let inherited = success(&router, &a, REDIS, Value::Null).await;
    let id = &inherited[0]["id"];
    assert!(id.as_str().unwrap().starts_with("share-"));
    assert_eq!(inherited[0]["canDelegate"], false);

    let direct = json!({"kind":"redis","resourceId":redis["id"],"to":alice,"delegate":true});
    let bucket = json!({"kind":"cos","resourceId":cos["id"],"roleId":role,"delegate":false});
    let failed = call(
        &router,
        &root,
        CHANGE,
        json!({"action":"batchShares","changes":[
            direct, bucket, {"kind":"redis","resourceId":"missing","to":alice,"delegate":false}
        ]}),
    )
    .await;
    assert_eq!(failed["success"], false);
    let tree = success(&router, &root, "/accounts/tree", Value::Null).await;
    assert_eq!(tree["shares"], saved["shares"]);
    assert_eq!(success(&router, &a, COS, Value::Null).await, json!([]));

    success(
        &router,
        &root,
        CHANGE,
        json!({"action":"batchShares","changes":[direct,bucket]}),
    )
    .await;
    let merged = success(&router, &a, REDIS, Value::Null).await;
    assert_eq!(merged.as_array().unwrap().len(), 1);
    assert_eq!(merged[0]["id"], *id);
    assert_eq!(merged[0]["canDelegate"], true);
    let tree = success(&router, &a, "/accounts/tree", Value::Null).await;
    let sources: Vec<_> = tree["shares"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["resourceId"] == *id)
        .collect();
    assert_eq!(sources.len(), 2);
    assert!(sources.iter().any(|s| s["roleId"] == *role));
    assert!(sources.iter().any(|s| s["roleId"].is_null()));

    success(
        &router,
        &root,
        CHANGE,
        json!({"action":"batchShares","changes":[
            {"kind":"redis","resourceId":redis["id"],"to":alice,"delegate":null}
        ]}),
    )
    .await;
    let remaining = success(&router, &a, REDIS, Value::Null).await;
    assert_eq!(remaining[0]["id"], *id);
    assert_eq!(remaining[0]["canDelegate"], false);
    success(
        &router,
        &root,
        CHANGE,
        json!({"action":"batchShares","changes":[
            {"kind":"redis","resourceId":redis["id"],"roleId":role,"delegate":null}
        ]}),
    )
    .await;
    assert_eq!(success(&router, &a, REDIS, Value::Null).await, json!([]));
    let untouched = success(&router, &a, COS, Value::Null).await;
    assert_eq!(untouched[0]["name"], "bucket");
    assert!(!untouched.to_string().contains("private-value"));
}

#[tokio::test]
async fn http_collab_rejects_forged_owner_and_grants() {
    let tmp = tempfile::tempdir().unwrap();
    let router = app(tmp.path()).await;
    for action in ["diff", "submit"] {
        let body = json!({"owner":"another","actor":"another","action":action,
            "httpAccess":[{"owner":"another","editor":true,"resourceId":"c:test"}],
            "publicData":{"owner":"another"}});
        let res = call(&router, "", "/httpClient/collab", body).await;
        assert_eq!(res["success"], false);
        assert!(
            res.to_string().contains("没有该用户的 HTTP 共享权限"),
            "{res}"
        );
    }
}

#[tokio::test]
async fn standalone_http_publish_share_unpublish_and_revoke() {
    const COLLECTIONS: &str = "/httpClient/collections";
    const COLLAB: &str = "/httpClient/collab";
    let tmp = tempfile::tempdir().unwrap();
    let web = tmp.path().join("web");
    std::fs::create_dir(&web).unwrap();
    std::fs::write(web.join("index.html"), "frontend").unwrap();
    let router =
        crate::standalone_router(web, tmp.path().join("data"), Some(PASSWORD.into()), None)
            .unwrap();
    let root = login(&router, "root").await;
    let alice = create(&router, &root, "alice").await;
    let a = login(&router, "alice").await;
    assert_eq!(
        call(&router, &a, COLLECTIONS, Value::Null).await["code"],
        403
    );
    let grant = json!({"action":"assign","targets":[alice],"items":[
        {"feature":"http-client","delegate":false}
    ]});
    success(&router, &root, CHANGE, grant).await;
    let col = success(&router, &root, COLLECTIONS, json!({"name":"example"})).await;
    let id = col["id"].as_str().unwrap();
    let draft = json!({"collectionId":id,"name":"orders","method":"GET","url":"https://example.invalid/orders"});
    let req = success(&router, &root, "/httpClient/requests", draft).await;
    let diff = success(
        &router,
        &root,
        COLLAB,
        json!({"action":"diff","collectionId":id}),
    )
    .await;
    let keys: Vec<_> = diff["changes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| &c["key"])
        .collect();
    assert!(!keys.is_empty());
    success(
        &router,
        &root,
        COLLAB,
        json!({"action":"publish","collectionId":id,"keys":keys,"version":0}),
    )
    .await;
    let snapshot = success(
        &router,
        &root,
        CHANGE,
        share("http", &json!(format!("c:{id}")), &alice, false),
    )
    .await;
    let shared = success(&router, &a, COLLECTIONS, Value::Null).await;
    let virtual_id = shared[0]["id"].as_str().unwrap();
    assert_ne!(id, virtual_id);
    let path = format!("{COLLECTIONS}/{virtual_id}/tree");
    let tree = success(&router, &a, &path, Value::Null).await;
    assert_eq!(tree["requests"][0]["name"], "orders");
    let read = json!({"action":"diff","owner":"root","collectionId":virtual_id});
    let diff = success(&router, &a, COLLAB, read.clone()).await;
    assert_eq!(diff["changes"], json!([]));
    let shared_request = format!(
        "/httpClient/requests/{}",
        tree["requests"][0]["id"].as_str().unwrap()
    );
    let edit = request(
        &router,
        &a,
        &shared_request,
        "PUT",
        json!({"name":"local orders"}),
    )
    .await;
    assert_eq!(edit["success"], true, "{edit}");
    let diff = success(&router, &a, COLLAB, read.clone()).await;
    let change = &diff["changes"][0];
    assert_eq!(change["after"], "local orders");
    let submit = json!({"action":"submit","owner":"root","collectionId":virtual_id,
        "title":"Proposed rename","version":diff["version"],"keys":[change["key"]]});
    let proposal = success(&router, &a, COLLAB, submit).await;
    assert!(proposal["id"].is_string(), "{proposal}");
    let original = format!("/httpClient/requests/{}", req["id"].as_str().unwrap());
    assert_eq!(
        success(&router, &root, &original, Value::Null).await["name"],
        "orders"
    );
    let removed = request(&router, &root, &original, "DELETE", Value::Null).await;
    assert_eq!(removed["success"], true, "{removed}");
    let tree = success(&router, &a, &path, Value::Null).await;
    assert_eq!(tree["requests"], json!([]));
    assert_eq!(
        call(&router, &a, &shared_request, Value::Null).await["success"],
        false
    );
    success(
        &router,
        &root,
        CHANGE,
        json!({"action":"revokeShare","id":snapshot["shares"][0]["id"]}),
    )
    .await;
    assert_eq!(call(&router, &a, COLLAB, read).await["success"], false);
    assert_eq!(
        success(&router, &a, COLLECTIONS, Value::Null).await,
        json!([])
    );
}

#[tokio::test]
async fn http_role_reshare_downgrades_live_and_scopes_cached_rows() {
    const COLLECTIONS: &str = "/httpClient/collections";
    const REQUESTS: &str = "/httpClient/requests";
    const COLLAB: &str = "/httpClient/collab";
    let tmp = tempfile::tempdir().unwrap();
    let web = tmp.path().join("web");
    std::fs::create_dir(&web).unwrap();
    std::fs::write(web.join("index.html"), "frontend").unwrap();
    let router =
        crate::standalone_router(web, tmp.path().join("data"), Some(PASSWORD.into()), None)
            .unwrap();
    let root = login(&router, "root").await;
    let alice = create(&router, &root, "alice").await;
    let a = login(&router, "alice").await;
    let bob = create(&router, &a, "bob").await;
    let b = login(&router, "bob").await;
    let grant = json!({"action":"assign","targets":[alice,bob],"items":[
        {"feature":"http-client","delegate":true}
    ]});
    success(&router, &root, CHANGE, grant).await;

    let col = success(&router, &root, COLLECTIONS, json!({"name":"team"})).await;
    let cid = col["id"].as_str().unwrap();
    let draft = |name: &str| {
        json!({"collectionId":cid,"name":name,"method":"GET",
        "url":format!("https://example.invalid/{name}")})
    };
    let allowed = success(&router, &root, REQUESTS, draft("allowed")).await;
    success(&router, &root, REQUESTS, draft("restricted")).await;
    let diff = success(
        &router,
        &root,
        COLLAB,
        json!({"action":"diff","collectionId":cid}),
    )
    .await;
    let keys: Vec<_> = diff["changes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| &c["key"])
        .collect();
    let publish = json!({"action":"publish","collectionId":cid,"keys":keys,"version":0});
    success(&router, &root, COLLAB, publish).await;

    // Alice has independent usage and editor grants. Bob retains access to
    // just one request when the editor grant behind his role goes away.
    let collection = format!("c:{cid}");
    let request_id = format!("r:{}", allowed["id"].as_str().unwrap());
    let shares = json!({"action":"batchShares","changes":[
        {"kind":"http","resourceId":collection,"to":alice,"delegate":true},
        {"kind":"httpEditor","resourceId":collection,"to":alice,"delegate":true},
        {"kind":"http","resourceId":request_id,"to":bob,"delegate":false}
    ]});
    success(&router, &root, CHANGE, shares).await;
    let resources = success(&router, &a, COLLAB, json!({"action":"resources"})).await;
    let handles = resources["resources"].as_array().unwrap();
    let handle =
        |editor: bool| handles.iter().find(|r| r["editor"] == editor).unwrap()["id"].clone();
    let usage = handle(false);
    let editor = handle(true);
    let role = |id: &Value| {
        json!({"action":"saveRole","name":"team editors",
        "items":[{"feature":"http-client","delegate":false}],
        "changes":[{"kind":"httpEditor","resourceId":id,"delegate":true}]})
    };
    assert_eq!(
        call(&router, &a, CHANGE, role(&usage)).await["success"],
        false
    );
    let saved = success(&router, &a, CHANGE, role(&editor)).await;
    let role_id = &saved["roles"][0]["id"];
    success(
        &router,
        &a,
        CHANGE,
        json!({"action":"assign","targets":[bob],"roleIds":[role_id]}),
    )
    .await;
    let list = success(&router, &b, COLLECTIONS, Value::Null).await;
    assert_eq!(list.as_array().unwrap().len(), 1);
    let vid = list[0]["id"].as_str().unwrap();
    assert_eq!(list[0]["editor"], true);
    let path = format!("{COLLECTIONS}/{vid}/tree");
    let before = success(&router, &b, &path, Value::Null).await;
    let restricted = before["requests"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["name"] == "restricted")
        .unwrap();
    let url = format!("{REQUESTS}/{}", restricted["id"].as_str().unwrap());
    assert_eq!(
        success(&router, &b, &url, Value::Null).await["name"],
        "restricted"
    );
    assert_eq!(
        success(&router, &a, COLLECTIONS, Value::Null).await[0]["editor"],
        true
    );

    let revoke = json!({"action":"batchShares","changes":[
        {"kind":"httpEditor","resourceId":collection,"to":alice,"delegate":null}
    ]});
    success(&router, &root, CHANGE, revoke).await;
    let after = success(&router, &b, &path, Value::Null).await;
    assert_eq!(after["requests"].as_array().unwrap().len(), 1);
    assert_eq!(after["requests"][0]["name"], "allowed");
    assert_eq!(after["requests"][0]["editor"], false);
    assert_eq!(call(&router, &b, &url, Value::Null).await["success"], false);
    let grants = success(&router, &b, COLLAB, json!({"action":"resources"})).await;
    assert_eq!(grants["resources"], json!([]));
    let remaining = success(&router, &a, COLLECTIONS, Value::Null).await;
    assert_eq!(remaining[0]["editor"], false);
    for id in [&usage, &editor] {
        let escalate = json!({"action":"batchShares","changes":[
            {"kind":"httpEditor","resourceId":id,"roleId":role_id,"delegate":true}
        ]});
        assert_eq!(call(&router, &a, CHANGE, escalate).await["success"], false);
    }

    let forged = json!({"collectionId":vid,"name":"forged","actor":"root","editor":true,
        "op":"httpPublic","httpAccess":[{"id":editor,"owner":"root","resourceId":collection,"editor":true}],
        "publicData":{"modes":{(collection.as_str()):"edit"}},
        "httpStatus":{"root":{"collections":{(cid):{"modes":{(collection.as_str()):"edit"}}}}}});
    for token in [&a, &b] {
        assert_eq!(
            call(&router, token, REQUESTS, forged.clone()).await["success"],
            false
        );
    }
    let mut spoof = forged;
    spoof["owner"] = json!("root");
    spoof["action"] = json!("diff");
    let diff = success(&router, &b, COLLAB, spoof).await;
    assert!(!diff.to_string().contains("restricted"));
}
