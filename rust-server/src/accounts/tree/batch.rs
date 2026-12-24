use super::{
    field,
    shares::{feature, RoleShare, Share},
    Tree,
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

impl Tree {
    // One stable connection handle per sender, recipient and resource. The
    // handle survives removal of any one source while another still applies.
    pub(in crate::accounts) fn sync_shares(&mut self) {
        self.role_shares.retain(|r| {
            feature(&r.kind).is_some()
                && self
                    .roles
                    .iter()
                    .any(|role| role.id == r.role_id && role.owner_id == r.by)
        });
        // A dynamic role still exists while a former member is outside
        // the subtree. Keep that suspended handle for dependent reshares.
        let mut previous = HashMap::new();
        let mut descendants = HashMap::new();
        let mut index = HashMap::new();
        for (i, s) in self.shares.iter_mut().enumerate() {
            for role in s.roles.keys() {
                previous
                    .entry((role.clone(), s.kind.clone(), s.resource_id.clone()))
                    .or_insert_with(Vec::new)
                    .push(s.to.clone());
            }
            s.roles.clear();
            index.insert(
                (
                    s.by.clone(),
                    s.to.clone(),
                    s.kind.clone(),
                    s.resource_id.clone(),
                ),
                i,
            );
        }
        for r in &self.role_shares {
            for g in self.grants.iter().filter(|g| {
                g.by == r.by
                    && g.role_id.as_ref() == Some(&r.role_id)
                    && !r.excluded_grants.contains(&g.id)
            }) {
                let targets: Vec<_> = match &g.to {
                    Some(to) => vec![to],
                    None => {
                        let members = descendants.entry(&g.by).or_insert_with(|| {
                            self.users
                                .keys()
                                .filter(|id| self.below(id, &g.by))
                                .cloned()
                                .collect::<std::collections::BTreeSet<_>>()
                        });
                        let extra = previous
                            .get(&(r.role_id.clone(), r.kind.clone(), r.resource_id.clone()))
                            .into_iter()
                            .flatten()
                            .filter(|id| !members.contains(*id));
                        members.iter().chain(extra).collect()
                    }
                };
                for to in targets {
                    let key = (
                        r.by.clone(),
                        to.clone(),
                        r.kind.clone(),
                        r.resource_id.clone(),
                    );
                    let i = *index.entry(key).or_insert_with(|| {
                        self.shares
                            .push(Share::new(&r.by, to, &r.kind, &r.resource_id));
                        self.shares.len() - 1
                    });
                    self.shares[i].roles.insert(r.role_id.clone(), r.delegate);
                }
            }
        }
        self.shares.retain(|s| s.direct || !s.roles.is_empty());
        self.prune_shares();
        let retained: HashSet<_> = self.shares.iter().map(|s| s.id.as_str()).collect();
        self.role_shares.retain(|r| {
            r.resource_id
                .strip_prefix("share-")
                .is_none_or(|id| retained.contains(id))
        });
    }

    // Called on the transaction's private tree. Never interpret a missing
    // delegate field as a revocation, and never replace untouched grants.
    pub(super) fn batch_shares(
        &mut self,
        actor: &str,
        changes: &Value,
        editing: Option<&str>,
    ) -> Result<(), String> {
        let changes = changes.as_array().ok_or("共享变更格式错误")?;
        let mut seen = HashSet::new();
        let mut delegable = HashMap::new();
        let direct: HashMap<_, _> = self
            .shares
            .iter()
            .enumerate()
            .filter(|(_, s)| s.by == actor && !s.to.is_empty())
            .map(|(i, s)| ((s.to.clone(), s.kind.clone(), s.resource_id.clone()), i))
            .collect();
        for change in changes {
            let kind = field(change, "kind")?;
            let f = feature(kind).ok_or("不支持共享该类型")?;
            let resource = field(change, "resourceId")?;
            let delegate = match change.get("delegate") {
                Some(Value::Null) => None,
                Some(Value::Bool(v)) => Some(*v),
                _ => return Err("请指定是否允许转共享".into()),
            };
            if delegate.is_some() {
                if !self.allows(actor, f) {
                    return Err("没有对应功能权限".into());
                }
                if let Some(id) = resource.strip_prefix("share-") {
                    let ids = delegable.entry(kind).or_insert_with(|| {
                        let active = self.active_shares(kind);
                        self.shares
                            .iter()
                            .filter(|s| {
                                s.to == actor
                                    && s.can_delegate()
                                    && active.contains_key(s.id.as_str())
                            })
                            .map(|s| s.id.clone())
                            .collect::<HashSet<_>>()
                    });
                    if !ids.contains(id) {
                        return Err("无权转共享该连接".into());
                    }
                }
            }
            let role = match (editing, change.get("roleId"), change.get("to")) {
                (Some(id), None, None) => Some(id),
                (None, Some(_), None) => Some(field(change, "roleId")?),
                (None, None, Some(_)) => None,
                _ => return Err("请选择一个共享对象".into()),
            };
            let target = match role {
                Some(id) => id,
                None => field(change, "to")?,
            };
            if !seen.insert((role.is_some(), target, kind, resource)) {
                return Err("重复的共享变更".into());
            }
            if let Some(id) = role {
                self.roles
                    .iter()
                    .find(|r| r.owner_id == actor && r.id == id)
                    .ok_or("无权编辑此角色")?;
                // Changing delegation cannot reactivate recipients excluded at migration.
                if let Some(index) = self
                    .role_shares
                    .iter()
                    .position(|r| r.role_id == id && r.kind == kind && r.resource_id == resource)
                {
                    if let Some(delegate) = delegate {
                        self.role_shares[index].delegate = delegate;
                    } else {
                        self.role_shares.remove(index);
                    }
                } else if let Some(delegate) = delegate {
                    self.role_shares.push(RoleShare {
                        by: actor.into(),
                        role_id: id.into(),
                        excluded_grants: Default::default(),
                        kind: kind.into(),
                        resource_id: resource.into(),
                        delegate,
                    });
                }
            } else {
                if delegate.is_some() && (!self.below(target, actor) || !self.allows(target, f)) {
                    return Err("只能共享给拥有对应功能权限的可用下级".into());
                }
                if let Some(&index) =
                    direct.get(&(target.to_owned(), kind.to_owned(), resource.to_owned()))
                {
                    let s = &mut self.shares[index];
                    s.suspended_direct &= s.direct && delegate.is_some();
                    s.direct = delegate.is_some();
                    s.delegate = delegate.unwrap_or(false);
                } else if let Some(delegate) = delegate {
                    let mut s = Share::new(actor, target, kind, resource);
                    s.direct = true;
                    s.delegate = delegate;
                    self.shares.push(s);
                }
            }
        }
        Ok(())
    }
}

impl Share {
    fn new(by: &str, to: &str, kind: &str, resource: &str) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            by: by.into(),
            to: to.into(),
            kind: kind.into(),
            resource_id: resource.into(),
            direct: false,
            suspended_direct: false,
            delegate: false,
            roles: Default::default(),
        }
    }
}
