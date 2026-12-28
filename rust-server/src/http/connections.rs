use super::{redis_client, HttpState};
use serde_json::{json, Value};
use std::{collections::HashMap, time::Duration};

pub fn action<'a>(method: &str, path: &'a str) -> Option<(&'a str, &'a str, &'a str)> {
    let (area, rest) = path.split_once("/connections/")?;
    if !matches!(area, "databaseManager" | "redis") {
        return None;
    }
    if method == "POST" && rest == "test" {
        return Some((area, "", "test"));
    }
    let (id, op) = rest.split_once('/')?;
    match (area, method, op) {
        ("databaseManager", "POST", "rows/search") => Some((area, id, "rows")),
        ("databaseManager", "POST", "rows") => Some((area, id, "insert")),
        ("databaseManager", "PATCH", "rows") => Some((area, id, "update")),
        ("databaseManager", "POST", "rows/delete") => Some((area, id, "delete")),
        ("databaseManager", "GET", "ddl/column")
        | ("databaseManager", "POST", "ddl/reference" | "query/hover") => Some((area, id, op)),
        ("databaseManager", "POST", "query" | "query/preflight" | "query/control" | "session") => Some((area, id, op)),
        ("databaseManager", "GET" | "POST", v) if v.starts_with("query/results/") => {
            Some((area, id, op))
        }
        ("databaseManager", "POST", "cell-edit" | "cell-edits" | "query/delete-row") => {
            Some((area, id, op))
        }
        ("databaseManager", "GET", v)
            if v.starts_with("cell-text/") || v.starts_with("query/progress/") =>
        {
            Some((area, id, op))
        }
        (
            "databaseManager",
            "GET",
            "databases" | "tables" | "search" | "catalog" | "schema" | "rows" | "completion"
            | "ddl" | "ddl/definition",
        )
        | ("redis", "GET", "overview" | "keys/detail" | "keys/ttl")
        | ("redis", "POST", "test" | "keys/scan" | "keys/scan-tree" | "keys/memory") => {
            Some((area, id, op))
        }
        _ => None,
    }
}
pub(super) async fn run(
    state: &HttpState,
    (area, id, op): (&str, &str, &str),
    headers: HashMap<String, String>,
    query: HashMap<String, String>,
    body: Value,
    shares: Vec<Value>,
) -> Result<Value, String> {
    let store = &state.store;
    let mut packet = store
        .call(json!({"shares":shares,"op":"credentials","action":op,"area":area,"id":id,"headers":headers,"body":body}))
        .await?;
    if packet["response"]["code"] != 200 {
        return Ok(packet);
    }
    let cfg = packet["response"]["result"].take();
    if matches!(
        op,
        "ddl/column" | "ddl/reference" | "query/hover" | "ddl/definition"
    ) {
        let input = if body.is_object() {
            body.clone()
        } else {
            json!(query)
        };
        if input["session"].is_string() {
            return tokio::time::timeout(
                Duration::from_secs(12),
                state.sessions.metadata(store, &cfg, op, &input, &shares),
            )
            .await
            .map_err(|_| "查询超时")?
            .map_err(|e| e.to_string());
        }
        if op != "ddl/definition" {
            return store
                .call(
                    json!({"shares":shares,"op":"editorFallback","id":id,"action":op,"body":input}),
                )
                .await;
        }
    }
    let execution = op == "query" || (op.starts_with("query/results/") && body.is_object());
    let request = async {
        if area == "redis" {
            redis_client::run(cfg, op, &query, &body).await
        } else {
            state.sessions.run(cfg, op, &query, &body).await
        }
    };
    let value = if execution {
        request.await
    } else {
        tokio::time::timeout(Duration::from_secs(12), request)
            .await
            .map_err(|_| "连接或查询超时")?
    }
    .map_err(|e| e.to_string())?;
    if op == "overview" {
        return store.call(json!({"op":"overview","body":value})).await;
    }
    Ok(json!({"response":super::super::ok(value).0}))
}
