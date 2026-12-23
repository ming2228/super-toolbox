use super::{local, ConnectInfo, Request, SocketAddr, Value};
use serde_json::json;
use std::path::PathBuf;

pub(super) const SCOPE: &str = "project.debug";

pub(super) fn direct(req: &Request, desktop: bool) -> bool {
    if req.extensions().get::<crate::accounts::Browser>().is_some()
        || [
            "forwarded",
            "x-forwarded-for",
            "x-real-ip",
            "x-node-tools-service",
        ]
        .iter()
        .any(|name| req.headers().contains_key(*name))
    {
        return false;
    }
    if desktop {
        // The App's internal listener binds loopback only. Its outer middleware
        // checked Host and Origin. The separate LAN listener never enters here.
        return req
            .headers()
            .get("host")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<SocketAddr>().ok())
            .is_some_and(|addr| addr.ip().is_loopback())
            && req
                .extensions()
                .get::<ConnectInfo<SocketAddr>>()
                .is_none_or(|peer| peer.0.ip().is_loopback());
    }
    local(req)
        && req
            .extensions()
            .get::<SocketAddr>()
            .is_some_and(|addr| addr.ip().is_loopback())
}

fn source_page(value: &mut Value, start: usize, count: usize) {
    let Value::String(text) = value["text"].take() else {
        return;
    };
    let lines: Vec<_> = text.lines().skip(start - 1).take(count).collect();
    value["startLine"] = json!(start);
    value["totalLines"] = json!(text.lines().count());
    value["text"] = json!(lines.join("\n"));
}

// Preserve pause/thread identifiers even when a series of snapshots fills the response.
fn bounded(mut value: Value) -> Value {
    let text = value.to_string();
    if text.len() <= 96_000 {
        return value;
    }
    if value["status"].is_string() && value["events"].is_array() {
        value["truncated"] = json!(true);
        for key in ["events", "breakpoints"] {
            let Some(rows) = value[key].as_array_mut() else {
                continue;
            };
            let mut budget = 42_000usize;
            let keep = rows
                .iter()
                .rev()
                .take_while(|v| {
                    let cost = v.to_string().len() + 1;
                    if cost > budget {
                        return false;
                    }
                    budget -= cost;
                    true
                })
                .count();
            rows.drain(..rows.len() - keep);
        }
        return value;
    }
    json!({"truncated":true,"preview":text.chars().take(24_000).collect::<String>()})
}

pub(super) async fn project(
    dir: &std::path::Path,
    accounts: &crate::accounts::Service,
    owner: &str,
    input: Value,
) -> Value {
    let page = (input["action"] == "debug" && input["body"]["action"] == "source")
        .then(|| pagination(&input["body"]));
    format_result(
        crate::project_runner::project_mcp(dir, accounts, owner, input).await,
        page,
    )
}
fn pagination(input: &Value) -> (usize, usize) {
    (
        input["startLine"].as_u64().unwrap_or(1).max(1) as usize,
        input["lineCount"].as_u64().unwrap_or(300) as usize,
    )
}
pub(super) async fn execute(dir: PathBuf, input: Value) -> Value {
    let page = (input["action"] == "source").then(|| pagination(&input));
    let result = tokio::task::spawn_blocking(move || crate::project_runner::debug_mcp(&dir, input))
        .await
        .unwrap_or_else(|_| Err("调试任务中断".into()));
    format_result(result, page)
}
fn format_result(result: Result<Value, String>, page: Option<(usize, usize)>) -> Value {
    match result {
        Err(message) => {
            json!({"isError":true,"content":[{"type":"text","text":message.chars().take(1000).collect::<String>()}]})
        }
        Ok(mut value) => {
            if let Some((start, count)) = page {
                source_page(&mut value, start, count);
            }
            let value = if value.is_object() {
                value
            } else {
                json!({"data":value})
            };
            let value = bounded(value);
            json!({"content":[{"type":"text","text":value.to_string()}],"structuredContent":value})
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;

    #[test]
    fn large_state_keeps_pause_context_and_recent_events() {
        let value = bounded(
            json!({"status":"paused", "thread":"42","events":[{"text":"x".repeat(100_000)},{"seq":2}],"breakpoints":[]}),
        );
        assert_eq!(value["thread"], "42");
        assert_eq!(value["events"], json!([{"seq":2}]));
        assert_eq!(value["truncated"], true);
    }

    #[test]
    fn source_uses_one_based_line_numbers() {
        let mut value = json!({"text":"one\r\ntwo\r\nthree\r\n"});
        source_page(&mut value, 2, 1);
        assert_eq!(value, json!({"text":"two","startLine":2,"totalLines":3}));
    }

    #[test]
    fn standalone_requires_loopback_listener_peer_and_host() {
        let request = |listener: &str, peer: &str, host: &str| {
            Request::builder()
                .uri("/mcp")
                .extension(listener.parse::<SocketAddr>().unwrap())
                .extension(ConnectInfo(peer.parse::<SocketAddr>().unwrap()))
                .header("host", host)
                .body(Body::empty())
                .unwrap()
        };
        let local = "127.0.0.1:47981";
        let lan = "192.168.1.2:47981";
        assert!(direct(&request(local, local, local), false));
        assert!(!direct(&request("0.0.0.0:47981", local, local), false));
        assert!(!direct(&request(local, lan, local), false));
        assert!(!direct(&request(local, local, lan), false));
        assert!(!direct(&request(local, lan, local), true));
    }
}
