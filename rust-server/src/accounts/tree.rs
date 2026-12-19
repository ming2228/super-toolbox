use super::FEATURES;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

const ROOT: &str = "root";

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Tree {
    users: BTreeMap<String, User>,
    roles: Vec<Role>,
    grants: Vec<Grant>,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct User {
    username: String,
    parent_id: Option<String>,
    custodian_id: Option<String>,
    deleted: bool,
    disabled: bool,
}

impl Default for Tree {
    fn default() -> Self {
        let root = User {
            username: ROOT.into(),
            ..Default::default()
        };
        Self {
            users: BTreeMap::from([(ROOT.into(), root)]),
            roles: vec![],
            grants: vec![],
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Item {
    feature: String,
    #[serde(default)]
    delegate: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Role {
    id: String,
    owner_id: String,
    name: String,
    items: Vec<Item>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Grant {
    id: String,
    by: String,
    to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    role_id: Option<String>,
    #[serde(flatten)]
    item: Option<Item>,
    // Delegating grant IDs captured when each feature was issued.
    sources: BTreeMap<String, BTreeSet<String>>,
}

fn field<'a>(body: &'a Value, key: &str) -> Result<&'a str, String> {
    body[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("缺少有效的 {key}"))
}

impl Tree {
    pub fn username(&self, id: &str) -> Option<String> {
        self.users.get(id).map(|u| u.username.clone())
    }

    pub fn id_by_name(&self, username: &str) -> Option<String> {
        self.users
            .iter()
            .find(|(_, u)| u.username.eq_ignore_ascii_case(username))
            .map(|(id, _)| id.clone())
    }

    // Custody preserves management scope while an orphan waits for reassignment.
    fn ancestors<'a>(&'a self, id: &str) -> impl Iterator<Item = &'a str> {
        let parent = |u: &'a User| u.parent_id.as_deref().or(u.custodian_id.as_deref());
        std::iter::successors(self.users.get(id).and_then(parent), move |p| {
            self.users.get(*p).and_then(parent)
        })
        .take(self.users.len())
    }

    pub(super) fn below(&self, id: &str, ancestor: &str) -> bool {
        self.ancestors(id).any(|p| p == ancestor)
    }

    pub fn active(&self, id: &str) -> bool {
        let ready = |u: &User| !u.disabled && !u.deleted && u.custodian_id.is_none();
        self.users.get(id).is_some_and(ready)
            && self
                .ancestors(id)
                .all(|p| self.users.get(p).is_some_and(ready))
    }

    fn items<'a>(&'a self, grant: &'a Grant) -> &'a [Item] {
        match &grant.role_id {
            Some(id) => self
                .roles
                .iter()
                .find(|r| r.id == *id && r.owner_id == grant.by)
                .map_or(&[], |r| r.items.as_slice()),
            None => grant.item.as_slice(),
        }
    }

    fn covers(&self, grant: &Grant, id: &str) -> bool {
        grant.to.as_deref().is_none_or(|to| to == id) && self.below(id, &grant.by)
    }

    fn sources(&self, id: &str, feature: &str) -> BTreeSet<String> {
        self.grants
            .iter()
            .filter(|g| {
                g.sources.contains_key(feature)
                    && self.covers(g, id)
                    && self
                        .items(g)
                        .iter()
                        .any(|i| i.delegate && i.feature == feature)
            })
            .map(|g| g.id.clone())
            .collect()
    }

    pub fn allows(&self, id: &str, feature: &str) -> bool {
        FEATURES.contains(&feature)
            && self.active(id)
            && (id == ROOT
                || self
                    .grants
                    .iter()
                    .any(|g| g.sources.contains_key(feature) && self.covers(g, id)))
    }

    // Rebuild top-down so every source has already been checked. Suspension
    // suppresses use only. Losing the last original source ends a delegation.
    fn reconcile(&mut self) {
        let mut pending = std::mem::take(&mut self.grants);
        pending.sort_by_cached_key(|g| self.ancestors(&g.by).count());
        for mut g in pending {
            if !self.users.contains_key(&g.by)
                || g.to.as_ref().is_some_and(|id| !self.below(id, &g.by))
            {
                continue;
            }
            let items = self.items(&g).to_vec();
            g.sources.retain(|feature, ids| {
                if !items.iter().any(|i| &i.feature == feature) {
                    return false;
                }
                if g.by == ROOT {
                    return true;
                }
                let available = self.sources(&g.by, feature);
                ids.retain(|id| available.contains(id));
                !ids.is_empty()
            });
            if !g.sources.is_empty() {
                self.grants.push(g);
            }
        }
    }

    fn validate(
        &self,
        actor: &str,
        items: &[Item],
    ) -> Result<BTreeMap<String, BTreeSet<String>>, String> {
        let mut sources = BTreeMap::new();
        for item in items {
            let ids = self.sources(actor, &item.feature);
            if !FEATURES.contains(&item.feature.as_str()) || (actor != ROOT && ids.is_empty()) {
                return Err("无权授予该功能".into());
            }
            if sources.insert(item.feature.clone(), ids).is_some() {
                return Err("功能重复".into());
            }
        }
        if sources.is_empty() {
            return Err("请选择功能".into());
        }
        Ok(sources)
    }

    fn save_role(&mut self, actor: &str, body: &Value) -> Result<(), String> {
        let name = field(body, "name")?.trim();
        let id = if body["id"].is_null() {
            Uuid::new_v4().to_string()
        } else {
            let id = field(body, "id")?;
            if !self.roles.iter().any(|r| r.id == id && r.owner_id == actor) {
                return Err("无权编辑此角色".into());
            }
            id.into()
        };
        if name.is_empty()
            || self
                .roles
                .iter()
                .any(|r| r.owner_id == actor && r.name == name && r.id != id)
        {
            return Err("角色名称为空或重复".into());
        }
        let items: Vec<Item> =
            serde_json::from_value(body["items"].clone()).map_err(|_| "无效的角色功能")?;
        let sources = self.validate(actor, &items)?;
        for g in self
            .grants
            .iter_mut()
            .filter(|g| g.role_id.as_ref() == Some(&id))
        {
            g.sources = sources.clone();
        }
        self.roles.retain(|r| r.id != id);
        self.roles.push(Role {
            id,
            owner_id: actor.into(),
            name: name.into(),
            items,
        });
        Ok(())
    }

    fn grant(&mut self, actor: &str, body: &Value) -> Result<(), String> {
        let to = match body.get("to") {
            Some(Value::Null) => None,
            Some(Value::String(id)) if self.below(id, actor) && self.active(id) => Some(id.clone()),
            _ => return Err("请选择可用的下级".into()),
        };
        let (role_id, item) = if body["roleId"].is_null() {
            let item: Item = serde_json::from_value(body.clone()).map_err(|_| "无效的功能授权")?;
            (None, Some(item))
        } else {
            if !body["feature"].is_null() {
                return Err("角色与功能不能同时指定".into());
            }
            (Some(field(body, "roleId")?.into()), None)
        };
        let mut grant = Grant {
            id: Uuid::new_v4().to_string(),
            by: actor.into(),
            to,
            role_id,
            item,
            sources: BTreeMap::new(),
        };
        grant.sources = self.validate(actor, self.items(&grant))?;
        self.grants.push(grant);
        Ok(())
    }

    pub fn apply(&mut self, actor: &str, body: &Value) -> Result<(), String> {
        if !self.active(actor) {
            return Err("账号不可用".into());
        }
        let action = field(body, "action")?;
        match action {
            "create" => {
                let id = field(body, "id")?;
                let username = field(body, "username")?;
                if self.users.contains_key(id) || self.id_by_name(username).is_some() {
                    return Err("用户已存在".into());
                }
                self.users.insert(
                    id.into(),
                    User {
                        username: username.into(),
                        parent_id: Some(actor.into()),
                        ..Default::default()
                    },
                );
                return Ok(());
            }
            "grant" => return self.grant(actor, body),
            "saveRole" => self.save_role(actor, body)?,
            "deleteRole" => {
                let id = field(body, "id")?;
                let index = self
                    .roles
                    .iter()
                    .position(|r| r.id == id && r.owner_id == actor)
                    .ok_or("无权删除此角色")?;
                self.roles.remove(index);
            }
            "revoke" => {
                let id = field(body, "id")?;
                let index = self
                    .grants
                    .iter()
                    .position(|g| g.id == id && g.by == actor)
                    .ok_or("无权撤销此授权")?;
                self.grants.remove(index);
            }
            _ => self.manage(actor, action, body)?,
        }
        self.reconcile();
        Ok(())
    }

    fn manage(&mut self, actor: &str, action: &str, body: &Value) -> Result<(), String> {
        let id = field(body, "id")?;
        if !self.below(id, actor) {
            return Err("只能管理下级账号".into());
        }
        if action == "move" {
            let parent = field(body, "parentId")?;
            if !self.active(parent)
                || (parent != actor && !self.below(parent, actor))
                || parent == id
                || self.below(parent, id)
            {
                return Err("无效的上级".into());
            }
            let user = self.users.get_mut(id).unwrap();
            user.parent_id = Some(parent.into());
            user.custodian_id = None;
            return Ok(());
        }
        let user = self.users.get_mut(id).unwrap();
        match action {
            "disable" if !user.deleted => user.disabled = true,
            "enable" if !user.deleted => user.disabled = false,
            "delete" if !user.deleted => user.deleted = true,
            "restore" if user.deleted => user.deleted = false,
            "purge" if user.deleted => {
                let custodian = user.parent_id.clone().or_else(|| user.custodian_id.clone());
                self.users.remove(id);
                self.roles.retain(|r| r.owner_id != id);
                for child in self.users.values_mut() {
                    if child.parent_id.as_deref() == Some(id)
                        || child.custodian_id.as_deref() == Some(id)
                    {
                        child.parent_id = None;
                        child.custodian_id = custodian.clone();
                    }
                }
            }
            _ => return Err("当前状态不允许此操作".into()),
        }
        Ok(())
    }

    fn user_snapshot(&self, channel: super::Channel, id: &str, user: &User) -> Value {
        let status = if user.deleted {
            "deleted"
        } else if user.custodian_id.is_some() {
            "orphan"
        } else if user.disabled {
            "disabled"
        } else if self.active(id) {
            "active"
        } else {
            "frozen"
        };
        let mut features = BTreeSet::new();
        let mut delegable = BTreeSet::new();
        if id == ROOT {
            features.extend(FEATURES.iter().copied());
            delegable.clone_from(&features);
            features.extend(channel.root_features().iter().copied());
        } else if status == "active" {
            for grant in self.grants.iter().filter(|g| self.covers(g, id)) {
                for item in self.items(grant) {
                    let feature = item.feature.as_str();
                    if grant.sources.contains_key(feature) && FEATURES.contains(&feature) {
                        features.insert(feature);
                        if item.delegate {
                            delegable.insert(feature);
                        }
                    }
                }
            }
        }
        let mut data = json!(user);
        data["id"] = json!(id);
        data["status"] = json!(status);
        data["features"] = json!(features);
        data["delegable"] = json!(delegable);
        data
    }

    pub fn snapshot(&self, actor: &str, channel: super::Channel) -> Value {
        let visible = |id: &str| id == actor || self.below(id, actor);
        let users: Vec<_> = self
            .users
            .iter()
            .filter(|(id, _)| visible(id))
            .map(|(id, u)| self.user_snapshot(channel, id, u))
            .collect();
        let mut role_ids = BTreeSet::new();
        let mut names = BTreeMap::new();
        for id in self.ancestors(actor) {
            if let Some(name) = self.username(id) {
                names.insert(id.to_owned(), name);
            }
        }
        let grants: Vec<_> = self
            .grants
            .iter()
            .filter(|g| {
                visible(&g.by)
                    || g.to
                        .as_deref()
                        .map_or_else(|| self.below(actor, &g.by), visible)
            })
            .map(|g| {
                if let Some(id) = &g.role_id {
                    role_ids.insert(id);
                }
                if let Some(name) = self.username(&g.by) {
                    names.insert(g.by.clone(), name);
                }
                let mut grant = json!(g);
                grant["activeFeatures"] = json!(g.sources.keys().collect::<Vec<_>>());
                grant.as_object_mut().unwrap().remove("sources");
                grant
            })
            .collect();
        let roles: Vec<_> = self
            .roles
            .iter()
            .filter(|r| visible(&r.owner_id) || role_ids.contains(&r.id))
            .collect();
        json!({"me":actor,"users":users,"roles":roles,"grants":grants,"names":names})
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create(t: &mut Tree, actor: &str, id: &str) {
        t.apply(actor, &json!({"action":"create","username":id,"id":id}))
            .unwrap();
    }

    fn family() -> Tree {
        let mut t = Tree::default();
        for (actor, id) in [(ROOT, "a"), ("a", "b"), ("b", "c"), (ROOT, "d")] {
            create(&mut t, actor, id);
        }
        t
    }

    fn give(t: &mut Tree, actor: &str, to: &str, feature: &str, delegate: bool) -> String {
        t.apply(
            actor,
            &json!({"action":"grant","to":to,"feature":feature,"delegate":delegate}),
        )
        .unwrap();
        t.grants.last().unwrap().id.clone()
    }

    #[test]
    fn scope_and_cycles() {
        let mut t = family();
        for body in [
            json!({"action":"move","id":"b","parentId":"c"}),
            json!({"action":"move","id":"b","parentId":"d"}),
            json!({"action":"disable","id":"a"}),
            json!({"action":"delete","id":ROOT}),
            json!({"action":"create","id":"e","username":"ROOT"}),
            json!({"action":"purge","id":"c"}),
            json!({"action":"grant","to":"c","feature":FEATURES[0]}),
        ] {
            assert!(t.apply("a", &body).is_err());
        }
        assert_eq!(
            t.snapshot("a", crate::accounts::Channel::Desktop)["users"]
                .as_array()
                .unwrap()
                .len(),
            3
        );
        t.apply("a", &json!({"action":"move","id":"c","parentId":"a"}))
            .unwrap();
        assert!(!t.below("c", "b"));
    }

    #[test]
    fn freeze_restore_and_custody() {
        let mut t = family();
        create(&mut t, "c", "e");
        give(&mut t, ROOT, "e", FEATURES[0], false);
        for action in ["disable", "delete", "restore"] {
            t.apply("a", &json!({"action":action,"id":"b"})).unwrap();
            assert!(!t.active("e"));
        }
        t.apply("a", &json!({"action":"enable","id":"b"})).unwrap();
        assert!(t.allows("e", FEATURES[0]));
        for action in ["delete", "purge"] {
            t.apply(ROOT, &json!({"action":action,"id":"b"})).unwrap();
        }
        assert!(!t.active("e"));
        assert_eq!(t.users["c"].custodian_id.as_deref(), Some("a"));
        assert_eq!(t.users["e"].parent_id.as_deref(), Some("c"));
        t.apply("a", &json!({"action":"move","id":"c","parentId":"a"}))
            .unwrap();
        assert!(t.allows("e", FEATURES[0]));
    }

    #[test]
    fn original_sources_and_independent_grants() {
        let mut t = family();
        let f = FEATURES[0];
        let first = give(&mut t, ROOT, "a", f, true);
        let second = give(&mut t, ROOT, "a", f, true);
        give(&mut t, "a", "b", f, true);
        give(&mut t, "b", "c", f, false);
        give(&mut t, ROOT, "a", f, true);
        let revoke = |id: &str| json!({"action":"revoke","id":id});
        assert!(t.apply("a", &revoke(&first)).is_err());
        t.apply(ROOT, &revoke(&first)).unwrap();
        assert!(t.allows("c", f));
        let independent = give(&mut t, ROOT, "c", f, false);
        t.apply(ROOT, &revoke(&second)).unwrap();
        assert!(!t.allows("b", f));
        assert!(t.allows("c", f));
        t.apply(ROOT, &revoke(&independent)).unwrap();
        assert!(!t.allows("c", f));
    }

    #[test]
    fn role_loses_only_the_revoked_feature() {
        let mut t = family();
        let (x, y) = (FEATURES[0], FEATURES[1]);
        let source = give(&mut t, ROOT, "a", x, true);
        give(&mut t, ROOT, "a", y, true);
        t.apply("a",&json!({"action":"saveRole","name":"组","items":[{"feature":x,"delegate":true},{"feature":y}]})).unwrap();
        let role = t.roles[0].id.clone();
        t.apply("a", &json!({"action":"grant","roleId":role,"to":"b"}))
            .unwrap();
        give(&mut t, "b", "c", x, false);
        let mut t: Tree = serde_json::from_value(json!(t)).unwrap();
        t.apply(ROOT, &json!({"action":"revoke","id":source}))
            .unwrap();
        assert!(!t.allows("b", x));
        assert!(!t.allows("c", x));
        assert!(t.allows("b", y));
        assert!(t
            .apply("b", &json!({"action":"grant","feature":y,"to":"c"}))
            .is_err());
    }

    #[test]
    fn dynamic_scope_tracks_moves_and_new_descendants() {
        let mut t = family();
        let (x, y) = (FEATURES[0], FEATURES[1]);
        give(&mut t, ROOT, "a", x, true);
        give(&mut t, ROOT, "c", y, false);
        t.apply("a", &json!({"action":"grant","feature":x,"to":null}))
            .unwrap();
        create(&mut t, "c", "e");
        assert!(t.allows("e", x));
        assert_eq!(
            t.snapshot("d", crate::accounts::Channel::Desktop)["grants"],
            json!([])
        );
        t.apply(ROOT, &json!({"action":"move","id":"b","parentId":"d"}))
            .unwrap();
        assert!(!t.allows("e", x));
        assert!(t.allows("c", y));
    }

    #[test]
    fn role_union_and_edit_propagate() {
        let mut t = family();
        let (x, y) = (FEATURES[0], FEATURES[1]);
        for feature in [x, y] {
            t.apply(ROOT,&json!({"action":"saveRole","name":feature,"items":[{"feature":feature,"delegate":true}]})).unwrap();
            let role = t.roles.last().unwrap().id.clone();
            t.apply(ROOT, &json!({"action":"grant","roleId":role,"to":"a"}))
                .unwrap();
        }
        give(&mut t, "a", "b", x, true);
        assert!(t.allows("a", x) && t.allows("a", y));
        let role = t.roles[0].id.clone();
        let edit = json!({"action":"saveRole","id":role,"name":x,"items":[{"feature":x,"delegate":false}]});
        assert!(t.apply("a", &edit).is_err());
        t.apply(ROOT, &edit).unwrap();
        assert!(t.allows("a", x) && !t.allows("b", x));
        t.apply(ROOT, &json!({"action":"deleteRole","id":role}))
            .unwrap();
        assert!(!t.allows("a", x) && t.allows("a", y));
    }
}
