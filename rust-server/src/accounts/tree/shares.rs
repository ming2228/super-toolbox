use super::{field, Tree, ROOT};
use crate::accounts::{err, keys, Accounts, Workspace};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Share {
    pub(super) id: String,
    pub(super) by: String,
    pub(super) to: String,
    pub(super) kind: String,
    // Always relative to the sender: either their own ID or share-<parent>.
    pub(super) resource_id: String,
    #[serde(default = "legacy_direct")]
    pub(super) direct: bool,
    #[serde(default)]
    pub(super) suspended_direct: bool,
    #[serde(default)]
    pub(super) roles: std::collections::BTreeMap<String, bool>,
    pub(super) delegate: bool,
}

fn legacy_direct() -> bool {
    true
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RoleShare {
    pub(super) by: String,
    pub(super) role_id: String,
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    pub(super) excluded_grants: std::collections::BTreeSet<String>,
    pub(super) kind: String,
    pub(super) resource_id: String,
    pub(super) delegate: bool,
}

impl Share {
    pub(super) fn can_delegate(&self) -> bool {
        (self.direct && !self.suspended_direct && self.delegate) || self.roles.values().any(|v| *v)
    }
}

#[derive(Clone)]
pub(crate) struct SharedResource {
    pub id: String,
    pub resource_id: String,
    pub shared_by: String,
    pub owner: String,
    pub editor: bool,
    pub can_delegate: bool,
    pub workspace: Option<Workspace>,
}

pub(super) fn feature(kind: &str) -> Option<&'static str> {
    match kind {
        "http" | "httpEditor" => Some("http-client"),
        "mysql" => Some("database-manager"),
        "redis" => Some("redis"),
        "cos" => Some("tencent-cos"),
        _ => None,
    }
}

// An editor can issue a usage grant. A usage grant can only issue usage
// grants, even if its original owner issued an editor grant upstream.
fn supports(source: &str, requested: &str) -> bool {
    source == requested || (source == "httpEditor" && requested == "http")
}

impl Tree {
    // The old account tree could retain a suspended share after losing a
    // feature. Opening that feature must never reactivate a dormant source.
    pub(super) fn migrate_shares(&mut self) {
        let entitled = |id: &str, f: &str| {
            id == ROOT
                || self
                    .grants
                    .iter()
                    .any(|g| g.sources.contains_key(f) && self.covers(g, id))
        };
        let suspended: HashSet<_> = self
            .shares
            .iter()
            .filter(|s| {
                s.direct
                    && feature(&s.kind).is_some_and(|f| !entitled(&s.by, f) || !entitled(&s.to, f))
            })
            .map(|s| s.id.clone())
            .collect();
        for share in &mut self.shares {
            share.suspended_direct = suspended.contains(&share.id);
        }
        for entry in &mut self.role_shares {
            if let Some(f) = feature(&entry.kind) {
                entry.excluded_grants.extend(
                    self.grants
                        .iter()
                        .filter(|g| {
                            g.role_id.as_deref() == Some(&entry.role_id)
                                && !g.sources.contains_key(f)
                        })
                        .map(|g| g.id.clone()),
                );
            }
        }
    }

    // Parents are always appended before their children. Each active grant
    // resolves to its original owner without copying any connection data.
    pub(super) fn active_shares(&self, kind: &str) -> HashMap<&str, &Share> {
        let mut active = HashMap::new();
        let Some(feature) = feature(kind) else {
            return active;
        };
        let mut delegable = HashMap::new();
        for share in self.shares.iter().filter(|s| supports(&s.kind, kind)) {
            if (share.suspended_direct && share.roles.is_empty())
                || !self.below(&share.to, &share.by)
                || !self.allows(&share.by, feature)
                || !self.allows(&share.to, feature)
            {
                continue;
            }
            let origin = match share.resource_id.strip_prefix("share-") {
                None => share,
                Some(id) => {
                    let Some(&(source, parent_kind)) = delegable.get(&(id, share.by.as_str()))
                    else {
                        continue;
                    };
                    if !supports(parent_kind, &share.kind) {
                        continue;
                    }
                    source
                }
            };
            active.insert(share.id.as_str(), origin);
            if share.can_delegate() {
                delegable.insert(
                    (share.id.as_str(), share.to.as_str()),
                    (origin, share.kind.as_str()),
                );
            }
        }
        active
    }

    // Retire only sessions that lost their authorization, including child
    // grants. Unrelated private transactions must remain untouched.
    pub(crate) fn lost_connections(&self, next: &Tree) -> Vec<(&str, String)> {
        let mut lost = Vec::new();
        for kind in ["mysql", "redis"] {
            let before = self.active_shares(kind);
            if before.is_empty() {
                continue;
            }
            let after = next.active_shares(kind);
            for share in &self.shares {
                if before.contains_key(share.id.as_str()) && !after.contains_key(share.id.as_str())
                {
                    lost.push((share.to.as_str(), format!("share-{}", share.id)));
                }
            }
        }
        lost
    }

    pub(super) fn share(&mut self, actor: &str, body: &Value) -> Result<(), String> {
        let kind = field(body, "kind")?;
        let to = field(body, "to")?;
        let resource = field(body, "resourceId")?;
        let delegate = body["delegate"].as_bool().ok_or("请指定是否允许转共享")?;
        if self.shares.iter().any(|s| {
            s.direct && s.by == actor && s.to == to && s.kind == kind && s.resource_id == resource
        }) {
            return Err("已向该用户共享此连接".into());
        }
        self.batch_shares(
            actor,
            &json!([{"to":to,"kind":kind,"resourceId":resource,"delegate":delegate}]),
            None,
        )
    }

    pub(super) fn revoke_share(&mut self, actor: &str, id: &str) -> Result<(), String> {
        let index = self
            .shares
            .iter()
            .position(|s| s.direct && s.by == actor && s.id == id)
            .ok_or("无权撤销此共享")?;
        self.shares[index].direct = false;
        self.shares[index].suspended_direct = false;
        self.shares[index].delegate = false;
        Ok(())
    }

    pub(super) fn prune_shares(&mut self) {
        let mut retained = HashSet::new();
        self.shares.retain(|s| {
            self.users.contains_key(&s.by)
                && self.users.contains_key(&s.to)
                && s.resource_id
                    .strip_prefix("share-")
                    .is_none_or(|id| retained.contains(id))
                && retained.insert(s.id.clone())
        });
    }

    pub(super) fn share_snapshot(&self, actor: &str) -> Vec<Value> {
        let mut active = HashMap::new();
        let mut rows = vec![];
        let names: HashMap<_, _> = self.roles.iter().map(|r| (&r.id, &r.name)).collect();
        for s in self
            .shares
            .iter()
            .filter(|s| s.by == actor || s.to == actor)
        {
            let available = active
                .entry(s.kind.as_str())
                .or_insert_with(|| self.active_shares(&s.kind));
            let incoming = s.to == actor;
            let resource = if incoming {
                format!("share-{}", s.id)
            } else {
                s.resource_id.clone()
            };
            let mut row = json!({"id":s.id,"kind":s.kind,"resourceId":resource,"by":s.by,"to":s.to,
                "byName":self.username(&s.by),"toName":self.username(&s.to),"delegate":s.delegate,
                "active":available.contains_key(s.id.as_str())});
            if !available.contains_key(s.id.as_str()) {
                row["reason"] = json!(if !self.active(&s.by) || !self.active(&s.to) {
                    "账号不可用"
                } else if !self.below(&s.to, &s.by) {
                    "上下级关系已变更"
                } else if feature(&s.kind)
                    .is_some_and(|f| !self.allows(&s.by, f) || !self.allows(&s.to, f))
                {
                    "缺少功能权限"
                } else {
                    "上游转共享不可用"
                });
            }
            if s.direct {
                let mut direct = row.clone();
                if s.suspended_direct {
                    direct["active"] = json!(false);
                    direct["reason"] = json!("旧共享已暂停，请重新授权");
                }
                rows.push(direct);
            }
            if incoming && self.below(actor, &s.by) {
                for (role, delegate) in &s.roles {
                    row["id"] = json!(format!("{}:{}", s.id, role));
                    row["roleId"] = json!(role);
                    row["roleName"] = json!(names.get(role));
                    row["delegate"] = json!(delegate);
                    rows.push(row.clone());
                }
            }
        }
        for r in self.role_shares.iter().filter(|r| r.by == actor) {
            let available = active
                .entry(r.kind.as_str())
                .or_insert_with(|| self.active_shares(&r.kind));
            let ok = feature(&r.kind).is_some_and(|f| self.allows(actor, f))
                && r.resource_id.strip_prefix("share-").is_none_or(|id| {
                    available.contains_key(id)
                        && self
                            .shares
                            .iter()
                            .any(|s| s.id == id && s.to == actor && s.can_delegate())
                });
            let name = names.get(&r.role_id);
            let mut row = json!({"id":format!("{}:{}:{}",r.role_id,r.kind,r.resource_id),"kind":r.kind,
                "resourceId":r.resource_id,"by":actor,"byName":self.username(actor),"to":"","toName":name,
                "roleId":r.role_id,"roleName":name,"delegate":r.delegate,"active":ok});
            if !ok {
                row["reason"] = json!("功能权限或上游转共享不可用");
            }
            rows.push(row);
        }
        rows
    }
}

impl Accounts {
    pub(crate) fn shared_resources(
        &self,
        actor: &str,
        kind: &str,
    ) -> Result<Vec<SharedResource>, String> {
        let mut incoming = self
            .tree
            .shares
            .iter()
            .filter(|s| s.to == actor && supports(&s.kind, kind))
            .peekable();
        if incoming.peek().is_none() {
            return Ok(Vec::new());
        }
        let active = self.tree.active_shares(kind);
        let mut resources = Vec::new();
        let mut owners = HashMap::new();
        for s in incoming {
            let Some(origin) = active.get(s.id.as_str()) else {
                continue;
            };
            let workspace = if origin.by == ROOT {
                None
            } else {
                let owner = owners.entry(&origin.by).or_insert_with(|| {
                    if let Some((ws, last)) =
                        self.workspaces.lock().map_err(err)?.get_mut(&origin.by)
                    {
                        *last = Some(std::time::Instant::now());
                        return Ok(ws.clone());
                    }
                    let db = self.db.lock().map_err(err)?;
                    let key = keys::recover(&db, &self.master, &origin.by)?;
                    self.workspace(&origin.by, key, true)
                });
                let Ok(ws) = owner else { continue };
                Some(ws.clone())
            };
            resources.push(SharedResource {
                id: format!("share-{}", s.id),
                resource_id: origin.resource_id.clone(),
                shared_by: self.tree.username(&s.by).unwrap_or_default(),
                owner: origin.by.clone(),
                editor: s.kind == "httpEditor",
                can_delegate: s.can_delegate(),
                workspace,
            });
        }
        Ok(resources)
    }
}
