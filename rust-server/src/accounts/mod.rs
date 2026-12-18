// Desktop identity lives on the embedded server. Neither an account ID in a
// request nor a missing session header can select a different workspace.
mod tree;
use crate::http::HttpState;
use axum::{
    extract::{FromRequest, Request, State},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use ring::pbkdf2;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::{
    num::NonZeroU32,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{OnceCell, RwLock};
use tree::Tree;
use uuid::Uuid;

const FEATURES: &[&str] = &[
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
    "git",
];
const DEVICE_FEATURES: &[&str] = &["mcp-settings", "lan-share"];
const ITERATIONS: NonZeroU32 = NonZeroU32::new(600_000).unwrap();

#[derive(Clone)]
pub(crate) struct Workspace {
    pub dir: PathBuf,
    pub state: Arc<OnceCell<HttpState>>,
}
struct Login {
    id: String,
    token: String,
    workspace: Option<Workspace>,
}
pub(crate) struct Accounts {
    db: Mutex<Connection>,
    tree: Tree,
    data: PathBuf,
    login: Option<Login>,
    failures: u32,
    retry: Option<Instant>,
}
type Service = Arc<RwLock<Accounts>>;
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
fn set_password(db: &Connection, id: &str, value: &str) -> Result<(), String> {
    if value.is_empty() && id == "root" {
        db.execute("DELETE FROM credentials WHERE id='root'", [])
            .map_err(err)?;
        return Ok(());
    }
    if !(8..=128).contains(&value.chars().count()) || value.trim().is_empty() {
        return Err("密码需要 8 至 128 个字符".into());
    }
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
    pub(crate) fn open(data: &Path) -> Result<Service, String> {
        let db = Connection::open(data.join("accounts.db")).map_err(err)?;
        db.execute_batch("PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS directory (id INTEGER PRIMARY KEY CHECK(id=1),tree TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS credentials(id TEXT PRIMARY KEY,salt BLOB NOT NULL,digest BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS pending_removal(id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS account_events(at INTEGER DEFAULT(unixepoch()),actor TEXT,action TEXT,target TEXT);").map_err(err)?;
        let raw = db
            .query_row("SELECT tree FROM directory WHERE id=1", [], |r| {
                r.get::<_, String>(0)
            })
            .optional()
            .map_err(err)?;
        let tree = match raw {
            Some(raw) => serde_json::from_str(&raw).map_err(err)?,
            None => Tree::default(),
        };
        let data = data.join("user-data");
        std::fs::create_dir_all(&data).map_err(err)?;
        if data.is_symlink() {
            return Err("用户数据目录不能是符号链接".into());
        }
        if let Err(e) = cleanup(&data, &db) {
            eprintln!("{e}")
        }
        // Existing single-user installations retain their original files and desktop access.
        let login = password(&db, "root")?.is_none().then(|| Login {
            id: "root".into(),
            token: String::new(),
            workspace: None,
        });
        Ok(Arc::new(RwLock::new(Self {
            db: Mutex::new(db),
            tree,
            data,
            login,
            failures: 0,
            retry: None,
        })))
    }
    fn session(&self) -> Result<Value, String> {
        let Some(login) = &self.login else {
            return Ok(Value::Null);
        };
        let id = &login.id;
        let mut features = FEATURES
            .iter()
            .filter(|f| self.tree.allows(id, f))
            .copied()
            .collect::<Vec<_>>();
        if id == "root" {
            features.extend(DEVICE_FEATURES.iter().copied())
        }
        let has_password = password(&*self.db.lock().map_err(err)?, id)?.is_some();
        Ok(
            json!({"id":id,"username":self.tree.username(id),"token":login.token,"features":features,"hasPassword":has_password}),
        )
    }
    fn authenticate(&self, token: &str) -> Result<&Login, String> {
        self.login
            .as_ref()
            .filter(|v| v.token == token && self.tree.active(&v.id))
            .ok_or_else(|| "请重新登录".into())
    }
    fn change_session(&mut self, token: &str, body: Option<Value>) -> Result<Value, String> {
        let db = self.db.get_mut().map_err(err)?;
        if let Some(old) = &self.login {
            if old.token != token {
                return Err("会话已变更".into());
            }
            if old.id == "root" && password(db, "root")?.is_none() {
                return Err("请先设置 root 密码".into());
            }
        }
        if let Some(body) = body {
            if self.retry.is_some_and(|t| Instant::now() < t) {
                return Err("登录尝试过于频繁，请稍后重试".into());
            }
            let id = self
                .tree
                .id_by_name(body["username"].as_str().unwrap_or_default().trim())
                .unwrap_or_default();
            if !self.tree.active(&id)
                || !check(db, &id, body["password"].as_str().unwrap_or_default())?
            {
                self.failures += 1;
                if self.failures >= 5 {
                    self.retry = Some(Instant::now() + Duration::from_secs(30));
                }
                return Err("账号或密码错误，或账号已被冻结".into());
            }
            self.failures = 0;
            self.retry = None;
            let workspace = (id != "root").then(|| Workspace {
                dir: self.data.join(&id),
                state: Default::default(),
            });
            self.login = Some(Login {
                id,
                token: Uuid::new_v4().to_string(),
                workspace,
            });
        } else {
            self.login = None;
        }
        Ok(Value::Null)
    }
    fn change(&mut self, token: &str, mut body: Value) -> Result<Value, String> {
        let actor = self.authenticate(token)?.id.clone();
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
                set_password(&tx, &id, body["password"].as_str().ok_or("请输入密码")?)?;
            }
            "password" => {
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
                            json!({"action":"grant","to":to,"feature":entry["feature"],"delegate":entry["delegate"]})
                        };
                        tree.apply(&actor, &grant)?;
                    }
                }
            }
            _ => tree.apply(&actor, &body)?,
        }
        if action == "purge" {
            let id = body["id"].as_str().ok_or("请选择用户")?;
            Uuid::parse_str(id).map_err(err)?;
            tx.execute("DELETE FROM credentials WHERE id=?1", [id])
                .map_err(err)?;
            tx.execute("INSERT INTO pending_removal VALUES(?1)", [id])
                .map_err(err)?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO directory VALUES(1,?1)",
            [serde_json::to_string(&tree).map_err(err)?],
        )
        .map_err(err)?;
        tx.execute(
            "INSERT INTO account_events(actor,action,target) VALUES(?1,?2,?3)",
            params![actor, action, body["id"].as_str().or(body["to"].as_str())],
        )
        .map_err(err)?;
        tx.commit().map_err(err)?;
        self.tree = tree;
        if action == "purge" {
            cleanup(&self.data, db)?;
        }
        Ok(self.tree.snapshot(&actor))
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
    let path = req.uri().path().to_owned();
    if req.method() == "GET" {
        let state = service.read().await;
        return match path.as_str() {
            "/accounts/session" => state.session(),
            "/accounts/tree" => Ok(state.tree.snapshot(&state.authenticate(&token)?.id)),
            _ => Err("无效操作".into()),
        };
    }
    if req.method() != "POST" {
        return Err("无效操作".into());
    }
    let Json(body) = Json::<Value>::from_request(req, &()).await.map_err(err)?;
    // Password derivation and SQLite commits must not run on an async worker.
    tokio::task::spawn_blocking(move || {
        let mut state = service.blocking_write();
        match path.as_str() {
            "/accounts/login" => state.change_session(&token, Some(body)),
            "/accounts/logout" => state.change_session(&token, None),
            "/accounts/change" => state.change(&token, body),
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
        "git" => "git",
        "vault" | "appDownloads" => return true,
        "localFiles" if path == "/localFiles/fs/browse" => {
            return tree.allows(id, "batch-download")
                || tree.allows(id, "image-tools")
                || tree.allows(id, "git")
        }
        _ => return false,
    };
    tree.allows(id, feature)
}

#[derive(Clone)]
pub(crate) struct DesktopMedia;

pub(crate) async fn gate(State(service): State<Service>, mut req: Request, next: Next) -> Response {
    let path = req.uri().path();
    if path == "/mcp" || path == "/healthz" {
        return next.run(req).await;
    }
    let token = req
        .headers()
        .get("x-node-tools-account")
        .and_then(|h| h.to_str().ok())
        .unwrap_or("");
    if path.starts_with("/accounts/") {
        let token = token.to_owned();
        return reply(endpoint(service, req, token).await);
    }
    let state = service.read().await;
    // Audio/video elements cannot supply custom account headers. Only accept
    // the desktop media ticket already validated by the outer middleware.
    if req.extensions().get::<DesktopMedia>().is_some()
        && state.login.as_ref().is_some_and(|login| login.id == "root")
    {
        return next.run(req).await;
    }
    let Ok(login) = state.authenticate(token) else {
        return crate::error(401, "会话已失效，请重新登录").into_response();
    };
    if !permitted(&state.tree, &login.id, path) {
        return crate::error(403, "没有该功能的使用权限").into_response();
    }
    if let Some(workspace) = login.workspace.clone() {
        req.extensions_mut().insert(workspace);
    }
    // Keep the selected account stable until this request has finished.
    next.run(req).await
}

#[cfg(test)]
mod tests;
