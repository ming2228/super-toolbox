//! Authenticated primary workspace only. Connection writes, credentials,
//! clipboard encryption and all live MySQL operations remain with their owners.
use super::{error, success};
use rusqlite::{params, Connection, OptionalExtension, Result as SqlResult, Row};
use serde_json::{json, Value};

// Only the outer account service can supply grants. Never take them from a
// request body, or cache them between requests (revocation must be immediate).
const AVAILABLE: &str = "WITH shared(id,name) AS (
    SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?1)
), available(id,name) AS (SELECT id,name FROM mysql_conn UNION ALL SELECT id,name FROM shared)";
const FIELDS: &str = "id,generation,coalesce(name,'查询 '||id),connection_id,database_name,sql";

fn connections(db: &Connection, shares: &[&Value]) -> Option<Value> {
    let mut stmt = db
        .prepare_cached("SELECT id,name,host,port,user,update_at,transport_json,settings_json FROM mysql_conn ORDER BY update_at DESC")
        .ok()?;
    let mut rows = stmt.query([]).ok()?;
    let mut result = Vec::new();
    while let Some(row) = rows.next().ok()? {
        let transport: Value = serde_json::from_str(&row.get::<_, String>(6).ok()?).ok()?;
        let settings: Value = serde_json::from_str(&row.get::<_, String>(7).ok()?).ok()?;
        if !transport.is_object() || !settings.is_object() {
            return None;
        }
        let mut item = json!({"id":row.get::<_,String>(0).ok()?,"name":row.get::<_,String>(1).ok()?,
            "host":row.get::<_,String>(2).ok()?,"port":row.get::<_,i64>(3).ok()?,
            "user":row.get::<_,String>(4).ok()?,"updateAt":row.get::<_,i64>(5).ok()?});
        let tls = transport["tls"].as_bool().unwrap_or(false);
        if !transport["tls"].is_null() && !transport["tls"].is_boolean()
            || !transport["serverPublicKey"].is_null() && !transport["serverPublicKey"].is_string()
            || !transport["ssh"].is_null() && !transport["ssh"].is_object()
        {
            return None;
        }
        if tls
            || transport["serverPublicKey"]
                .as_str()
                .is_some_and(|s| !s.is_empty())
            || transport["ssh"].is_object()
        {
            item["transport"] = transport;
        }
        item["settings"] = settings;
        result.push(item);
    }
    for share in shares {
        let mut item = share["resource"]["profile"].clone();
        item.as_object()?;
        item["id"] = share["id"].clone();
        item["shared"] = true.into();
        item["sharedBy"] = share.get("sharedBy")?.clone();
        item["canDelegate"] = (share["canDelegate"] == true).into();
        result.push(item);
    }
    Some(success(Value::Array(result)))
}

fn console(r: &Row<'_>) -> SqlResult<Value> {
    Ok(
        json!({"id":r.get::<_,i64>(0)?,"generation":r.get::<_,i64>(1)?,"name":r.get::<_,String>(2)?,
        "connectionId":r.get::<_,String>(3)?,"database":r.get::<_,Option<String>>(4)?,"sql":r.get::<_,String>(5)?}),
    )
}
fn tab(r: &Row<'_>) -> SqlResult<Value> {
    Ok(
        json!({"id":r.get::<_,i64>(0)?,"connectionId":r.get::<_,String>(1)?,
        "database":r.get::<_,String>(2)?,"table":r.get::<_,String>(3)?}),
    )
}

fn open_items(db: &Connection, names: &str, workspace: bool) -> SqlResult<Value> {
    let tx = db.unchecked_transaction()?;
    let mut entries = Vec::new();
    {
        let mut stmt = tx.prepare_cached(&format!(
            "{AVAILABLE}
            SELECT q.id,q.generation,coalesce(q.name,'查询 '||q.id),q.connection_id,q.database_name,q.sql,q.opened_at
            FROM database_console q JOIN available c ON c.id=q.connection_id
            WHERE q.closed_at IS NULL ORDER BY q.opened_at,q.id"
        ))?;
        let mut rows = stmt.query([names])?;
        while let Some(r) = rows.next()? {
            let item = console(r)?;
            entries.push((
                r.get::<_, i64>(6)?,
                if workspace {
                    json!({"kind":"query","console":item})
                } else {
                    item
                },
            ));
        }
    }
    if workspace {
        let mut stmt = tx.prepare_cached(&format!(
            "{AVAILABLE}
            SELECT id,connection_id,database_name,table_name,opened_at FROM database_table_tab
            UNION ALL SELECT -id,connection_id,database_name,table_name,opened_at FROM database_shared_table_tab
            WHERE connection_id IN (SELECT id FROM shared) ORDER BY opened_at,id"
        ))?;
        let mut rows = stmt.query([names])?;
        while let Some(r) = rows.next()? {
            entries.push((r.get::<_, i64>(4)?, json!({"kind":"table","tab":tab(r)?})));
        }
        // Stable sort retains console-before-table and signed ID order on ties.
        entries.sort_by_key(|v| v.0);
    }
    tx.commit()?;
    Ok(success(Value::Array(
        entries.into_iter().map(|v| v.1).collect(),
    )))
}

fn history(db: &Connection, names: &str) -> SqlResult<Value> {
    let mut stmt = db.prepare_cached(&format!(
        "{AVAILABLE}
        SELECT q.id,coalesce(q.name,'查询 '||q.id),coalesce(c.name,q.connection_name),c.id IS NOT NULL,
            q.database_name,coalesce(q.closed_at,q.opened_at) AS closedAt,substr(q.sql,1,240)
        FROM database_console q LEFT JOIN available c ON c.id=q.connection_id
        WHERE q.closed_at IS NOT NULL OR c.id IS NULL ORDER BY closedAt DESC,q.id DESC"
    ))?;
    let items = stmt
        .query_map([names], |r| {
            Ok(json!({
                "id":r.get::<_,i64>(0)?,"name":r.get::<_,String>(1)?,"connectionName":r.get::<_,String>(2)?,
                "connectionAvailable":r.get::<_,bool>(3)?,"database":r.get::<_,Option<String>>(4)?,
                "closedAt":r.get::<_,i64>(5)?,"preview":r.get::<_,String>(6)?
            }))
        })?
        .collect::<SqlResult<Vec<_>>>()?;
    Ok(success(Value::Array(items)))
}

fn close(db: &Connection, consoles: &[(i64, i64)], tabs: &[i64], now: i64) -> SqlResult<Value> {
    let tx = db.unchecked_transaction()?;
    {
        let mut archive = tx.prepare_cached(
            "UPDATE database_console SET closed_at=?,generation=generation+1
            WHERE id=? AND generation=? AND closed_at IS NULL",
        )?;
        for (id, generation) in consoles {
            archive.execute(params![now, id, generation])?;
        }
        let mut local = tx.prepare_cached("DELETE FROM database_table_tab WHERE id=?")?;
        let mut shared = tx.prepare_cached("DELETE FROM database_shared_table_tab WHERE id=?")?;
        for &id in tabs {
            if id < 0 {
                shared.execute([-id])?;
            } else {
                local.execute([id])?;
            }
        }
    }
    tx.commit()?;
    Ok(success(Value::Null))
}

fn changed(count: usize, conflict: &str) -> Value {
    if count == 0 {
        error(409, conflict)
    } else {
        success(Value::Null)
    }
}

pub(super) fn dispatch(db: &Connection, input: &Value) -> Option<Result<Value, String>> {
    if input.get("op").is_some() {
        return None;
    }
    let path = input["path"].as_str()?.strip_prefix("databaseManager/")?;
    let path = path.strip_suffix('/').unwrap_or(path);
    let method = input["method"].as_str()?;
    if method != "GET" && input["headers"]["x-super-toolbox-database"] != "1" {
        return Some(Ok(error(403, "请求来源未授权")));
    }
    let mut shares = Vec::new();
    if let Some(values) = input.get("shares") {
        for s in values.as_array()? {
            if s["id"].as_str()?.starts_with("share-") && s["kind"] == "mysql" {
                shares.push(s);
            }
        }
    }
    if method == "GET" && path == "connections" {
        return Some(Ok(connections(db, &shares)?));
    }
    if !path.starts_with("query-consoles") && !path.starts_with("workspace-tabs") {
        return None;
    }
    let names = serde_json::to_string(
        &shares
            .iter()
            .map(|s| (&s["id"], &s["resource"]["name"]))
            .collect::<Vec<_>>(),
    )
    .ok()?;
    let b = &input["body"];
    let draft_db = || match b.get("database")? {
        Value::Null => Some(None),
        v => Some(Some(v.as_str()?)),
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as i64;
    let missing = || error(404, "数据库连接不存在");
    let stale = "查询控制台已被关闭、重新打开或删除";
    let parts = path.split('/').collect::<Vec<_>>();
    let id = || {
        let id = parts.get(1)?.parse::<i64>().ok()?;
        (1..=9007199254740991).contains(&id).then_some(id)
    };
    let result = match (method, parts.as_slice()) {
        ("GET", ["workspace-tabs"]) => open_items(db, &names, true),
        ("GET", ["query-consoles"]) => open_items(db, &names, false),
        ("GET", ["query-consoles", "history"]) => history(db, &names),
        ("POST", ["workspace-tabs", "tables"]) => {
            let connection = b["connectionId"].as_str()?;
            let (table, source, key) = if connection.starts_with("share-") {
                ("database_shared_table_tab", "shared", "-id")
            } else {
                ("database_table_tab", "mysql_conn", "id")
            };
            db.query_row(
                &format!(
                    "{AVAILABLE} INSERT INTO {table}(connection_id,database_name,table_name,opened_at)
                SELECT id,?2,?3,?4 FROM {source} WHERE id=?5
                ON CONFLICT(connection_id,database_name,table_name) DO UPDATE SET table_name=excluded.table_name
                RETURNING {key},connection_id,database_name,table_name"
                ),
                params![names, b["database"].as_str()?, b["table"].as_str()?, now, connection],
                tab,
            )
            .optional()
            .map(|v| v.map(success).unwrap_or_else(missing))
        }
        ("POST", ["workspace-tabs" | "query-consoles", "close"]) => {
            let consoles = b["consoles"]
                .as_array()?
                .iter()
                .map(|c| Some((c["id"].as_i64()?, c["generation"].as_i64()?)))
                .collect::<Option<Vec<_>>>()?;
            let tabs = if parts[0] == "workspace-tabs" {
                b["tableTabs"]
                    .as_array()?
                    .iter()
                    .map(|v| v.as_i64().filter(|i| i.unsigned_abs() <= 9007199254740991))
                    .collect::<Option<Vec<_>>>()?
            } else if consoles.is_empty() {
                return Some(Ok(error(400, "请选择控制台")));
            } else {
                Vec::new()
            };
            close(db, &consoles, &tabs, now)
        }
        ("POST", ["query-consoles"]) => db
            .query_row(
                &format!(
                    "{AVAILABLE}
            INSERT INTO database_console(connection_id,connection_name,database_name,sql,opened_at)
            SELECT id,name,?2,?3,?4 FROM available WHERE id=?5 RETURNING {FIELDS}"
                ),
                params![names, draft_db()?, b["sql"].as_str()?, now, b["connectionId"].as_str()?],
                console,
            )
            .optional()
            .map(|v| v.map(success).unwrap_or_else(missing)),
        ("PATCH", ["query-consoles", _]) => db
            .execute(
                "UPDATE database_console SET database_name=?,sql=? WHERE id=? AND generation=? AND closed_at IS NULL",
                params![draft_db()?, b["sql"].as_str()?, id()?, b["generation"].as_i64()?],
            )
            .map(|n| changed(n, stale)),
        ("PATCH", ["query-consoles", _, "name"]) => db
            .execute(
                "UPDATE database_console SET name=? WHERE id=? AND generation=? AND closed_at IS NULL",
                params![b["name"].as_str()?, id()?, b["generation"].as_i64()?],
            )
            .map(|n| changed(n, stale)),
        ("POST", ["query-consoles", _, "reopen"]) => db
            .query_row(
                &format!(
                    "{AVAILABLE}
            UPDATE database_console SET opened_at=CASE WHEN closed_at IS NULL THEN opened_at ELSE ?2 END,closed_at=NULL
            WHERE id=?3 AND EXISTS(SELECT 1 FROM available WHERE id=database_console.connection_id)
            RETURNING {FIELDS}"
                ),
                params![names, now, id()?],
                console,
            )
            .optional()
            .map(|v| v.map(success).unwrap_or_else(|| error(404, "查询控制台或原数据库连接不存在"))),
        ("DELETE", ["query-consoles", _]) => db
            .execute(
                &format!(
                    "{AVAILABLE}
            DELETE FROM database_console WHERE id=?2 AND (closed_at IS NOT NULL OR
                NOT EXISTS(SELECT 1 FROM available WHERE id=database_console.connection_id))"
                ),
                params![names, id()?],
            )
            .map(|n| changed(n, "查询控制台已打开或已删除")),
        _ => return None,
    };
    Some(result.map_err(|e| e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::{Key, Worker, WorkerKind, WORKER_STACK};
    use tokio::sync::mpsc;

    #[test]
    fn database_workspace_matches_legacy_reads_and_revoked_grants() {
        std::thread::Builder::new()
            .stack_size(WORKER_STACK)
            .spawn(|| {
                let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
                let _guard = rt.enter();
                let dir = tempfile::tempdir().unwrap();
                let (tx, _rx) = mpsc::channel(32);
                let mut worker = Worker::new(dir.path(), tx.downgrade(), false, Some(Key::new([17; 32])), WorkerKind::Primary).unwrap();
                let db = &worker.host.db;
                db.execute(
                    "INSERT INTO mysql_conn(id,name,host,user,port,update_at,password_enc,transport_json,settings_json)
                VALUES('local','local','localhost','user',3306,0,'hidden','{\"tls\":true}','{\"readOnly\":true}')",
                    [],
                )
                .unwrap();
                let grants = json!([{"id":"share-1","kind":"mysql","sharedBy":"other","resource":{"name":"shared",
                "profile":{"id":"original","name":"shared"},"credentials":{"password":"hidden"}}}]);
                let request = |method: &str, path: &str, body: Value, shared: bool| {
                    json!({
                        "path":format!("databaseManager/{path}"),"method":method,"query":{},"body":body,
                        "headers":{"x-super-toolbox-database":"1"},"shares":if shared {grants.clone()} else {json!([])}
                    })
                };
                let native = |method: &str, path: &str, body: Value, shared: bool| dispatch(db, &request(method, path, body, shared)).unwrap().unwrap()["response"].clone();
                let mut unauthorized = request("POST", "query-consoles", json!({}), false);
                unauthorized["headers"] = json!({});
                assert_eq!(dispatch(db, &unauthorized).unwrap().unwrap()["response"]["code"], 403);
                assert!(dispatch(db, &request("POST", "connections", json!({}), false)).is_none());
                let draft = json!({"connectionId":"share-1","database":null,"sql":"SELECT 1"});
                assert_eq!(native("POST", "query-consoles", draft.clone(), false)["code"], 404);
                let query = native("POST", "query-consoles", draft, true)["result"].clone();
                assert_eq!(query["id"], 1);
                for (conn, id) in [("local", 1), ("share-1", -1)] {
                    let body = json!({"connectionId":conn,"database":"db","table":"t"});
                    assert_eq!(native("POST", "workspace-tabs/tables", body.clone(), true)["result"]["id"], id);
                    assert_eq!(native("POST", "workspace-tabs/tables", body, true)["result"]["id"], id);
                }
                assert_eq!(native("PATCH", "query-consoles/1/name", json!({"name":"新名字","generation":1}), true)["code"], 200);
                let save = json!({"generation":1,"database":"db","sql":"😀".repeat(251)});
                assert_eq!(native("PATCH", "query-consoles/1", save.clone(), true)["code"], 200);
                assert!(worker.context.is_none());
                worker.context = Some(worker.host.context().unwrap());
                let compare = || {
                    for shared in [false, true] {
                        for path in ["connections", "query-consoles", "workspace-tabs", "query-consoles/history"] {
                            let req = request("GET", path, Value::Null, shared);
                            let actual = dispatch(db, &req).unwrap().unwrap();
                            let expected = worker.dispatch(&req, &mut false).unwrap();
                            assert_eq!(actual, expected, "{path} grants={shared}");
                            assert!(!actual.to_string().contains("hidden"));
                        }
                    }
                };
                compare();
                assert_eq!(native("DELETE", "query-consoles/1", Value::Null, true)["code"], 409);
                let close = json!({"consoles":[query],"tableTabs":[1,-1]});
                assert_eq!(native("POST", "workspace-tabs/close", close, true)["code"], 200);
                compare();
                assert_eq!(native("POST", "query-consoles/1/reopen", Value::Null, false)["code"], 404);
                assert_eq!(native("POST", "query-consoles/1/reopen", Value::Null, true)["result"]["generation"], 2);
                assert_eq!(native("PATCH", "query-consoles/1", save, true)["code"], 409);
                assert_eq!(native("POST", "query-consoles/close", json!({"consoles":[{"id":1,"generation":2}]}), true)["code"], 200);
                assert_eq!(native("DELETE", "query-consoles/1", Value::Null, true)["code"], 200);
                compare();
            })
            .unwrap()
            .join()
            .unwrap();
    }
}
