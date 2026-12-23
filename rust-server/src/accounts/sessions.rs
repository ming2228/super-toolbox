// The browser holds the bearer token. Only its digest is indexed in memory
// and on disk. Persist changes before publishing them to the request gate.
use super::*;
use ring::digest::{digest, SHA256};
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) const DAY: i64 = 86_400_000;
pub(super) const TTL: i64 = 7 * DAY;
pub(super) fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn fingerprint(token: &str) -> [u8; 32] {
    digest(&SHA256, token.as_bytes())
        .as_ref()
        .try_into()
        .unwrap()
}

#[derive(Default)]
pub(super) struct ServerSessions {
    entries: HashMap<[u8; 32], (Login, i64)>,
}

impl ServerSessions {
    pub(super) fn get(&self, token: &str) -> Option<&(Login, i64)> {
        if token.is_empty() {
            return None;
        }
        self.entries
            .get(&fingerprint(token))
            .filter(|(_, until)| *until > now())
    }

    pub(super) fn insert(
        &mut self,
        db: &mut Connection,
        old: &str,
        token: &str,
        login: Login,
    ) -> Result<(), String> {
        let tx = db.transaction().map_err(err)?;
        let key = fingerprint(token);
        let until = now() + TTL;
        let previous = fingerprint(old);
        tx.execute("DELETE FROM web_sessions WHERE digest=?1", [previous])
            .map_err(err)?;
        tx.execute(
            "INSERT INTO web_sessions(digest,account_id,expires_at) VALUES(?1,?2,?3)",
            params![key, login.id, until],
        )
        .map_err(err)?;
        tx.commit().map_err(err)?;
        self.entries.remove(&previous);
        self.entries.insert(key, (login, until));
        Ok(())
    }

    pub(super) fn logout(&mut self, db: &Connection, token: &str) -> Result<(), String> {
        let key = fingerprint(token);
        db.execute("DELETE FROM web_sessions WHERE digest=?1", [key])
            .map_err(err)?;
        self.entries.remove(&key);
        Ok(())
    }

    // Apply the same revocations to SQLite and the live cache. The caller
    // removes the returned entries only after its account transaction commits.
    pub(super) fn revoke(
        &self,
        db: &Connection,
        invalid: impl Fn(bool, &Login) -> bool,
        token: &str,
    ) -> Result<Vec<[u8; 32]>, String> {
        let current = fingerprint(token);
        let mut removed = Vec::new();
        for (key, (login, _)) in &self.entries {
            if invalid(*key == current, login) {
                db.execute("DELETE FROM web_sessions WHERE digest=?1", [key])
                    .map_err(err)?;
                removed.push(*key);
            }
        }
        Ok(removed)
    }
    pub(super) fn forget(&mut self, removed: Vec<[u8; 32]>) {
        for key in removed {
            self.entries.remove(&key);
        }
    }

    pub(super) fn clear(&mut self, db: &Connection) -> Result<(), String> {
        db.execute("DELETE FROM web_sessions", []).map_err(err)?;
        self.entries.clear();
        Ok(())
    }

    pub(super) fn prune(&mut self, db: &Connection) -> Result<(), String> {
        let at = now();
        self.entries.retain(|_, (_, until)| *until > at);
        db.execute("DELETE FROM web_sessions WHERE expires_at<=?1", [at])
            .map_err(err)?;
        Ok(())
    }
}

impl Accounts {
    pub(super) fn restore_sessions(&mut self) -> Result<(), String> {
        let db = self.db.lock().map_err(err)?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS web_sessions(
            digest BLOB PRIMARY KEY NOT NULL CHECK(length(digest)=32),
            account_id TEXT NOT NULL, expires_at INTEGER NOT NULL
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS web_session_expiry ON web_sessions(expires_at);",
        )
        .map_err(err)?;
        self.server.prune(&db)?;
        let mut stmt = db
            .prepare("SELECT digest, account_id, expires_at FROM web_sessions")
            .map_err(err)?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, [u8; 32]>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            })
            .map_err(err)?;
        let mut inactive = Vec::new();
        for row in rows {
            let (key, id, until) = row.map_err(err)?;
            if !self.tree.active(&id) || password(&db, &id)?.is_none() {
                inactive.push(key);
                continue;
            }
            let workspace = if id == "root" {
                None
            } else {
                Some(self.workspace(&id, keys::recover(&db, &self.master, &id)?, false)?)
            };
            self.server.entries.insert(
                key,
                (
                    Login {
                        id,
                        workspace,
                        token: String::new(),
                    },
                    until,
                ),
            );
        }
        drop(stmt);
        for key in inactive {
            db.execute("DELETE FROM web_sessions WHERE digest=?1", [key])
                .map_err(err)?;
        }
        Ok(())
    }

    pub(super) fn renew(&mut self, channel: Channel, token: &str) -> Result<Value, String> {
        if channel != Channel::Web {
            return Err("本机会话无需续期".into());
        }
        self.authenticate(channel, token)?;
        let key = fingerprint(token);
        let (_, until) = self.server.entries.get_mut(&key).ok_or("请重新登录")?;
        let at = now();
        if *until <= at {
            return Err("会话已过期，请重新登录".into());
        }
        if *until - at < DAY {
            let next = at + TTL;
            let count = self
                .db
                .get_mut()
                .map_err(err)?
                .execute(
                    "UPDATE web_sessions SET expires_at=?1 WHERE digest=?2 AND expires_at>?3",
                    params![next, key, at],
                )
                .map_err(err)?;
            if count != 1 {
                return Err("会话已失效，请重新登录".into());
            }
            *until = next;
        }
        self.session(channel, token)
    }
}
