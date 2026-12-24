// The key chooses a tool scope. Project authorization is rechecked against
// the owner at execution time, including every poll of a long-running wait.
use super::{access, debug, Manager};
use crate::accounts::Service;
use serde_json::{json, Value};
use std::{path::Path, time::Duration};

pub(crate) async fn project_mcp(
    dir: &Path,
    accounts: &Service,
    owner: &str,
    request: Value,
) -> Result<Value, String> {
    let scope = request["scope"].as_str().ok_or(access::DENIED)?;
    let action = request["action"].as_str().ok_or(access::DENIED)?;
    let mut body = request["body"].clone();
    let debug_action = body["action"].as_str().unwrap_or_default();
    if !body.is_object()
        || !(scope == "project.full"
            || scope == "project.query"
                && (matches!(action, "wait" | "details")
                    || access::query_allowed(action, debug_action)))
    {
        return Err(access::DENIED.into());
    }
    let manager = debug::manager(dir)?;
    if scope == "project.query" && matches!(action, "list" | "reload") {
        body["readOnly"] = json!(true);
    }
    match action {
        "list" => {
            let offset = body["offset"].as_u64().unwrap_or(0) as usize;
            let list = manager
                .authorized_mcp(accounts, owner, "list", body)
                .await?;
            Ok(inventory_page(list, offset, "projects"))
        }
        "environment" => {
            let offset = body["offset"].as_u64().unwrap_or(0) as usize;
            body.as_object_mut().unwrap().remove("offset");
            let state = manager
                .authorized_mcp(accounts, owner, action, body)
                .await?;
            if state.get("tools").is_some() {
                Ok(inventory_page(state, offset, "tools"))
            } else {
                Ok(state)
            }
        }
        "details" => {
            let mut info = manager
                .authorized_mcp(accounts, owner, "status", body)
                .await?;
            let params = json!({"id":info["id"],"root":info["root"],"revision":info["revision"],"readOnly":true});
            info["values"] = manager
                .authorized_mcp(accounts, owner, "editValues", params)
                .await?;
            Ok(info)
        }
        "wait" => wait(&manager, accounts, owner, body).await,
        "logs" => {
            if body.get("limit").is_none() {
                body["limit"] = json!(100);
            }
            let reverse = body.get("before").is_some() || body.get("after").is_none();
            let mut result = manager
                .authorized_mcp(accounts, owner, action, body)
                .await?;
            // Do not let a large page hide its cursor in a generic text preview.
            result.as_object_mut().unwrap().remove("project");
            bound_lines(&mut result, reverse);
            Ok(result)
        }
        _ => manager.authorized_mcp(accounts, owner, action, body).await,
    }
}

// Keep IDs, bindings and job progress usable instead of returning a text preview.
// Each page advances both lists; either may be empty on the last page.
fn inventory_page(mut list: Value, offset: usize, items: &str) -> Value {
    let mut total = 0;
    let mut count = 100;
    for k in ["roots", items] {
        let Some(rows) = list.get_mut(k).and_then(Value::as_array_mut) else {
            continue;
        };
        total = total.max(rows.len());
        rows.drain(..offset.min(rows.len()));
        rows.truncate(count);
        if k == "projects" {
            for row in rows.iter_mut() {
                let normal = &row["normalRun"];
                let debug = &row["debugRun"];
                *row = json!({"id":row["id"],"root":row["root"],"name":row["name"],"module":row["module"],
                    "mainClass":row["mainClass"],"revision":row["revision"],"normalStatus":normal["status"],"debugStatus":debug["status"]});
            }
        }
        let mut size = 0;
        for (i, row) in rows.iter().enumerate() {
            size += row.to_string().len() + 1;
            if i > 0 && size > 42000 {
                count = i;
                break;
            }
        }
    }
    for k in ["roots", items] {
        if let Some(rows) = list.get_mut(k).and_then(Value::as_array_mut) {
            rows.truncate(count);
        }
    }
    if offset.saturating_add(count) < total {
        list["nextOffset"] = json!(offset + count);
    }
    if list["warnings"].to_string().len() > 8000 {
        list["warnings"] = json!(["部分项目配置加载失败，详情请查看项目运行页面"]);
    }
    list
}

fn bound_lines(result: &mut Value, reverse: bool) {
    let Some(lines) = result["lines"].as_array_mut() else {
        return;
    };
    let mut budget = 88_000;
    let mut kept = 0;
    for pos in 0..lines.len() {
        let index = if reverse { lines.len() - pos - 1 } else { pos };
        let cost = lines[index].to_string().len() + 1;
        if cost > budget {
            if kept == 0 {
                let line = &mut lines[index];
                let preview: String = line["text"]
                    .as_str()
                    .unwrap_or_default()
                    .chars()
                    .take(12_000)
                    .collect();
                line["text"] = json!(preview);
                line["truncated"] = json!(true);
                kept = 1;
            }
            break;
        }
        kept += 1;
        budget -= cost;
    }
    if kept < lines.len() {
        if reverse {
            lines.drain(..lines.len() - kept);
        } else {
            lines.truncate(kept);
        }
        result[if reverse { "hasOlder" } else { "hasNewer" }] = json!(true);
    }
}

fn reached(run: &Value, until: &str) -> bool {
    let status = run["status"].as_str().unwrap_or("");
    match until {
        "ready" => {
            status == "running"
                && run["paused"] != true
                && (run["ready"] == true
                    || (run["springBoot"] == false && run["launching"] == false))
        }
        "finished" | "stopped" => matches!(status, "idle" | "stopped" | "failed"),
        _ => false,
    }
}
async fn wait(
    manager: &Manager,
    accounts: &Service,
    owner: &str,
    body: Value,
) -> Result<Value, String> {
    let deadline = tokio::time::Instant::now()
        + Duration::from_millis(body["timeoutMs"].as_u64().unwrap_or(5000).clamp(1, 30000));
    let mode = if body["mode"] == "debug" {
        "debugRun"
    } else {
        "normalRun"
    };
    let until = body["until"].as_str().ok_or("请指定等待目标")?;
    let input = json!({"id":body["id"]});
    loop {
        let project = manager
            .authorized_mcp(accounts, owner, "status", input.clone())
            .await?;
        let run = &project[mode];
        let matched = reached(run, until);
        let terminal = reached(run, "finished") || (until == "ready" && run["paused"] == true);
        if matched || terminal || tokio::time::Instant::now() >= deadline {
            return Ok(json!({"matched":matched,"timedOut":!matched && !terminal,"instance":run}));
        }
        tokio::time::sleep_until(
            deadline.min(tokio::time::Instant::now() + Duration::from_millis(250)),
        )
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pagination_keeps_the_requested_end_and_cursor() {
        for reverse in [false, true] {
            let mut page = json!({"lines":[{"seq":1,"text":"a".repeat(50000)},{"seq":2,"text":"b".repeat(50000)}]});
            bound_lines(&mut page, reverse);
            assert_eq!(page["lines"].as_array().unwrap().len(), 1);
            assert_eq!(page["lines"][0]["seq"], if reverse { 2 } else { 1 });
            assert_eq!(page[if reverse { "hasOlder" } else { "hasNewer" }], true);
        }
    }
    #[test]
    fn wait_distinguishes_restarting_and_ready() {
        assert!(!reached(
            &json!({"status":"stopping","ready":true}),
            "ready"
        ));
        assert!(!reached(
            &json!({"status":"running","launching":true}),
            "ready"
        ));
        assert!(reached(&json!({"status":"running","ready":true}), "ready"));
        assert!(reached(&json!({"status":"stopped"}), "finished"));
        assert!(!reached(
            &json!({"status":"running","paused":true,"launching":false,"springBoot":false}),
            "ready"
        ));
        assert!(!reached(
            &json!({"status":"running","springBoot":true,"launching":false,"ready":false}),
            "ready"
        ));
        assert!(reached(
            &json!({"status":"running","springBoot":false,"launching":false}),
            "ready"
        ));
    }
    #[test]
    fn project_pages_keep_ids() {
        let list = json!({"roots":["/tmp"],"projects":(0..130).map(|id|json!({"id":id})).collect::<Vec<_>>()});
        let first = inventory_page(list.clone(), 0, "projects");
        assert_eq!(first["nextOffset"], 100);
        let last = inventory_page(list, 100, "projects");
        assert_eq!(last["projects"][29]["id"], 129);
        assert!(last.get("nextOffset").is_none());
    }

    #[test]
    fn tool_pages_preserve_job_and_bindings_with_long_paths() {
        let tools: Vec<_> = (0..130)
            .map(|id| json!({"id":id,"home":"x".repeat(1500)}))
            .collect();
        let state = json!({"job":{"id":"scan"},"profile":"jdk","tools":tools});
        let mut offset = 0;
        loop {
            let page = inventory_page(state.clone(), offset, "tools");
            assert!(page.to_string().len() < 96_000);
            assert_eq!(page["job"]["id"], "scan");
            assert_eq!(page["profile"], "jdk");
            assert_eq!(page["tools"][0]["id"], offset);
            offset += page["tools"].as_array().unwrap().len();
            if page.get("nextOffset").is_none() {
                break;
            }
            assert_eq!(page["nextOffset"], offset);
        }
        assert_eq!(offset, 130);
    }
}
