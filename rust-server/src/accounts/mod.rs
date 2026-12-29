// Identity lives on the server. Neither an account ID in a
// request nor a missing session header can select a different workspace.
pub(crate) mod bootstrap;
pub(crate) mod keys;
pub(crate) mod master;
mod mcp;
use mcp::Policy;
#[derive(Clone)]
pub(crate) struct Settings {
    pub policy: Policy,
    pub accounts: Arc<tokio::sync::OwnedRwLockReadGuard<Accounts>>,
}
mod prompt;
mod recovery;
pub(crate) mod runner;
mod tree;
use crate::http::HttpState;
use axum::{
    extract::{FromRequest, Request, State},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
pub(crate) use keys::Key;
use ring::pbkdf2;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    num::NonZeroU32,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{OnceCell, RwLock};
pub(crate) use tree::SharedResource;
use tree::Tree;
use uuid::Uuid;

const OPEN_FEATURES: &[&str] = &[
    "json-tools",
    "json-editor",
    "tencent-cos",
    "image-tools",
    "batch-download",
    "iconfont",
    "redis",
    "database-manager",
    "code-convert",
    "db-migrate",
    "document-viewer",
    "mind-map",
    "log-analyzer",
    "quick-sql",
    "http-client",
];
const PROJECT: &str = "project-runner";
const MANAGED_FEATURES: &[&str] = &["mcp-settings", PROJECT];
/// Set by the App's web listener, never by a client header.
#[derive(Clone)]
pub(crate) struct Browser(pub tokio::sync::watch::Receiver<()>);

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Channel {
    Desktop,
    Web,
}
impl Channel {
    fn root_features(self) -> &'static [&'static str] {
        match self {
            Self::Desktop => &["lan-share", "server-settings", "git", "ai"],
            Self::Web => &["server-settings", "git", "ai"],
        }
    }
}
const ITERATIONS: NonZeroU32 = NonZeroU32::new(600_000).unwrap();

#[derive(Clone)]
pub(crate) struct Workspace {
    pub dir: PathBuf,
    pub key: Key,
    pub state: Arc<OnceCell<HttpState>>,
    pub store: Arc<OnceCell<crate::storage::Storage>>,
}
struct Login {
    id: String,
    token: String,
    workspace: Option<Workspace>,
}
mod sessions;
use sessions::ServerSessions;
pub(crate) struct Accounts {
    db: Mutex<Connection>,
    master: Key,
    tree: Tree,
    data: PathBuf,
    login: Option<Login>,
    desktop: bool,
    server: ServerSessions,
    workspaces: Mutex<HashMap<String, (Workspace, Option<Instant>)>>,
    failures: HashMap<String, (u32, Instant)>,
}
pub(crate) type Service = Arc<RwLock<Accounts>>;
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn password(db: &Connection, id: &str) -> Result<Option<(Vec<u8>, Vec<u8>)>, String> {
    db.query_row(
        "SELECT salt,digest FROM credentials WHERE id=?1",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()
    .map_err(err)
}
fn check(db: &Connection, id: &str, value: &str) -> Result<bool, String> {
    let Some((salt, digest)) = password(db, id)? else {
        return Ok(false);
    };
    Ok(pbkdf2::verify(
        pbkdf2::PBKDF2_HMAC_SHA256,
        ITERATIONS,
        &salt,
        value.as_bytes(),
        &digest,
    )
    .is_ok())
}
fn validate_password(value: &str) -> Result<(), String> {
    if !(8..=128).contains(&value.chars().count())
        || value.chars().any(|c| c.is_whitespace() || c == '\u{feff}')
    {
        return Err("密码需为 8 至 128 个字符，不能包含空格、换行或其他空白字符".into());
    }
    Ok(())
}

fn set_password(db: &Connection, master: &Key, id: &str, value: &str) -> Result<(), String> {
    if value.is_empty() && id == "root" {
        keys::rewrap(db, master, id, value)?;
        db.execute("DELETE FROM credentials WHERE id='root'", [])
            .map_err(err)?;
        return Ok(());
    }
    validate_password(value)?;
    keys::rewrap(db, master, id, value)?;
    let salt = Uuid::new_v4();
    let mut digest = [0u8; 32];
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        ITERATIONS,
        salt.as_bytes(),
        value.as_bytes(),
        &mut digest,
    );
    db.execute(
        "INSERT OR REPLACE INTO credentials(id,salt,digest) VALUES(?1,?2,?3)",
        params![id, salt.as_bytes().as_slice(), digest.as_slice()],
    )
    .map_err(err)?;
    Ok(())
}

fn cleanup(data: &Path, db: &Connection) -> Result<(), String> {
    let mut query = db.prepare("SELECT id FROM pending_removal").map_err(err)?;
    let ids = query
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(err)?;
    for id in ids {
        let dir = data.join(Uuid::parse_str(&id).map_err(err)?.to_string());
        if let Err(e) = std::fs::remove_dir_all(dir) {
            if e.kind() != std::io::ErrorKind::NotFound {
                return Err(format!("账号已删除，清理个人目录失败，将在重启时重试：{e}"));
            }
        }
        db.execute("DELETE FROM pending_removal WHERE id=?1", [id])
            .map_err(err)?;
    }
    Ok(())
}

impl Accounts {
    pub(crate) fn git_allowed(&self, actor: &runner::Actor) -> bool {
        actor.id == "root" && self.valid_actor(actor)
    }

    pub(crate) fn open(
        data: &Path,
        desktop: bool,
        initial: impl FnOnce() -> Result<bootstrap::InitialPassword, String>,
    ) -> Result<(Service, Key), String> {
        let mut db = Connection::open(data.join("accounts.db")).map_err(err)?;
        db.execute_batch("PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS mcp_owners(hash BLOB PRIMARY KEY, owner TEXT NOT NULL, key_id TEXT NOT NULL, UNIQUE(owner,key_id));
        CREATE TABLE IF NOT EXISTS directory (id INTEGER PRIMARY KEY CHECK(id=1),tree TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS credentials(id TEXT PRIMARY KEY,salt BLOB NOT NULL,digest BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS recovery_codes(id TEXT PRIMARY KEY,digest BLOB NOT NULL CHECK(length(digest)=32));
        CREATE TABLE IF NOT EXISTS pending_removal(id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS project_access(id TEXT PRIMARY KEY, grants TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS account_events(at INTEGER DEFAULT(unixepoch()),actor TEXT,action TEXT,target TEXT);").map_err(err)?;
        let raw = db
            .query_row("SELECT tree FROM directory WHERE id=1", [], |r| {
                r.get::<_, String>(0)
            })
            .optional()
            .map_err(err)?;
        let mut tree = match raw {
            Some(raw) => Tree::load(&raw).map_err(err)?,
            None => Tree::default(),
        };
        let (master, root) = keys::initialize(&mut db, data)?;
        runner::migrate(&mut db, &mut tree)?;
        let data = data.join("user-data");
        std::fs::create_dir_all(&data).map_err(err)?;
        if data.is_symlink() {
            return Err("用户数据目录不能是符号链接".into());
        }
        if let Err(e) = cleanup(&data, &db) {
            eprintln!("{e}")
        }
        let unconfigured = password(&db, "root")?.is_none();
        if !desktop && unconfigured {
            bootstrap::initialize(&mut db, &master, initial)?;
        }
        let login = (desktop && unconfigured).then(|| Login {
            id: "root".into(),
            token: String::new(),
            workspace: None,
        });
        let mut accounts = Self {
            master,
            db: Mutex::new(db),
            tree,
            data,
            login,
            desktop,
            server: ServerSessions::default(),
            workspaces: Mutex::default(),
            failures: HashMap::new(),
        };
        accounts.restore_sessions()?;
        Ok((Arc::new(RwLock::new(accounts)), root))
    }

    pub(crate) fn start_cleanup(service: &Service) {
        let weak = Arc::downgrade(service);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(60)).await;
                let Some(state) = weak.upgrade() else { break };
                let mut accounts = state.write().await;
                if let Ok(pool) = accounts.workspaces.get_mut() {
                    pool.retain(|_, (ws, last)| {
                        Arc::strong_count(&ws.state) > 1
                            || last.is_some_and(|t| t.elapsed() < Duration::from_secs(600))
                    });
                }
                let state = &mut *accounts;
                if let Ok(db) = state.db.get_mut() {
                    if state.server.prune(db).is_err() {
                        eprintln!("Failed to prune expired web sessions");
                    }
                }
            }
        });
    }
    fn channel(&self, browser: bool) -> Channel {
        if self.desktop && !browser {
            Channel::Desktop
        } else {
            Channel::Web
        }
    }

    pub(crate) fn clear_browser_sessions(&mut self) -> Result<(), String> {
        self.server.clear(self.db.get_mut().map_err(err)?)
    }

    pub(crate) fn is_root_session(&self, token: &str, browser: bool) -> bool {
        self.authenticate(self.channel(browser), token)
            .is_ok_and(|login| login.id == "root")
    }

    pub(crate) fn desktop_log_user(&self, token: &str) -> Result<String, String> {
        let login = self.authenticate(Channel::Desktop, token)?;
        if !self.tree.allows(&login.id, "log-analyzer") {
            return Err("没有日志分析权限".into());
        }
        Ok(login.id.clone())
    }

    fn session(&self, channel: Channel, token: &str) -> Result<Value, String> {
        let login = if channel == Channel::Web {
            self.authenticate(channel, token).ok()
        } else {
            self.login.as_ref()
        };
        let Some(login) = login else {
            return Ok(Value::Null);
        };
        let id = &login.id;
        let mut features = OPEN_FEATURES.to_vec();
        if self.tree.allows(id, "mcp-settings") {
            features.push("mcp-settings");
        }
        if id == "root" {
            features.extend_from_slice(channel.root_features());
        }
        let project_level = self.tree.project_level(id, false);
        if project_level.is_some() {
            features.push(PROJECT);
        }
        let db = self.db.lock().map_err(err)?;
        let has_password = password(&db, id)?.is_some();
        let has_recovery: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM recovery_codes WHERE id=?1)",
                [id],
                |r| r.get(0),
            )
            .map_err(err)?;
        let mut data = json!({"id":id,"username":self.tree.username(id),"features":features,"projectLevel":project_level,"hasPassword":has_password,"hasRecoveryKey":has_recovery});
        if channel == Channel::Web {
            let Some((_, until)) = self.server.get(token) else {
                return Ok(Value::Null);
            };
            data["token"] = json!(token);
            data["expiresAt"] = json!(until);
        } else {
            data["token"] = json!(login.token);
        }
        Ok(data)
    }
    fn authenticate(&self, channel: Channel, token: &str) -> Result<&Login, String> {
        let login = match channel {
            Channel::Web => self.server.get(token).map(|(login, _)| login),
            Channel::Desktop => self.login.as_ref().filter(|login| login.token == token),
        };
        login
            .filter(|v| self.tree.active(&v.id))
            .ok_or_else(|| "请重新登录".into())
    }
    fn start_session(
        &mut self,
        channel: Channel,
        old_token: &str,
        id: String,
        key: Option<Key>,
    ) -> Result<Value, String> {
        // Multiple sessions of one account share one storage worker and one pool.
        let workspace = key.map(|key| self.workspace(&id, key, false)).transpose()?;
        let token = Uuid::new_v4().to_string();
        let login = Login {
            id,
            token: if channel == Channel::Desktop {
                token.clone()
            } else {
                String::new()
            },
            workspace,
        };
        if channel == Channel::Web {
            self.server
                .insert(self.db.get_mut().map_err(err)?, old_token, &token, login)?;
            self.session(channel, &token)
        } else {
            self.login = Some(login);
            crate::mcp_switch::identity_changed();
            Ok(Value::Null)
        }
    }
    fn change_session(
        &mut self,
        channel: Channel,
        token: &str,
        body: Option<Value>,
    ) -> Result<Value, String> {
        let db = self.db.get_mut().map_err(err)?;
        if let Some(old) = self.login.as_ref().filter(|_| channel == Channel::Desktop) {
            if old.token != token {
                return Err("会话已变更".into());
            }
            if old.id == "root" && password(db, "root")?.is_none() {
                return Err("请先设置 root 密码".into());
            }
        }
        if let Some(body) = body {
            let id = self
                .tree
                .id_by_name(body["username"].as_str().unwrap_or_default().trim())
                .unwrap_or_default();
            let now = Instant::now();
            self.failures.retain(|_, (_, until)| *until > now);
            if self.failures.get(&id).is_some_and(|(count, _)| *count >= 5) {
                return Err("登录尝试过于频繁，请稍后重试".into());
            }
            if !self.tree.active(&id)
                || !check(db, &id, body["password"].as_str().unwrap_or_default())?
            {
                self.failures
                    .entry(id)
                    .or_insert((0, now + Duration::from_secs(30)))
                    .0 += 1;
                return Err("账号或密码错误，或账号已被冻结".into());
            }
            let key = keys::login(
                db,
                &self.master,
                &id,
                body["password"].as_str().unwrap_or_default(),
            )?;
            self.failures.remove(&id);
            return self.start_session(channel, token, id.clone(), (id != "root").then_some(key));
        } else if channel == Channel::Web {
            self.server.logout(db, token)?;
        } else {
            self.login = None;
            crate::mcp_switch::identity_changed();
        }
        Ok(Value::Null)
    }
    fn change(&mut self, channel: Channel, token: &str, mut body: Value) -> Result<Value, String> {
        let actor = self.authenticate(channel, token)?.id.clone();
        let action = body["action"].as_str().ok_or("请选择操作")?.to_owned();
        let mut tree = self.tree.clone();
        let db = self.db.get_mut().map_err(err)?;
        let tx = db.transaction().map_err(err)?;
        match action.as_str() {
            "create" => {
                let name = body["username"].as_str().ok_or("请输入用户名")?;
                if name.is_empty()
                    || name.chars().count() > 48
                    || name.chars().any(|c| c.is_whitespace() || c.is_control())
                {
                    return Err("用户名需要 1 至 48 个非空白字符".into());
                }
                let id = Uuid::new_v4().to_string();
                body["id"] = json!(id);
                tree.apply(&actor, &body)?;
                keys::provision(&tx, &self.master, &id)?;
                set_password(
                    &tx,
                    &self.master,
                    &id,
                    body["password"].as_str().ok_or("请输入密码")?,
                )?;
            }
            "resetPassword" => {
                let id = body["id"].as_str().ok_or("请选择用户")?;
                if !tree.below(id, &actor) || !tree.active(id) {
                    return Err("只能重置正常下属账号的密码".into());
                }
                set_password(
                    &tx,
                    &self.master,
                    id,
                    body["password"].as_str().ok_or("请输入新密码")?,
                )?;
            }
            "password" => {
                if channel == Channel::Web && body["password"].as_str() == Some("") {
                    return Err("Web 端不允许空密码".into());
                }
                if password(&tx, &actor)?.is_some()
                    && !check(
                        &tx,
                        &actor,
                        body["currentPassword"].as_str().unwrap_or_default(),
                    )?
                {
                    return Err("当前密码错误".into());
                }
                set_password(
                    &tx,
                    &self.master,
                    &actor,
                    body["password"].as_str().ok_or("请输入新密码")?,
                )?;
            }
            "assign" => {
                let targets = match body.get("targets") {
                    Some(Value::Null) => vec![Value::Null],
                    Some(Value::Array(ids))
                        if !ids.is_empty() && ids.iter().all(Value::is_string) =>
                    {
                        ids.clone()
                    }
                    _ => return Err("请选择授权范围".into()),
                };
                let roles = body["roleIds"].as_array();
                let items = body["items"].as_array();
                if roles.is_some() == items.is_some() {
                    return Err("请选择一种授权方式".into());
                }
                let entries = roles
                    .or(items)
                    .filter(|v| !v.is_empty())
                    .ok_or("请选择角色或功能")?;
                for to in targets {
                    for entry in entries {
                        let grant = if roles.is_some() {
                            json!({"action":"grant","to":to,"roleId":entry})
                        } else {
                            json!({"action":"grant","to":to,"feature":entry["feature"],"delegate":entry.get("delegate").unwrap_or(&Value::Bool(false)),"level":entry["level"]})
                        };
                        tree.grant(&actor, &grant)?;
                    }
                }
                tree.sync_shares();
            }
            _ => tree.apply(&actor, &body)?,
        }
        if action == "purge" {
            let id = body["id"].as_str().ok_or("请选择用户")?;
            Uuid::parse_str(id).map_err(err)?;
            let pool = self.workspaces.get_mut().map_err(err)?;
            if pool
                .get(id)
                .is_some_and(|(w, _)| Arc::strong_count(&w.state) > 1)
            {
                return Err("该用户仍有请求在执行，请稍后重试".into());
            }
            pool.remove(id);
            tx.execute("DELETE FROM mcp_owners WHERE owner=?1", [id])
                .map_err(err)?;
            tx.execute("DELETE FROM recovery_codes WHERE id=?1", [id])
                .map_err(err)?;
            tx.execute("DELETE FROM account_keys WHERE id=?1", [id])
                .map_err(err)?;
            tx.execute("DELETE FROM credentials WHERE id=?1", [id])
                .map_err(err)?;
            tx.execute("INSERT INTO pending_removal VALUES(?1)", [id])
                .map_err(err)?;
        }
        runner::save_tree(&tx, &tree)?;
        if !matches!(
            action.as_str(),
            "password" | "resetPassword" | "batchShares" | "shareResource" | "revokeShare"
        ) {
            for target in self.tree.project_changes(&tree) {
                tx.execute(
                    "INSERT INTO account_events(actor,action,target) VALUES(?1,'runner.grant',?2)",
                    params![actor, target],
                )
                .map_err(err)?;
            }
        }
        tx.execute(
            "INSERT INTO account_events(actor,action,target) VALUES(?1,?2,?3)",
            params![actor, action, body["id"].as_str().or(body["to"].as_str())],
        )
        .map_err(err)?;
        let invalid = |current: bool, login: &Login| {
            !tree.active(&login.id)
                || match action.as_str() {
                    "resetPassword" => body["id"] == login.id,
                    "password" => login.id == actor && !current,
                    _ => false,
                }
        };
        let revoked = self.server.revoke(&tx, invalid, token)?;
        let end_desktop = self.login.as_ref().is_some_and(|login| {
            invalid(channel == Channel::Desktop && login.token == token, login)
        });
        tx.commit().map_err(err)?;
        self.server.forget(revoked);
        if let Ok(pool) = self.workspaces.get_mut() {
            for (user, id) in self.tree.lost_connections(&tree) {
                if let Some(state) = pool.get(user).and_then(|(ws, _)| ws.state.get()) {
                    state.clear_connection(&id);
                }
            }
        }
        self.tree = tree;
        if end_desktop {
            self.login = None;
            crate::mcp_switch::identity_changed();
        }
        if action == "purge" {
            cleanup(&self.data, db)?;
        }
        Ok(self.tree.snapshot(&actor, channel))
    }
}

fn reply(result: Result<Value, String>) -> Response {
    let mut res = match result {
        Ok(v) => crate::ok(v),
        Err(e) => crate::error(400, &e),
    }
    .into_response();
    res.headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    res
}

async fn endpoint(service: Service, req: Request, token: String) -> Result<Value, String> {
    let browser = req.extensions().get::<Browser>().is_some();
    let path = req.uri().path().to_owned();
    if req.method() == "GET" {
        let state = service.read().await;
        let channel = state.channel(browser);
        return match path.as_str() {
            "/accounts/session" => state.session(channel, &token),
            "/accounts/tree" => Ok(state
                .tree
                .snapshot(&state.authenticate(channel, &token)?.id, channel)),
            _ => Err("无效操作".into()),
        };
    }
    if req.method() != "POST" {
        return Err("无效操作".into());
    }
    let listener = req.extensions().get::<Browser>().cloned();
    let root = req.extensions().get::<crate::storage::Storage>().cloned();
    let Json(body) = Json::<Value>::from_request(req, &()).await.map_err(err)?;
    if path == "/accounts/change"
        && (body["action"] == "shareResource"
            || body["action"] == "batchShares"
            || (body["action"] == "saveRole" && body.get("changes").is_some()))
    {
        let state = service.read().await;
        let login = state.authenticate(state.channel(browser), &token)?;
        let mut tree = state.tree.clone();
        tree.apply(&login.id, &body)?;
        let changes = if body["action"] == "shareResource" {
            std::slice::from_ref(&body)
        } else {
            body["changes"]
                .as_array()
                .ok_or("共享变更格式错误")?
                .as_slice()
        };
        let mut checks = std::collections::BTreeMap::new();
        for change in changes.iter().filter(|c| !c["delegate"].is_null()) {
            let kind = change["kind"].as_str().ok_or("请选择连接类型")?;
            let id = change["resourceId"].as_str().ok_or("请选择连接")?;
            checks
                .entry(kind)
                .or_insert_with(std::collections::BTreeSet::new)
                .insert(id);
        }
        for (kind, ids) in checks {
            let root = root.as_ref().ok_or("连接存储不可用")?;
            let mut local = Vec::new();
            let mut incoming = Vec::new();
            for id in ids {
                if id.starts_with("share-") {
                    incoming.push(id);
                } else {
                    local.push(id);
                }
            }
            if !local.is_empty() {
                crate::http::validate_resources(root, login.workspace.as_ref(), kind, &local)
                    .await?;
            }
            if !incoming.is_empty() {
                let sources = state.shared_resources(&login.id, kind)?;
                let mut groups = HashMap::new();
                for id in incoming {
                    let source = sources
                        .iter()
                        .find(|r| r.id == id && r.can_delegate)
                        .ok_or("共享连接不可用")?;
                    let ws = source.workspace.as_ref();
                    groups
                        .entry(ws.map(|w| &w.dir))
                        .or_insert_with(|| (ws, Vec::new()))
                        .1
                        .push(source.resource_id.as_str());
                }
                for (workspace, group) in groups.into_values() {
                    crate::http::validate_resources(root, workspace, kind, &group).await?;
                }
            }
        }
    }
    // Password derivation and SQLite commits must not run on an async worker.
    tokio::task::spawn_blocking(move || {
        let mut state = service.blocking_write();
        // Closing Web drops the listener sender and clears sessions under
        // this lock. A slow login must not create a session after that.
        if listener.is_some_and(|browser| browser.0.has_changed().is_err()) {
            return Err("Web 服务已关闭".into());
        }
        let channel = state.channel(browser);
        match path.as_str() {
            "/accounts/recover" => state.recover_password(body),
            "/accounts/recovery/generate" => state.manage_recovery(channel, &token, body, false),
            "/accounts/recovery/revoke" => state.manage_recovery(channel, &token, body, true),
            "/accounts/login" => state.change_session(channel, &token, Some(body)),
            "/accounts/logout" => state.change_session(channel, &token, None),
            "/accounts/renew" => state.renew(channel, &token),
            "/accounts/change" => state.change(channel, &token, body),
            _ => Err("无效操作".into()),
        }
    })
    .await
    .map_err(err)?
}

fn permitted(tree: &Tree, id: &str, path: &str) -> bool {
    if id == "root" {
        return true;
    }
    let feature = match path
        .trim_start_matches('/')
        .split('/')
        .next()
        .unwrap_or_default()
    {
        "json" => "json-tools",
        "jsonEditor" => "json-editor",
        "tencentCos" => "tencent-cos",
        "imageTools" => "image-tools",
        "batchDownload" => "batch-download",
        "iconfont" => "iconfont",
        "redis" => "redis",
        "databaseManager" => "database-manager",
        "codeConvert" => "code-convert",
        "dbMigrate" => "db-migrate",
        "mysqlConn" => return tree.allows(id, "db-migrate") || tree.allows(id, "quick-sql"),
        "documentViewer" => "document-viewer",
        "mindMap" => "mind-map",
        "quickSql" => "quick-sql",
        "httpClient" => "http-client",
        "mcpSettings" => "mcp-settings",
        "vault" | "appDownloads" => return true,
        "localFiles" if matches!(path, "/localFiles/fs/browse" | "/localFiles/fs/pick") => {
            return tree.allows(id, "batch-download") || tree.allows(id, "image-tools")
        }
        _ => return false,
    };
    tree.allows(id, feature)
}

#[derive(Clone)]
pub(crate) struct DesktopMedia;

#[derive(Clone)]
pub(crate) struct Authenticated;
#[derive(Clone, Copy)]
pub(crate) struct GitAccess(pub bool);

// Desktop connection requests retain the account read lock. Web requests
// and HTTP client uploads release it, so authorize again at dispatch.
#[derive(Clone)]
pub(crate) enum ShareAccess {
    Desktop(Vec<SharedResource>),
    Deferred(Service, Channel, String),
}

pub(crate) struct HttpGrants {
    pub actor: String,
    pub actor_name: String,
    pub rows: Vec<SharedResource>,
    // Serialize account changes with the short worker operations. Drop
    // before executing an outbound HTTP request (possibly to this server).
    _guard: tokio::sync::OwnedRwLockReadGuard<Accounts>,
}

impl ShareAccess {
    pub async fn http_grants(self) -> Result<HttpGrants, String> {
        let Self::Deferred(service, channel, token) = self else {
            return Err("缺少 HTTP 账号信息".into());
        };
        let state = service.read_owned().await;
        let actor = state.authenticate(channel, &token)?.id.clone();
        if !state.tree.allows(&actor, "http-client") {
            return Err("没有 HTTP 客户端使用权限".into());
        }
        Ok(HttpGrants {
            rows: state.shared_resources(&actor, "http")?,
            actor_name: state.tree.username(&actor).unwrap_or_default(),
            actor,
            _guard: state,
        })
    }

    pub async fn resolve(self, kind: &str) -> Result<Vec<SharedResource>, String> {
        match self {
            Self::Desktop(rows) => Ok(rows),
            Self::Deferred(service, channel, token) => {
                let accounts = service.read().await;
                let login = accounts.authenticate(channel, &token)?;
                accounts.shared_resources(&login.id, kind)
            }
        }
    }
}

pub(crate) async fn gate(State(service): State<Service>, mut req: Request, next: Next) -> Response {
    let path = req.uri().path();
    // Query watches authenticate with a single-use ticket in the first WS frame.
    if path == "/mcp" || path == "/healthz" || crate::http::query_watch::is_upgrade(&req) {
        return next.run(req).await;
    }
    // Read bounded settings writes before taking the authorization lock.
    let settings = path == "/mcpSettings" || path.starts_with("/mcpSettings/");
    if settings && matches!(req.method().as_str(), "PUT" | "PATCH" | "POST") {
        let body = std::mem::take(req.body_mut());
        let Ok(bytes) = axum::body::to_bytes(body, 1024 * 1024).await else {
            return crate::error(400, "无法读取 MCP 设置").into_response();
        };
        *req.body_mut() = bytes.into();
    }
    let path = req.uri().path();
    let browser = req.extensions().get::<Browser>().is_some();
    let token = req
        .headers()
        .get("x-super-toolbox-account")
        .and_then(|h| h.to_str().ok())
        .unwrap_or("");
    if path.starts_with("/accounts/") {
        let token = token.to_owned();
        if !matches!(
            path,
            "/accounts/session" | "/accounts/login" | "/accounts/logout" | "/accounts/recover"
        ) {
            let state = service.read().await;
            if state.authenticate(state.channel(browser), &token).is_err() {
                return crate::error(401, "会话已失效，请重新登录").into_response();
            }
        }
        return reply(endpoint(service, req, token).await);
    }
    let state = service.clone().read_owned().await;
    // Audio/video elements cannot supply custom account headers. Only accept
    // the desktop media ticket already validated by the outer middleware.
    let channel = state.channel(browser);
    if channel == Channel::Desktop
        && req.extensions().get::<DesktopMedia>().is_some()
        && state.login.as_ref().is_some_and(|login| login.id == "root")
    {
        return next.run(req).await;
    }
    let Ok(login) = state.authenticate(channel, token) else {
        return crate::error(401, "会话已失效，请重新登录").into_response();
    };
    if path == "/ai" {
        if login.id != "root" {
            return crate::error(403, "仅 root 可使用 AI 集成").into_response();
        }
        drop(state);
        req.extensions_mut().insert(crate::ai::Root);
        return next.run(req).await;
    }
    if path.starts_with("/projectRunner/") {
        let actor = runner::Actor {
            id: login.id.clone(),
            service,
            channel,
            token: token.to_owned(),
        };
        req.extensions_mut().insert(actor);
        req.extensions_mut().insert(Authenticated);
        drop(state);
        return next.run(req).await;
    }
    if !permitted(&state.tree, &login.id, path) {
        return crate::error(403, "没有该功能的使用权限").into_response();
    }
    if settings {
        if login.id != "root"
            && !(matches!(path, "/mcpSettings" | "/mcpSettings/" | "/mcpSettings/lan")
                && req.method() == "GET"
                || path == "/mcpSettings/keys" && req.method() == "POST"
                || path.starts_with("/mcpSettings/keys/")
                    && matches!(req.method().as_str(), "DELETE" | "PATCH"))
        {
            return crate::error(403, "仅 root 可修改全局 MCP 设置").into_response();
        }
    }
    let git_access = path
        .starts_with("/git/")
        .then_some(GitAccess(login.id == "root"));
    let server_settings = path == "/serverSettings" || path.starts_with("/serverSettings/");
    let kind = match path.trim_start_matches('/').split('/').next() {
        Some("httpClient") => Some("http"),
        Some("databaseManager") => Some("mysql"),
        Some("redis") => Some("redis"),
        Some("tencentCos") => Some("cos"),
        _ => None,
    };
    if let Some(kind) = kind {
        let shares = if channel == Channel::Web || kind == "http" {
            ShareAccess::Deferred(service, channel, token.to_owned())
        } else {
            ShareAccess::Desktop(state.shared_resources(&login.id, kind).unwrap_or_default())
        };
        req.extensions_mut().insert(shares);
    }
    req.extensions_mut().insert(Authenticated);
    if let Some(access) = git_access {
        req.extensions_mut().insert(access);
    }
    if let Some(workspace) = login.workspace.clone() {
        req.extensions_mut().insert(workspace);
    }
    if settings {
        let policy = state.settings_policy(&login.id);
        req.extensions_mut().insert(Settings {
            policy,
            accounts: Arc::new(state),
        });
        return next.run(req).await;
    }
    if channel == Channel::Web || server_settings || kind == Some("http") || req.uri().path() == "/localFiles/fs/pick" {
        // Hold only this user's workspace until completion. A long query must
        // not block logins, cancellation or session expiry for the whole team.
        let _workspace = login.workspace.clone();
        drop(state);
        return next.run(req).await;
    }
    next.run(req).await
}

#[cfg(test)]
mod tests;
