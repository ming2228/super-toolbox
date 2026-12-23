use super::*;
use serde::{Deserialize, Serialize};

#[derive(Clone)]
pub(crate) struct Actor {
    pub id: String,
    pub service: Service,
    pub(super) token: String,
    pub(super) channel: Channel,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Grant {
    Query,
    Full,
}
// The former per-project maps must not grant access to all trusted projects.
// Leave them dormant until root explicitly assigns an account-wide level.
fn read(db: &Connection, id: &str) -> Result<Option<Grant>, String> {
    let raw: Option<String> = db
        .query_row("SELECT grants FROM project_access WHERE id=?1", [id], |r| {
            r.get(0)
        })
        .optional()
        .map_err(err)?;
    Ok(raw.and_then(|s| serde_json::from_str::<Grant>(&s).ok()))
}
pub(super) fn enabled(db: &Connection, id: &str) -> bool {
    read(db, id).ok().flatten().is_some()
}
fn store(db: &Connection, id: &str, grant: Option<Grant>) -> Result<(), String> {
    if let Some(level) = grant {
        db.execute(
            "INSERT OR REPLACE INTO project_access(id,grants) VALUES(?1,?2)",
            params![id, serde_json::to_string(&level).map_err(err)?],
        )
        .map_err(err)?;
    } else {
        db.execute("DELETE FROM project_access WHERE id=?1", [id])
            .map_err(err)?;
    }
    Ok(())
}
#[cfg(test)]
#[test]
fn old_project_grants_cannot_grant_global_access() {
    let db = Connection::open_in_memory().unwrap();
    db.execute(
        "CREATE TABLE project_access(id TEXT PRIMARY KEY, grants TEXT NOT NULL)",
        [],
    )
    .unwrap();
    db.execute(
        "INSERT INTO project_access VALUES('guest',?1)",
        [r#"{"/a":{"run":true,"debug":true,"manage":true}}"#],
    )
    .unwrap();
    assert!(!enabled(&db, "guest"));
    store(&db, "guest", Some(Grant::Query)).unwrap();
    assert_eq!(read(&db, "guest").unwrap(), Some(Grant::Query));
    store(&db, "guest", None).unwrap();
    assert!(!enabled(&db, "guest"));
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
        let db = self.db.lock().map_err(err)?;
        read(&db, id)
    }
    pub(crate) fn edit_project_grant(
        &self,
        target: &str,
        previous: Option<Grant>,
        grant: Option<Grant>,
    ) -> Result<(), String> {
        if target == "root" || !self.tree.active(target) || !self.tree.below(target, "root") {
            return Err("请选择有效下级账号".into());
        }
        let mut db = self.db.lock().map_err(err)?;
        let tx = db.transaction().map_err(err)?;
        if read(&tx, target)? != previous {
            return Err("授权已变更，请刷新后重试".into());
        }
        store(&tx, target, grant)?;
        tx.execute(
            "INSERT INTO account_events(actor,action,target) VALUES('root','runner.grant',?1)",
            [target],
        )
        .map_err(err)?;
        tx.commit().map_err(err)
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
