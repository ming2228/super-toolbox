// Resolve references in the owner's storage worker. No owner data is written
// to the recipient's SQLite database or retained by their HttpState.
use super::{workspace_store, Storage, Workspace};
use crate::accounts::SharedResource;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
};

pub(super) struct Access {
    pub root: Storage,
    pub access: Option<crate::accounts::ShareAccess>,
}

async fn fetch(
    root: &Storage,
    workspace: Option<&Workspace>,
    kind: &str,
    ids: &[&str],
    secrets: bool,
) -> Result<Vec<Value>, String> {
    let store = match workspace {
        Some(ws) => workspace_store(ws).await?,
        None => root.clone(),
    };
    let mut packet = store
        .call(json!({"op":"shareResources","body":{"kind":kind,"ids":ids,"secrets":secrets}}))
        .await?;
    match packet["response"]["result"].take() {
        Value::Array(rows) => Ok(rows),
        _ => Err("无法读取共享连接".into()),
    }
}

pub(crate) async fn validate_resources(
    root: &Storage,
    workspace: Option<&Workspace>,
    kind: &str,
    ids: &[&str],
) -> Result<(), String> {
    let kind = match kind {
        "http" | "httpEditor" => {
            if !ids.iter().all(
                |id| matches!(id.split_once(':'), Some(("c" | "f" | "r", key)) if !key.is_empty()),
            ) {
                return Err("请选择有效的 HTTP 资源".into());
            }
            "http"
        }
        other => other,
    };
    if matches!(kind, "mysql" | "redis" | "cos" | "http")
        && ids
            .iter()
            .all(|id| !id.is_empty() && !id.starts_with("share-"))
    {
        let rows = fetch(root, workspace, kind, ids, false).await?;
        let present: HashSet<_> = rows.iter().filter_map(|row| row["id"].as_str()).collect();
        if ids.iter().all(|id| present.contains(id)) {
            return Ok(());
        }
    }
    if kind == "http" {
        return Err("HTTP 资源不存在或未发布".into());
    }
    Err("请选择自己的有效连接".into())
}

impl Access {
    pub async fn resolve(
        self,
        path: &str,
        method: &str,
        body: &Value,
    ) -> Result<Vec<Value>, String> {
        let mut parts = path.trim_end_matches('/').split('/');
        let kind = match parts.next() {
            Some("redis") => "redis",
            Some("databaseManager") => "mysql",
            Some("tencentCos") => "cos",
            _ => return Ok(vec![]),
        };
        let route = parts.next().unwrap_or_default();
        let id = parts.next();
        let mut selected = HashSet::new();
        let public = match (kind, route, id, method) {
            (_, "connections", None, "GET")
            | ("redis", "config", Some("status"), "GET")
            | ("mysql", "workspace-tabs" | "query-consoles", _, _) => true,
            ("redis", "batch", None | Some("force"), "POST") => {
                let entries = if id.is_none() { "targets" } else { "items" };
                for item in body[entries].as_array().into_iter().flatten() {
                    if let Some(key) = item["connectionId"].as_str() {
                        selected.insert(key);
                    }
                }
                false
            }
            ("cos", "connections", _, _) => return Ok(vec![]),
            ("cos", _, _, "POST") => {
                if let Some(key) = body["connectionId"].as_str() {
                    selected.insert(key);
                }
                false
            }
            (_, "connections", Some(key), _) => {
                let op = parts.next();
                if op.is_none() || (kind == "redis" && matches!(op, Some("update" | "delete"))) {
                    return Ok(vec![]);
                }
                selected.insert(key.split("::db:").next().unwrap_or(key));
                false
            }
            _ => return Ok(vec![]),
        };
        selected.retain(|id| id.starts_with("share-"));
        if !public && selected.is_empty() {
            return Ok(vec![]);
        }
        let mut groups: BTreeMap<Option<&Path>, Vec<&SharedResource>> = BTreeMap::new();
        let grants = match self.access {
            Some(access) => access.resolve(kind).await?,
            None => vec![],
        };
        for grant in &grants {
            if public || selected.contains(grant.id.as_str()) {
                groups
                    .entry(grant.workspace.as_ref().map(|ws| ws.dir.as_path()))
                    .or_default()
                    .push(grant);
            }
        }
        let mut result = vec![];
        for grants in groups.values() {
            let ids: Vec<_> = grants.iter().map(|g| g.resource_id.as_str()).collect();
            let rows = match fetch(
                &self.root,
                grants[0].workspace.as_ref(),
                kind,
                &ids,
                !public,
            )
            .await
            {
                Ok(rows) => rows,
                Err(_) if public => continue,
                Err(e) => return Err(e),
            };
            for grant in grants {
                if let Some(row) = rows.iter().find(|row| row["id"] == grant.resource_id) {
                    selected.remove(grant.id.as_str());
                    result.push(json!({"kind":kind,"id":grant.id,"sharedBy":grant.shared_by,"canDelegate":grant.can_delegate,"resource":row}));
                }
            }
        }
        if !selected.is_empty() {
            return Err("共享连接已失效或无权使用，请刷新连接列表".into());
        }
        Ok(result)
    }
}
