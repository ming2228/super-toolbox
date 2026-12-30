use super::*;
use crate::storage::{Key, Worker, WorkerKind, WORKER_STACK};
use tokio::sync::mpsc;

fn request(action: &str, body: Value) -> Value {
    json!({"method":"POST","path":format!("dataShare/{action}"),"headers":{},"query":{},"body":body})
}

#[test]
fn backup_v1_matches_js_in_both_directions() {
    std::thread::Builder::new()
        .stack_size(WORKER_STACK)
        .spawn(compare)
        .unwrap()
        .join()
        .unwrap();
}

fn compare() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let _guard = rt.enter();
    let dir = tempfile::tempdir().unwrap();
    let (tx, _rx) = mpsc::channel(32);
    let mut worker = Worker::new(
        dir.path(),
        tx.downgrade(),
        false,
        Some(Key::new([17; 32])),
        WorkerKind::Primary,
    )
    .unwrap();
    let db = &worker.host.db;
    let encrypted = Crypto::default()
        .call("encrypt", "test-secret".into(), "11".repeat(32))
        .unwrap();
    db.execute_batch(r#"INSERT INTO json_edit(id,name,update_at,json_text) VALUES('j','草稿',1,'{broken');
      INSERT INTO sql_project(id,update_at,name,dialect,source,schema_json) VALUES('s',1,'SQL','mysql','custom','{"tables":[]}');
      INSERT INTO sql_snippet(id,project_id,name,content,sort_order,update_at) VALUES('q','s','query','SELECT 1',1,1);"#).unwrap();
    db.execute("INSERT INTO redis_account(id,update_at,name,host,port,key_delimiter,password_enc,username_enc) VALUES('r',1,'cache','localhost',6379,':',?1,?1)",[&encrypted]).unwrap();
    db.execute("INSERT INTO cos_account(id,update_at,name,secret_id_enc,secret_key_enc) VALUES('c',1,'objects',?1,?1)",[&encrypted]).unwrap();
    db.execute(r#"INSERT INTO mysql_conn(id,update_at,name,host,port,user,password_enc,transport_json,ssh_secret_enc,settings_json)
      VALUES('m',1,'db','localhost',3306,'root',?1,'{"ssh":{"auth":"password"}}',?1,'{"readOnly":true}')"#,[&encrypted]).unwrap();
    let key = "😀😀😀";
    let export = request(
        "export",
        json!({"categories":["mysql","cos","redis","sql","json"],"shareKey":key,"confirmShareKey":key}),
    );
    let native = dispatch(&worker.host, &export).unwrap().unwrap();
    assert!(!native.to_string().contains("test-secret"));
    assert!(worker.context.is_none());
    worker.context = Some(worker.host.context().unwrap());
    let legacy = worker.dispatch(&export, &mut false).unwrap();
    let crypto = Crypto::default();
    let open = |packet: &Value| {
        let cipher = packet["response"]["result"]["ciphertext"].as_str().unwrap();
        let plain = crypto
            .call("decrypt", cipher.to_owned(), key.to_owned())
            .unwrap();
        let mut inner: Value = serde_json::from_str(&plain).unwrap();
        assert_eq!(inner["exportedAt"].as_str().unwrap().len(), 24);
        inner.as_object_mut().unwrap().remove("exportedAt");
        inner
    };
    assert_eq!(open(&native), open(&legacy));
    let preview = |packet: &Value| {
        request(
            "preview",
            json!({"shareKey":key,"envelope":packet["response"]["result"]}),
        )
    };
    let old = worker.dispatch(&preview(&native), &mut false).unwrap();
    let mut from_old = preview(&legacy);
    from_old["body"]["envelope"]["format"] = "node-tools-share".into();
    let new = dispatch(&worker.host, &from_old).unwrap().unwrap();
    assert_eq!(new, old);
    assert_eq!(
        new["response"]["result"]["items"].as_array().unwrap().len(),
        5
    );
    assert!(!new.to_string().contains("test-secret") && !new.to_string().contains("{broken"));
    from_old["body"]["shareKey"] = "incorrect".into();
    assert_eq!(
        dispatch(&worker.host, &from_old).unwrap().unwrap()["response"]["code"],
        400
    );
    let mut unsupported = export.clone();
    unsupported["body"]["categories"] = json!(["http"]);
    assert!(dispatch(&worker.host, &unsupported).is_none());
    unsupported["body"]["categories"] = json!(["json"]);
    let envelope = worker.dispatch(&unsupported, &mut false).unwrap()["response"]["result"].clone();
    let commit = request(
        "commit",
        json!({"shareKey":key,"envelope":envelope,
        "decisions":[{"kind":"json","sourceId":"j","action":"rename","suffix":" 副本 "}]}),
    );
    assert_eq!(
        dispatch(&worker.host, &commit).unwrap().unwrap()["response"]["code"],
        200
    );
    let raw: String = db
        .query_row(
            "SELECT json_text FROM json_edit WHERE name='草稿-副本' AND id!='j'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(raw, "{broken");
    db.execute_batch("UPDATE json_edit SET name='草稿',json_text=id;")
        .unwrap();
    let mut overwrite = commit;
    overwrite["body"]["decisions"][0] = json!({"kind":"json","sourceId":"j","action":"overwrite"});
    assert!(dispatch(&worker.host, &overwrite).is_none());
    let response = worker.dispatch(&overwrite, &mut false).unwrap();
    assert_eq!(response["response"]["code"], 400);
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM json_edit WHERE json_text=id",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        2
    );
}

#[test]
fn backup_json_rolls_back_the_entire_batch() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE json_edit(id TEXT PRIMARY KEY,update_at INTEGER,name TEXT UNIQUE,json_text TEXT,large TEXT);
        CREATE TABLE json_edit_upload(id TEXT);
        INSERT INTO json_edit VALUES('1',0,'original','old',NULL);
        CREATE TRIGGER reject BEFORE INSERT ON json_edit BEGIN SELECT RAISE(ABORT,'fixture'); END;").unwrap();
    let inner = json!({"jsonEdit":[{"id":"a","name":"original","jsonText":"new"},{"id":"b","name":"other","jsonText":"other"}],
        "sqlProjects":[],"mysql":[],"redis":[],"cos":[]});
    let choices = json!([{"kind":"json","sourceId":"a","action":"overwrite"},{"kind":"json","sourceId":"b","action":"create"}]);
    let tx = db.unchecked_transaction().unwrap();
    let plan = plan_json(&tx, &inner, choices.as_array().unwrap()).unwrap();
    assert!(apply_json(&tx, plan).is_err());
    drop(tx);
    assert_eq!(
        db.query_row("SELECT json_text FROM json_edit WHERE id='1'", [], |r| {
            r.get::<_, String>(0)
        })
        .unwrap(),
        "old"
    );
}
