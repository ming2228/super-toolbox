use super::*;
use serde::{Deserialize, Serialize};

#[derive(Clone)]
pub(crate) struct Actor {
    pub id: String,
    pub service: Service,
    pub(super) token: String,
    pub(super) channel: Channel,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Grant {
    Query,
    Full,
}
// Move only account-wide grants. Old per-project maps stay dormant.
// Committing both tables together prevents a revoked grant reappearing at restart.
pub(super) fn migrate(db: &mut Connection, tree: &mut Tree) -> Result<(), String> {
    let tx = db.transaction().map_err(err)?;
    let rows = tx
        .prepare("SELECT id, grants FROM project_access")
        .map_err(err)?
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    let mut changed = false;
    for (id, raw) in rows {
        if let Ok(level) = serde_json::from_str::<Grant>(&raw) {
            if tree.below(&id, "root") {
                tree.set_legacy_project_level(&id, Some(level));
                tx.execute("DELETE FROM project_access WHERE id=?1", [id])
                    .map_err(err)?;
                changed = true;
            }
        }
    }
    if changed {
        save_tree(&tx, tree)?;
    }
    tx.commit().map_err(err)
}

pub(super) fn save_tree(db: &Connection, tree: &Tree) -> Result<(), String> {
    db.execute(
        "INSERT OR REPLACE INTO directory VALUES(1,?1)",
        [serde_json::to_string(tree).map_err(err)?],
    )
    .map_err(err)?;
    Ok(())
}

#[test]
fn migrate_only_account_wide_levels_and_never_resurrect_revoked_grants() {
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE project_access(id TEXT PRIMARY KEY, grants TEXT NOT NULL);
        CREATE TABLE directory(id INTEGER PRIMARY KEY, tree TEXT NOT NULL);",
    )
    .unwrap();
    let mut tree = Tree::default();
    for (id, raw) in [
        ("old", r#"{"/a":{"run":true}}"#),
        ("guest", r#""query""#),
        ("user", r#""full""#),
    ] {
        tree.apply("root", &json!({"action":"create","id":id,"username":id}))
            .unwrap();
        db.execute("INSERT INTO project_access VALUES(?1,?2)", [id, raw])
            .unwrap();
    }
    tree.apply("root", &json!({"action":"disable","id":"user"}))
        .unwrap();
    migrate(&mut db, &mut tree).unwrap();
    let raw: String = db
        .query_row("SELECT tree FROM directory", [], |row| row.get(0))
        .unwrap();
    let mut tree = Tree::load(&raw).unwrap();
    assert_eq!(tree.project_level("old", false), None);
    assert_eq!(tree.project_level("guest", false), Some(Grant::Query));
    assert_eq!(tree.project_level("guest", true), None);
    assert_eq!(tree.project_level("user", false), None);
    tree.apply("root", &json!({"action":"enable","id":"user"}))
        .unwrap();
    assert_eq!(tree.project_level("user", false), Some(Grant::Full));
    tree.apply(
        "root",
        &json!({"action":"revoke","id":"legacy-project-guest"}),
    )
    .unwrap();
    migrate(&mut db, &mut tree).unwrap();
    assert_eq!(tree.project_level("guest", false), None);
}
impl Accounts {
    pub(crate) fn valid_actor(&self, actor: &Actor) -> bool {
        self.authenticate(actor.channel, &actor.token)
            .is_ok_and(|login| login.id == actor.id)
    }

    pub(crate) fn project_grant(&self, id: &str) -> Result<Option<Grant>, String> {
        if !self.tree.active(id) {
            return Err("账号不可用".into());
        }
        Ok(self.tree.project_level(id, false))
    }
    pub(crate) fn legacy_project_grant(&self, id: &str) -> Result<Option<Grant>, String> {
        if !self.tree.active(id) {
            return Err("账号不可用".into());
        }
        Ok(self.tree.legacy_project_level(id))
    }
    pub(crate) fn edit_project_grant(
        &mut self,
        target: &str,
        previous: Option<Grant>,
        grant: Option<Grant>,
    ) -> Result<(), String> {
        if target == "root" || !self.tree.active(target) || !self.tree.below(target, "root") {
            return Err("请选择有效下级账号".into());
        }
        let mut db = self.db.lock().map_err(err)?;
        let tx = db.transaction().map_err(err)?;
        if self.tree.legacy_project_level(target) != previous {
            return Err("授权已变更，请刷新后重试".into());
        }
        let mut tree = self.tree.clone();
        tree.set_legacy_project_level(target, grant);
        save_tree(&tx, &tree)?;
        tx.execute(
            "INSERT INTO account_events(actor,action,target) VALUES('root','runner.grant',?1)",
            [target],
        )
        .map_err(err)?;
        tx.commit().map_err(err)?;
        self.tree = tree;
        Ok(())
    }
    pub(crate) fn record_project(
        &self,
        id: &str,
        action: &str,
        target: &str,
    ) -> Result<(), String> {
        self.db
            .lock()
            .map_err(err)?
            .execute(
                "INSERT INTO account_events(actor,action,target) VALUES(?1,?2,?3)",
                params![id, format!("runner.{action}"), target],
            )
            .map_err(err)?;
        Ok(())
    }
    pub(crate) fn project_events(&self) -> Result<Vec<Value>, String> {
        let db = self.db.lock().map_err(err)?;
        let mut stmt=db.prepare("SELECT at,actor,action,target FROM account_events WHERE action LIKE 'runner.%' ORDER BY rowid DESC LIMIT 100").map_err(err)?;
        let rows=stmt.query_map([],|r| {
            let actor:String=r.get(1)?;
            Ok(json!({"at":r.get::<_,i64>(0)?,"actor":self.tree.username(&actor).unwrap_or(actor),"action":r.get::<_,String>(2)?,"target":r.get::<_,String>(3)?}))
        }).map_err(err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(err)
    }
}
