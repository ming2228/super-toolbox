// The authenticated workspace queue serializes both native and compatibility
// requests. Decide which path owns a request *before* any Redis traffic.
mod accounts;
pub(super) mod deletion;
mod list;
mod overview;
mod selection;
use super::super::{crypto::Crypto, perf, Worker, WorkerKind};
use super::{Clients, MultiplexedConnection};
use rusqlite::OptionalExtension;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[derive(Debug)]
struct Failure(u16, String);
impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self(500, message)
    }
}
fn missing() -> Failure {
    Failure(404, "Key 不存在".into())
}
type Outcome<T> = Result<T, Failure>;

#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq)]
struct Target<'a> {
    id: &'a str,
    db: Option<u64>,
}
fn local(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())
}
fn db_index(n: u64) -> Option<u64> {
    (n <= 9_007_199_254_740_991).then_some(n)
}

fn scope(id: &str) -> Option<Target<'_>> {
    let (id, db) = match id.split_once("::db:") {
        Some((id, db)) if local(db) => (id, Some(db_index(db.parse().ok()?)?)),
        None => (id, None),
        _ => return None,
    };
    local(id).then_some(Target { id, db })
}

// Keep encrypted columns out of public listings, even temporarily.
fn profile(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let mut profile = json!({
        "id":row.get::<_,String>("id")?,"name":row.get::<_,String>("name")?,
        "host":row.get::<_,String>("host")?,"port":row.get::<_,i64>("port")?,
        "db":row.get::<_,i64>("db")?,"tls":row.get::<_,i64>("tls")?==1,
        "updateAt":row.get::<_,i64>("update_at")?
    });
    if let Some(delimiter) = row.get::<_, Option<String>>("key_delimiter")? {
        profile["keyDelimiter"] = Value::String(delimiter);
    }
    Ok(profile)
}

fn profiles(db: &rusqlite::Connection) -> rusqlite::Result<Vec<Value>> {
    let mut stmt = db.prepare_cached(
        "SELECT id,name,host,port,db,tls,update_at,key_delimiter FROM redis_account ORDER BY name",
    )?;
    let rows = stmt.query_map([], profile)?;
    rows.collect()
}

// Workers are opened only after workspace key verification. Shared resources
// always go through the original grant and credential resolver.
fn credentials(
    db: &rusqlite::Connection,
    crypto: &Crypto,
    material: &str,
    id: &str,
) -> Outcome<Value> {
    let started = perf::timer();
    let row=db.query_row(
        "SELECT id,name,host,port,db,tls,update_at,key_delimiter,username_enc,password_enc FROM redis_account WHERE id=?",
        [id],
        |row|Ok((profile(row)?,row.get::<_,String>("username_enc")?,row.get::<_,String>("password_enc")?))
    ).optional();
    perf::sql(started);
    let (mut cfg, user, pass) = row
        .map_err(|e| e.to_string())?
        .ok_or_else(|| Failure(404, "连接不存在".into()))?;
    cfg.as_object_mut().unwrap().remove("updateAt");
    for (key, encrypted) in [("username", user), ("password", pass)] {
        let plain = crypto.call("decrypt", encrypted, material.to_owned())?;
        cfg[key] = Value::String(plain);
    }
    Ok(cfg)
}

struct Client<'a> {
    conn: MultiplexedConnection,
    timer: &'a Clients,
}
impl<'a> Client<'a> {
    fn open(timer: &'a Clients, cfg: &Value, db: Option<u64>) -> Outcome<Self> {
        let mut cfg = cfg.clone();
        if let Some(db) = db {
            cfg["db"] = json!(db);
        }
        for auth in ["username", "password"] {
            if cfg[auth] == "" {
                cfg[auth] = Value::Null;
            }
        }
        let conn = timer.timed(Clients::connect(&cfg))?;
        let client = Self { conn, timer };
        client.run("ping", vec![])?;
        Ok(client)
    }
    fn run(&self, cmd: &str, args: Vec<String>) -> Outcome<Value> {
        Ok(self
            .timer
            .timed(Clients::execute(self.conn.clone(), cmd, args))?)
    }
    fn key(&self, cmd: &str, key: &str) -> Outcome<Value> {
        self.run(cmd, vec![key.into()])
    }
    fn expire(&self, key: &str, seconds: i64) -> Outcome<()> {
        self.run("expire", vec![key.into(), seconds.to_string()])?;
        Ok(())
    }
    fn ttl(&self, key: &str, body: &Value) -> Outcome<()> {
        if let Some(seconds) = ttl(body) {
            if seconds > 0 {
                self.expire(key, seconds)?;
            } else {
                self.key("persist", key)?;
            }
        }
        Ok(())
    }
}

fn ttl(b: &Value) -> Option<i64> {
    b["ttl"]
        .as_f64()
        .map(|n| n.floor().clamp(0., i32::MAX as f64) as i64)
}
fn number(v: &Value) -> Option<String> {
    let n = v.as_f64()?;
    if n == 0. {
        return Some("0".into());
    }
    ((1e-6..1e21).contains(&n.abs())).then(|| n.to_string())
}
fn valid_value(kind: &str, v: &Value, batch: bool) -> bool {
    if !batch && v.is_null() {
        return matches!(kind, "string" | "list" | "set" | "hash" | "zset");
    }
    match kind {
        "string" => v.is_string(),
        "list" | "set" => v
            .as_array()
            .is_some_and(|a| (!batch || !a.is_empty()) && a.iter().all(Value::is_string)),
        "hash" => v
            .as_object()
            .is_some_and(|a| (!batch || !a.is_empty()) && a.values().all(Value::is_string)),
        "zset" => v.as_array().is_some_and(|a| {
            (!batch || !a.is_empty())
                && a.iter()
                    .all(|item| item["member"].is_string() && number(&item["score"]).is_some())
        }),
        _ => false,
    }
}
fn single_supported(action: &str, b: &Value) -> bool {
    let Some(key) = b["key"].as_str() else {
        return false;
    };
    if b.get("ttl").is_some() && !b["ttl"].is_number() {
        return false;
    }
    match action {
        "keys" => b["type"]
            .as_str()
            .is_some_and(|kind| valid_value(kind, &b["value"], false)),
        "keys/update" => {
            b["value"].is_null()
                || b["value"].is_string()
                || ["list", "hash", "zset"]
                    .iter()
                    .any(|kind| valid_value(kind, &b["value"], false))
        }
        "keys/delete" => true,
        "keys/ttl" => !trim_key(key).is_empty(),
        "keys/hash/field" => b["field"].is_string() && b["value"].is_string(),
        "keys/hash/field/delete" => b["field"].is_string(),
        "keys/list/item" => b["value"].is_string(),
        "keys/list/item/delete" => match b.get("index") {
            None => b["value"].is_string(),
            Some(index) => {
                index.as_u64().and_then(db_index).is_some()
                    && b.get("value").is_none_or(Value::is_string)
            }
        },
        "keys/set/member" | "keys/set/member/delete" | "keys/zset/member/delete" => {
            b["member"].is_string()
        }
        "keys/zset/member" => b["member"].is_string() && number(&b["score"]).is_some(),
        _ => false,
    }
}
fn collection(c: &Client, key: &str, kind: &str, v: &Value, placeholder: bool) -> Outcome<()> {
    let mut args = vec![key.into()];
    match kind {
        "hash" => {
            if let Some(fields) = v.as_object() {
                for (field, value) in fields {
                    args.push(field.clone());
                    args.push(value.as_str().unwrap().into());
                }
            }
            if args.len() == 1 && placeholder {
                args.extend(["_placeholder".into(), "".into()]);
            }
            if args.len() > 1 {
                c.run("hset", args)?;
            }
        }
        "set" | "list" => {
            if let Some(items) = v.as_array() {
                args.extend(items.iter().map(|item| item.as_str().unwrap().to_owned()));
            }
            if args.len() == 1 && placeholder {
                args.push(if kind == "set" {
                    "_placeholder".into()
                } else {
                    String::new()
                });
            }
            if args.len() > 1 {
                c.run(if kind == "set" { "sadd" } else { "rpush" }, args)?;
            }
        }
        "zset" => {
            let items = v.as_array().map(Vec::as_slice).unwrap_or_default();
            for item in items {
                c.run(
                    "zadd",
                    vec![
                        key.into(),
                        number(&item["score"]).unwrap(),
                        item["member"].as_str().unwrap().into(),
                    ],
                )?;
            }
            if items.is_empty() && placeholder {
                c.run("zadd", vec![key.into(), "0".into(), "_placeholder".into()])?;
            }
        }
        _ => return Err(format!("不支持的数据类型: {kind}").into()),
    }
    Ok(())
}
fn single(c: &Client, action: &str, b: &Value) -> Outcome<Value> {
    let field = |name: &str| b[name].as_str().unwrap_or_default();
    let key = field("key");
    if action == "keys/delete" {
        if c.key("del", key)? == 0 {
            return Err(missing());
        }
    } else if action == "keys/ttl"
        || (action == "keys/update" && b["value"].is_null() && ttl(b).is_some())
    {
        if c.key("exists", key)? == 0 {
            return Err(missing());
        }
        c.ttl(key, b)?;
    } else if matches!(action, "keys" | "keys/update") {
        let create = action == "keys";
        let actual;
        let kind = if create {
            if c.key("exists", key)? != 0 {
                return Err("Key 已存在".to_owned().into());
            }
            field("type")
        } else {
            actual = c.key("type", key)?;
            let kind = actual.as_str().unwrap_or_default();
            if kind == "none" {
                return Err(missing());
            }
            if b.get("encoding").is_none()
                && !matches!(kind, "string" | "list" | "set" | "hash" | "zset")
            {
                return Err(format!("不支持的数据类型: {kind}").into());
            }
            if (b.get("encoding").is_some() && kind != "string")
                || !valid_value(kind, &b["value"], false)
            {
                return Err("Key 类型已变更，请刷新后重试".to_owned().into());
            }
            kind
        };
        if kind == "string" {
            let mut args = vec![
                key.into(),
                field("value").into(),
                if create { "NX".into() } else { "XX".into() },
            ];
            match ttl(b) {
                Some(n) if n > 0 => args.extend(["EX".into(), n.to_string()]),
                None if !create => args.push("KEEPTTL".into()),
                _ => {}
            }
            if c.run(
                if b["encoding"] == "binary" {
                    "setHex"
                } else {
                    "set"
                },
                args,
            )?
            .is_null()
            {
                return Err(if create {
                    "Key 已存在".to_owned().into()
                } else {
                    missing()
                });
            }
        } else {
            if !create {
                c.key("del", key)?;
            }
            collection(c, key, kind, &b["value"], create)?;
            c.ttl(key, b)?;
        }
    } else {
        let expected = action.split('/').nth(1).unwrap();
        let kind = c.key("type", key)?;
        if kind == "none" {
            return Err(missing());
        }
        if kind != expected {
            return Err(format!("Key 类型不是 {expected}").into());
        }
        let mut args = vec![key.into()];
        let cmd = match action {
            "keys/hash/field" => {
                args.extend([field("field").into(), field("value").into()]);
                "hset"
            }
            "keys/hash/field/delete" => {
                args.push(field("field").into());
                "hdel"
            }
            "keys/list/item" => {
                args.push(field("value").into());
                if b["position"] == "left" {
                    "lpush"
                } else {
                    "rpush"
                }
            }
            "keys/list/item/delete" => {
                if let Some(index) = b["index"].as_u64() {
                    return list::remove(c, key, index, b["value"].as_str());
                }
                args.extend(["1".into(), field("value").into()]);
                "lrem"
            }
            "keys/set/member" => {
                args.push(field("member").into());
                "sadd"
            }
            "keys/set/member/delete" => {
                args.push(field("member").into());
                "srem"
            }
            "keys/zset/member" => {
                args.extend([number(&b["score"]).unwrap(), field("member").into()]);
                "zadd"
            }
            "keys/zset/member/delete" => {
                args.push(field("member").into());
                "zrem"
            }
            _ => unreachable!(),
        };
        c.run(cmd, args)?;
    }
    Ok(Value::Null)
}

fn batch_target(item: &Value) -> Option<Target<'_>> {
    let id = item["connectionId"].as_str()?;
    if !local(id) {
        return None;
    }
    Some(Target {
        id,
        db: Some(db_index(item["db"].as_u64()?)?),
    })
}

// Only admit inputs accepted by redisBatch.ts. Send validation failures back
// through that validator to preserve the exact per-item response format.
fn trim_key(s: &str) -> &str {
    // ECMAScript trim excludes NEXT LINE and includes the byte order mark.
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}
fn batch_key(value: &Value) -> Option<&str> {
    value.as_str().map(trim_key).filter(|s| !s.is_empty())
}
fn batch_write(write: &Value) -> Option<&str> {
    let key = batch_key(&write["key"])?;
    if let Some(ttl) = write.get("ttl") {
        db_index(ttl.as_u64()?)?;
    }
    valid_value(write["type"].as_str()?, &write["value"], true).then_some(key)
}
fn batch_targets(body: &Value, force: bool) -> Option<Vec<Target<'_>>> {
    let items = body[if force { "items" } else { "targets" }].as_array()?;
    if !(1..=50).contains(&items.len()) {
        return None;
    }
    if force {
        for item in items {
            batch_write(&item["write"])?;
        }
    } else {
        let deletes = body["deletes"].as_array()?;
        let writes = body["writes"].as_array()?;
        if deletes.len() > 200 || writes.len() > 50 || deletes.is_empty() && writes.is_empty() {
            return None;
        }
        let mut seen = HashSet::new();
        for key in deletes {
            seen.insert(batch_key(key)?);
        }
        for write in writes {
            if !seen.insert(batch_write(write)?) {
                return None;
            }
        }
    }
    items.iter().map(batch_target).collect()
}

fn apply_write(c: &Client, w: &Value, force: bool) -> Outcome<Option<Value>> {
    let key = w["key"].as_str().unwrap();
    let kind = w["type"].as_str().unwrap();
    let mut expire = w["ttl"].as_i64();
    let mut keep = false;
    if force {
        c.key("del", key)?;
    } else {
        let actual = c.key("type", key)?;
        if actual != "none" {
            if actual != kind {
                return Ok(Some(actual));
            }
            if expire.is_none() {
                let prev = c.key("ttl", key)?;
                if kind == "string" {
                    keep = true;
                } else {
                    expire = prev.as_i64().filter(|n| *n > 0);
                }
            }
            if kind != "string" {
                c.key("del", key)?;
            }
        }
    }
    if kind == "string" {
        let mut args = vec![key.into(), w["value"].as_str().unwrap().into()];
        if keep {
            args.push("KEEPTTL".into());
        }
        c.run("set", args)?;
    } else {
        collection(c, key, kind, &w["value"], false)?;
    }
    if let Some(seconds) = expire {
        c.expire(key, seconds)?;
    }
    Ok(None)
}

fn batch(
    worker: &Worker,
    material: &str,
    body: &Value,
    targets: Vec<Target<'_>>,
    force: bool,
) -> Outcome<Value> {
    // Preserve one consistent snapshot across destinations. Never hold it
    // while dialing, waiting for replies, or issuing any writes.
    let tx = worker
        .host
        .db
        .unchecked_transaction()
        .map_err(|e| e.to_string())?;
    let crypto = Crypto::default();
    let mut configs = HashMap::new();
    for target in &targets {
        configs
            .entry(target.id)
            .or_insert_with(|| credentials(&tx, &crypto, material, target.id));
    }
    tx.commit().map_err(|e| e.to_string())?;
    drop(crypto);
    let timer = Clients::default();
    let mut connections = HashMap::new();
    let mut results = vec![];
    let mut mismatches = vec![];
    for (i, target) in targets.into_iter().enumerate() {
        let Target { id, db } = target;
        let connection = (|| -> Outcome<Client<'_>> {
            let cfg = configs[id].as_ref().map_err(|e| e.1.clone())?;
            let conn = match connections.entry(target) {
                std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
                std::collections::hash_map::Entry::Vacant(e) => {
                    e.insert(Client::open(&timer, cfg, db)?.conn)
                }
            };
            Ok(Client {
                timer: &timer,
                conn: conn.clone(),
            })
        })();
        if force {
            let write = &body["items"][i]["write"];
            let applied = connection.and_then(|client| apply_write(&client, write, true));
            let mut result =
                json!({"connectionId":id,"db":db,"key":write["key"],"ok":applied.is_ok()});
            if let Err(err) = applied {
                result["message"] = Value::String(err.1);
            }
            results.push(result);
            continue;
        }
        let mut deleted = vec![];
        let mut written = vec![];
        let mut errors = vec![];
        match connection {
            Err(err) => errors.push(json!({"key":"","message":err.1})),
            Ok(client) => {
                for key in body["deletes"].as_array().unwrap() {
                    match client.key("del", key.as_str().unwrap()) {
                        Ok(_) => deleted.push(key),
                        Err(err) => errors.push(json!({"key":key,"message":err.1})),
                    }
                }
                for w in body["writes"].as_array().unwrap() {
                    let key = &w["key"];
                    match apply_write(&client, w, false) {
                        Ok(None) => written.push(key),
                        Ok(Some(actual)) => mismatches.push(json!({
                            "connectionId":id,"db":db,"key":key,
                            "expectedType":w["type"],"actualType":actual
                        })),
                        Err(err) => errors.push(json!({"key":key,"message":err.1})),
                    }
                }
            }
        }
        results.push(
            json!({"connectionId":id,"db":db,"deleted":deleted,"written":written,"errors":errors}),
        );
    }
    if force {
        Ok(json!({"results":results}))
    } else {
        Ok(json!({"results":results,"mismatches":mismatches}))
    }
}

pub(super) fn execute(worker: &Worker, input: &Value) -> Option<Value> {
    let key = worker.host.user_key.as_ref()?;
    if input
        .get("shares")
        .is_some_and(|s| !s.as_array().is_some_and(Vec::is_empty))
    {
        return None;
    }
    let material = || key.iter().map(|b| format!("{b:02x}")).collect::<String>();
    if worker.host.kind == WorkerKind::Primary {
        if input["op"] == "credentials" && input["area"] == "redis" && input.get("path").is_none() {
            let target = scope(input["id"].as_str()?)?;
            let response =
                match credentials(&worker.host.db, &Crypto::default(), &material(), target.id) {
                    Ok(mut cfg) => {
                        if let Some(db) = target.db {
                            cfg["db"] = json!(db);
                        }
                        crate::ok(cfg).0
                    }
                    Err(Failure(code, message)) => {
                        crate::error(if code == 500 { 400 } else { code }, &message).0
                    }
                };
            return Some(json!({"response":response}));
        }
        if input["op"] == "overview" && input.get("path").is_none() {
            return Some(json!({"response":crate::ok(overview::parse(&input["body"])).0}));
        }
        if input.get("op").is_some() {
            return None;
        }
        let path = input["path"].as_str()?;
        let method = input["method"].as_str()?;
        let body = &input["body"];
        if matches!(path, "vault/redis-selected-dbs" | "vault/redis-key-filter")
            && matches!(method, "GET" | "PUT")
        {
            return Some(packet(accounts::preference(
                &worker.host.db,
                path,
                method == "PUT",
                body,
            )));
        }
        if method == "POST" {
            let change = accounts::change(path, body)?;
            return Some(packet(accounts::save(
                &worker.host.db,
                &material(),
                change,
                body,
            )));
        }
        if method != "GET" {
            return None;
        }
        if !matches!(path, "redis/connections" | "redis/config/status") {
            return None;
        }
        let started = perf::timer();
        let rows = profiles(&worker.host.db);
        perf::sql(started);
        let response = match rows {
            Ok(rows) if path == "redis/config/status" => crate::ok(json!({"connections":rows})).0,
            Ok(rows) => crate::ok(rows).0,
            Err(err) => {
                crate::error(
                    if path == "redis/config/status" {
                        400
                    } else {
                        500
                    },
                    &err.to_string(),
                )
                .0
            }
        };
        return Some(json!({"response":response}));
    }
    if worker.host.kind != WorkerKind::Redis
        || input.get("op").is_some()
        || input["method"] != "POST"
    {
        return None;
    }
    let path = input["path"].as_str()?;
    let body = &input["body"];
    if let Some((id, folder)) = deletion::route(path) {
        let target = scope(&id)?;
        return Some(packet(deletion::execute(
            worker,
            &material(),
            &id,
            target,
            body,
            folder,
        )));
    }
    let result = if matches!(path, "redis/batch" | "redis/batch/force") {
        let force = path == "redis/batch/force";
        let targets = batch_targets(body, force)?;
        batch(worker, &material(), body, targets, force)
    } else {
        let (scope_id, action) = path.strip_prefix("redis/connections/")?.split_once('/')?;
        let target = scope(scope_id)?;
        if !single_supported(action, body) {
            return None;
        }
        let timer = Clients::default();
        credentials(&worker.host.db, &Crypto::default(), &material(), target.id)
            .and_then(|cfg| Client::open(&timer, &cfg, target.db))
            .and_then(|client| single(&client, action, body))
    };
    Some(packet(result))
}

fn packet(result: Outcome<Value>) -> Value {
    let response = match result {
        Ok(value) => crate::ok(value).0,
        Err(Failure(code, message)) => crate::error(code, &message).0,
    };
    json!({"response":response})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profile_excludes_secrets_and_preserves_custom_delimiter() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE redis_account(id,name,host,port,db,tls,key_delimiter,update_at,username_enc,password_enc);
            INSERT INTO redis_account VALUES ('1','first','host',6380,2,1,'**',7,'hidden','hidden'),('2','alpha','host',6379,0,0,NULL,8,'hidden','hidden');").unwrap();
        let rows = profiles(&db).unwrap();
        assert_eq!(
            rows[0],
            json!({"id":"2","name":"alpha","host":"host","port":6379,"db":0,"tls":false,"updateAt":8})
        );
        assert_eq!(
            rows[1],
            json!({"id":"1","name":"first","host":"host","port":6380,"db":2,"tls":true,"updateAt":7,"keyDelimiter":"**"})
        );
    }
    #[test]
    fn native_plan_never_resolves_shares_or_ambiguous_scopes() {
        assert_eq!(
            scope("42::db:1"),
            Some(Target {
                id: "42",
                db: Some(1)
            })
        );
        for id in [
            "share-42",
            "share-42::db:0",
            "42::db:0::db:1",
            "42::db:9007199254740992",
            "",
            "42%2F",
        ] {
            assert!(scope(id).is_none());
        }
        assert!(single_supported(
            "keys/list/item/delete",
            &json!({"key":"list","index":2,"value":"a"})
        ));
        assert!(!single_supported(
            "keys/delete-task",
            &json!({"key":"k","action":"step"})
        ));
        assert!(single_supported(
            "keys/update",
            &json!({"key":"x","value":"ff","encoding":"binary"})
        ));
    }
    #[test]
    fn unknown_types_cannot_enter_replacement_or_create() {
        assert!(!valid_value("stream", &Value::Null, false));
        assert!(!single_supported(
            "keys",
            &json!({"key":"x","type":"stream"})
        ));
        assert!(!single_supported(
            "keys/ttl",
            &json!({"key":"\u{feff} \u{feff} \u{feff}"})
        ));
    }
    #[test]
    fn validate_batch_before_first_mutation() {
        let mut b = json!({"targets":[{"connectionId":"123","db":0}],"deletes":["k"],"writes":[{"key":"z","type":"list","value":["a"]}]});
        assert!(batch_targets(&b, false).is_some());
        b["writes"][0]["key"] = json!(" k ");
        assert!(batch_targets(&b, false).is_none());
        b["writes"] = json!([]);
        b["targets"][0]["connectionId"] = json!("share-1");
        assert!(batch_targets(&b, false).is_none());
    }
}
