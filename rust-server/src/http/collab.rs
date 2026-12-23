use super::{shares::Access, workspace_store, Storage};
use crate::accounts::{HttpGrants, SharedResource};
use serde_json::{json, Value};
use std::collections::BTreeMap;

fn grant(row: &SharedResource) -> Value {
    json!({"id":row.id,"owner":row.owner,"by":row.shared_by,"resourceId":row.resource_id,
           "editor":row.editor,"delegate":row.can_delegate})
}

async fn public(
    root: &Storage,
    grants: &HttpGrants,
    rows: &[&SharedResource],
    body: Value,
) -> Result<Value, String> {
    let first = rows.first().ok_or("没有该用户的 HTTP 共享权限")?;
    let store = match &first.workspace {
        Some(ws) => workspace_store(ws).await?,
        None => root.clone(),
    };
    let mut request = json!({"op":"httpPublic","actor":grants.actor,"actorName":grants.actor_name,
                             "httpAccess":rows.iter().map(|r|grant(r)).collect::<Vec<_>>()});
    request["body"] = body;
    store.call(request).await
}

// Only this bridge builds the worker envelope. A worker never waits for
// another worker, even when a submission needs both private and public data.
pub(super) async fn call(access: Access, store: &Storage, mut req: Value) -> Result<Value, String> {
    let grants = access
        .access
        .ok_or("缺少 HTTP 账号信息")?
        .http_grants()
        .await?;
    let mut groups = BTreeMap::new();
    for row in &grants.rows {
        groups
            .entry(row.owner.as_str())
            .or_insert_with(Vec::new)
            .push(row);
    }
    let collab = req["method"] == "POST"
        && req["path"]
            .as_str()
            .is_some_and(|p| p.trim_end_matches('/') == "httpClient/collab");
    let hydrate = (req["method"] == "GET"
        && req["path"].as_str().is_some_and(|p| {
            matches!(
                p.trim_end_matches('/'),
                "httpClient/collections" | "httpClient/environments" | "httpClient/envVarMatrix"
            )
        }))
        || (collab
            && matches!(
                req["body"]["action"].as_str(),
                Some("overview" | "resources")
            ));
    let target = if collab {
        if !req["body"]["owner"].is_null() && !req["body"]["owner"].is_string() {
            return Err("无效的 HTTP 资源持有人".into());
        }
        match req["body"]["owner"].as_str() {
            Some(owner) if owner != grants.actor && !owner.is_empty() => {
                let (owner, rows) = groups
                    .get_key_value(owner)
                    .ok_or("没有该用户的 HTTP 共享权限")?;
                if matches!(
                    req["body"]["action"].as_str(),
                    None | Some("status" | "read")
                ) {
                    return Err("无效的 HTTP 协作操作".into());
                }
                Some((*owner, rows))
            }
            _ => None,
        }
    } else {
        None
    };
    req["actor"] = json!(grants.actor);
    req["actorName"] = json!(grants.actor_name);
    req["httpAccess"] = Value::Array(grants.rows.iter().map(grant).collect());
    req["httpStatus"] = json!({});
    for (owner, rows) in &groups {
        let mut status = public(
            &access.root,
            &grants,
            rows,
            json!({"owner":owner,"action":"status","hydrate":hydrate}),
        )
        .await?;
        if status["response"]["success"] != true {
            return Ok(status);
        }
        req["httpStatus"][*owner] = status["response"]["result"].take();
    }
    let Some((owner, rows)) = target else {
        return store.call(req).await;
    };
    let submit = req["body"]["action"] == "submit";
    let mut body = req["body"].clone();
    if submit {
        body["action"] = json!("read");
    }
    let mut data = public(&access.root, &grants, rows, body).await?;
    if data["response"]["success"] != true {
        return Ok(data);
    }
    req["publicData"] = data["response"]["result"].take();
    let mut packet = store.call(req).await?;
    if !submit || packet["response"]["success"] != true {
        return Ok(packet);
    }
    let mut payload = packet["response"]["result"].take();
    if !payload.is_object() {
        return Err("无效的 HTTP 提交数据".into());
    }
    payload["action"] = json!("submit");
    payload["owner"] = json!(owner);
    public(&access.root, &grants, rows, payload).await
}
