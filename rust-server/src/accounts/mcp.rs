use super::*;
use ring::digest::{digest, SHA256};

#[derive(Clone)]
pub(crate) struct Policy {
    pub owner: String,
    pub permissions: Vec<&'static str>,
}

impl Policy {
    fn new(tree: &Tree, id: &str) -> Self {
        let mut permissions = Vec::new();
        for (feature, scopes) in [
            ("json-tools", &["strings"][..]),
            ("json-editor", &["json.script"][..]),
            ("redis", &["redis.read", "redis.write", "redis.delete"]),
            (
                "database-manager",
                &[
                    "database.read",
                    "database.insert",
                    "database.update",
                    "database.delete",
                    "database.drop",
                ],
            ),
            ("http-client", &["http.read", "http.execute"]),
        ] {
            if tree.allows(id, feature) {
                permissions.extend_from_slice(scopes);
            }
        }
        if id == "root" {
            permissions.push("logs.read");
            permissions.push("git");
        }
        Self {
            owner: id.into(),
            permissions,
        }
    }
}

impl Accounts {
    pub(crate) fn desktop_root(&self) -> bool {
        self.desktop && self.login.as_ref().is_some_and(|login| login.id == "root")
    }

    pub(crate) fn still_authorized(&self, policy: &Policy) -> bool {
        self.tree.allows(&policy.owner, "mcp-settings")
            && self.settings_policy(&policy.owner).permissions == policy.permissions
    }

    pub(super) fn settings_policy(&self, id: &str) -> Policy {
        let mut policy = Policy::new(&self.tree, id);
        if id != "root" {
            if let Ok(Some(level)) = self.project_grant(id) {
                policy.permissions.push("project.query");
                if level == runner::Grant::Full {
                    policy.permissions.push("project.full");
                }
            }
        }
        policy
    }

    // The directory only routes opaque tokens. The owner's mcp_key table
    // remains authoritative for key validity, enabled state and scopes.
    pub(crate) fn index_key(
        &self,
        owner: &str,
        key_id: &str,
        token: Option<&str>,
    ) -> Result<(), String> {
        let db = self.db.lock().map_err(err)?;
        if let Some(token) = token {
            db.execute(
                "INSERT INTO mcp_owners(hash,owner,key_id) VALUES(?1,?2,?3)",
                params![digest(&SHA256, token.as_bytes()).as_ref(), owner, key_id],
            )
            .map_err(err)?;
        } else {
            db.execute(
                "DELETE FROM mcp_owners WHERE owner=?1 AND key_id=?2",
                params![owner, key_id],
            )
            .map_err(err)?;
        }
        Ok(())
    }

    pub(crate) fn mcp_access(
        &self,
        authorization: &str,
    ) -> Result<(Policy, Option<Workspace>), String> {
        let (scheme, token) = authorization.split_once(' ').ok_or("无效密钥")?;
        if !scheme.eq_ignore_ascii_case("Bearer") || token.len() != 49 {
            return Err("无效密钥".into());
        }
        let db = self.db.lock().map_err(err)?;
        let id: String = db
            .query_row(
                "SELECT owner FROM mcp_owners WHERE hash=?1",
                [digest(&SHA256, token.as_bytes()).as_ref()],
                |row| row.get(0),
            )
            .optional()
            .map_err(err)?
            .unwrap_or_else(|| "root".into());
        if !self.tree.allows(&id, "mcp-settings") {
            return Err("MCP 授权不可用".into());
        }
        let workspace = if id == "root" {
            None
        } else {
            let key = keys::recover(&db, &self.master, &id)?;
            Some(self.workspace(&id, key, true)?)
        };
        drop(db);
        Ok((self.settings_policy(&id), workspace))
    }

    pub(super) fn workspace(
        &self,
        id: &str,
        key: Key,
        background: bool,
    ) -> Result<Workspace, String> {
        let mut pool = self.workspaces.lock().map_err(err)?;
        let (workspace, last) = pool.entry(id.to_owned()).or_insert_with(|| {
            (
                Workspace {
                    dir: self.data.join(id),
                    key,
                    store: Default::default(),
                    state: Default::default(),
                },
                None,
            )
        });
        if background {
            *last = Some(Instant::now());
        }
        Ok(workspace.clone())
    }
}
