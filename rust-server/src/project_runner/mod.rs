// Trust is managed by local root. Trusted projects run as the service user.
// Only structured configuration is accepted. No shell or client-supplied PID.
mod access;
mod mcp;
pub(crate) use mcp::project_mcp;
mod build;
mod configs;
mod debug;
mod jdwp;
mod directories;
mod discovery;
mod environment;
pub(crate) use environment::git as git_environment;
mod files;
mod idea;
mod journal;
mod logs;
mod portable;
mod process;
mod shorten;
mod sync;
mod vault;
#[cfg(windows)]
mod windows_job;
use crate::accounts::{Browser, Key};
use axum::{
    extract::{DefaultBodyLimit, FromRequest, Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
pub use process::{has_desktop_project_runs, shutdown};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::sync::Mutex;

#[derive(Clone, Serialize, Deserialize, PartialEq)]
struct Snapshot {
    #[serde(default)]
    missing_build: Vec<String>,
    #[serde(default)]
    missing_run: Vec<String>,
    #[serde(default = "new_revision")]
    revision: String,
    id: String,
    root: PathBuf,
    config: idea::Config,
    port: Option<u16>,
    #[serde(default)]
    debug_port: Option<u16>,
    #[serde(default)]
    debug_spring_profile: String,
}

fn validate_debug(port: Option<u16>, profile: &str) -> Result<(), String> {
    if port == Some(0) {
        return Err("Debug 启动端口无效".into());
    }
    if !profile.is_empty() && !profile.split(',').all(idea::manual::profile_name) {
        return Err("Debug Spring Profile 无效".into());
    }
    Ok(())
}

fn new_revision() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn profile(root: &Path, c: &idea::Config) -> Value {
    json!({"root":root,"name":c.name,"module":c.module,"mainClass":c.main_class,
        "shortenCommandLine":c.shorten_command_line,"springProfile":c.spring_profile,"workDir":c.work_dir,"jdk":c.jdk,"settings":c.settings,"profile":c.profile,
        "buildLogEncoding":c.build_log_encoding,"runLogEncoding":c.run_log_encoding,
        "buildEnv":c.build_env.keys().collect::<Vec<_>>(),"runEnv":c.run_env.keys().collect::<Vec<_>>(),
        "missing":c.missing,"vmOptions":c.vm_options.len(),"args":c.args.len()})
}

impl Snapshot {
    fn effective_port(&self, debug: bool) -> Option<u16> {
        if debug {
            self.debug_port.or(self.port)
        } else {
            self.port
        }
    }

    fn effective_profile(&self, debug: bool) -> &str {
        if debug && !self.debug_spring_profile.is_empty() {
            &self.debug_spring_profile
        } else {
            &self.config.spring_profile
        }
    }

    // The active snapshot already contains resolved Debug overrides. Ignore
    // display-only changes and settings that apply only to the other mode.
    fn differs_from_saved(&self, saved: &Snapshot, debug: bool) -> bool {
        let a = &self.config;
        let b = &saved.config;
        self.port != saved.effective_port(debug)
            || a.spring_profile != saved.effective_profile(debug)
            || a.main_class != b.main_class
            || a.module != b.module
            || a.jdk != b.jdk
            || a.profile != b.profile
            || a.settings != b.settings
            || a.build_env != b.build_env
            || a.run_env != b.run_env
            || a.build_log_encoding != b.build_log_encoding
            || a.run_log_encoding != b.run_log_encoding
            || a.work_dir != b.work_dir
            || a.vm_options != b.vm_options
            || a.args != b.args
            || a.shorten_command_line != b.shorten_command_line
    }
}

struct Entry {
    log_revision: String,
    snapshot: Arc<Snapshot>,
    run: process::Run,
    debug_run: process::Run,
}
impl Entry {
    fn new(snapshot: Snapshot) -> Self {
        Self {
            log_revision: new_revision(),
            snapshot: Arc::new(snapshot),
            run: Default::default(),
            debug_run: Default::default(),
        }
    }
    fn active(&self) -> bool {
        self.run.active() || self.debug_run.active()
    }
    fn launch_snapshot(&self, debug: bool) -> Arc<Snapshot> {
        let mut snapshot = self.snapshot.clone();
        if debug {
            let s = Arc::make_mut(&mut snapshot);
            s.port = self.snapshot.effective_port(debug);
            s.config.spring_profile = self.snapshot.effective_profile(debug).into();
        }
        snapshot
    }
    fn view(&self) -> Value {
        let mut data = profile(&self.snapshot.root, &self.snapshot.config);
        data["logRevision"] = json!(self.log_revision);
        data["revision"] = json!(self.snapshot.revision);
        data["missingBuild"] = json!(self.snapshot.missing_build);
        data["missingRun"] = json!(self.snapshot.missing_run);
        data["port"] = json!(self.snapshot.port);
        data["id"] = json!(self.snapshot.id);
        data["debugPort"] = json!(self.snapshot.debug_port);
        data["debugSpringProfile"] = json!(self.snapshot.debug_spring_profile);
        let mut normal = json!({});
        let mut debug = json!({});
        self.run.describe(&mut normal, &self.snapshot);
        self.debug_run.describe(&mut debug, &self.snapshot);
        let primary = if !self.run.active() && self.debug_run.active() {
            &debug
        } else {
            &normal
        };
        data.as_object_mut()
            .unwrap()
            .extend(primary.as_object().unwrap().clone());
        data["normalRun"] = normal;
        data["debugRun"] = debug;
        data
    }
}
#[derive(Default)]
struct Projects {
    environment: Arc<environment::Runtime>,
    disk: BTreeMap<PathBuf, Arc<files::Files>>,
    converted: BTreeSet<PathBuf>,
    warnings: BTreeMap<PathBuf, String>,
    trust: directories::Trust,
    scans: BTreeMap<String, discovery::Scan>,
    roots: BTreeSet<PathBuf>,
    entries: BTreeMap<String, Entry>,
}
struct Manager {
    file: PathBuf,
    key: Key,
    desktop: bool,
    projects: Mutex<Option<Projects>>,
}
fn web_roots() -> BTreeSet<PathBuf> {
    crate::config_env::var_os("RUNNER_ROOTS")
        .map(|raw| {
            std::env::split_paths(&raw)
                .filter(|p| p.is_absolute())
                .filter_map(|p| p.canonicalize().ok())
                .filter(|p| p.join("pom.xml").is_file())
                .collect()
        })
        .unwrap_or_default()
}
pub(crate) fn routes(data: &Path, key: Key, desktop: bool) -> Router {
    let state = Arc::new(Manager {
        file: data.join("java-projects.v1.enc"),
        key,
        desktop,
        projects: Mutex::new(None),
    });
    debug::register(data, &state);
    Router::new()
        .route("/projectRunner/{action}", post(handle))
        .layer(DefaultBodyLimit::max(512 * 1024))
        .with_state(state)
}

pub(crate) fn local(req: &Request, desktop: bool) -> bool {
    if req.extensions().get::<Browser>().is_some()
        || req.headers().contains_key("x-node-tools-service")
    {
        return false;
    }
    if desktop {
        // Desktop token, Host and Origin already checked by transport().
        return req.headers().contains_key("x-node-tools-desktop");
    }
    crate::http::local(req)
        && req
            .extensions()
            .get::<std::net::SocketAddr>()
            .is_some_and(|addr| addr.ip().is_loopback())
        && !["forwarded", "x-forwarded-for", "x-real-ip"]
            .iter()
            .any(|k| req.headers().contains_key(*k))
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Input {
    mode: Option<RunMode>,
    profile: Option<String>,
    module: Option<String>,
    #[serde(rename = "debugPort")]
    debug_port: Option<u16>,
    #[serde(rename = "debugSpringProfile")]
    debug_spring_profile: String,
    config: Option<idea::manual::Draft>,
    overwrite: bool,
    #[serde(rename = "copyFrom")]
    copy_from: String,
    original: Option<PathBuf>,
    #[serde(rename = "trustSubdirectories")]
    trust_subdirectories: bool,
    revision: String,
    projects: BTreeSet<PathBuf>,
    id: String,
    name: String,
    root: PathBuf,
    after: Option<u64>,
    before: Option<u64>,
    query: String,
    limit: Option<usize>,
    #[serde(rename = "readOnly")]
    read_only: bool,
    until: Option<u64>,
    #[serde(rename = "logMode")]
    log_mode: logs::Mode,
    #[serde(rename = "quick")]
    _legacy_quick: bool,
    port: Option<u16>,
}
#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum RunMode {
    Normal,
    Debug,
}
async fn handle(State(manager): State<Arc<Manager>>, req: Request) -> Response {
    let Some(actor) = req
        .extensions()
        .get::<crate::accounts::runner::Actor>()
        .cloned()
    else {
        return crate::error(403, "请先登录").into_response();
    };
    let git = req.uri().path() == "/projectRunner/gitEnvironment";
    let local_admin = actor.id == "root" && local(&req, manager.desktop);
    if !git && actor.id == "root" && !local_admin {
        return crate::error(403, "请使用本机 root 管理项目").into_response();
    }
    let action = req.uri().path().rsplit('/').next().unwrap_or("").to_owned();
    let Ok(Json(body)) = Json::<Value>::from_request(req, &()).await else {
        return crate::error(400, "运行参数无效").into_response();
    };
    let result = if git {
        if !actor.service.read().await.git_allowed(&actor) {
            return crate::error(403, "没有 Git 的使用权限").into_response();
        }
        manager.git_environment(body, local_admin).await
    } else {
        manager.authorized(&actor, &action, body).await
    };
    let result = match result {
        Err(message) if message == access::DENIED => {
            return crate::error(403, if git { "仅本机 root 可以管理 Git" } else { &message }).into_response()
        }
        other => other,
    };
    let mut res = match result {
        Ok(value) => crate::ok(value),
        Err(err) => crate::error(400, &err),
    }
    .into_response();
    res.headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    res
}

impl Manager {
    fn load(&self) -> Result<Projects, String> {
        let mut p = Projects {
            roots: if self.desktop {
                BTreeSet::new()
            } else {
                web_roots()
            },
            ..Default::default()
        };
        let (entries, converted) = vault::read(&self.file, &self.key)?;
        p.converted = converted;
        for s in entries {
            if self.desktop {
                p.roots.insert(s.root.clone());
            }
            p.entries.insert(s.id.clone(), Entry::new(s));
        }
        // Existing App snapshots and Web environment entries seed the initial
        // list only. A persisted empty list is a deliberate revocation.
        p.trust = vault::read_trust(&self.trust_file(), &self.key)?
            .unwrap_or_else(|| directories::Trust::initial(&p.roots));
        p.roots = p.trust.reconcile();
        Ok(p)
    }
    async fn execute(&self, action: &str, input: Input) -> Result<Value, String> {
        if action == "pick" && self.desktop {
            let path = tokio::task::spawn_blocking(|| crate::desktop_logs::picker::pick(true))
                .await
                .map_err(|_| "目录选择失败")??;
            return Ok(json!(path));
        }
        if action == "browse" {
            return tokio::task::spawn_blocking(move || directories::browse(input.root))
                .await
                .map_err(|_| "读取目录失败")?;
        }
        if matches!(action, "saveDirectory" | "deleteDirectory") {
            return self.change(action, input).await;
        }
        let mut guard = self.projects.lock().await;
        if guard.is_none() {
            *guard = Some(self.load()?);
        }
        let p = guard.as_mut().unwrap();
        if matches!(action, "rescan" | "restore") {
            let scan = if action == "restore" {
                sync::Scan::Restore
            } else {
                sync::Scan::Rescan
            };
            drop(guard);
            self.sync_projects(true, false, Some((&input.root, scan)), None)
                .await?;
            return Ok(json!({}));
        }
        if action == "directories" {
            return Ok(p.trust.view(self.desktop));
        }
        if matches!(action, "list" | "reload") {
            drop(guard);
            return self.list(action == "reload").await;
        }
        if matches!(
            action,
            "import" | "preview" | "discover" | "saveConfig" | "editValues"
        ) {
            drop(guard);
            return self.configure(action, input).await;
        }
        let entry = p
            .entries
            .get(&input.id)
            .filter(|e| p.roots.contains(&e.snapshot.root))
            .ok_or("未找到已授权的项目")?;
        if matches!(action, "stop" | "forceStop" | "restart")
            && input.mode.is_none()
            && entry.run.active()
            && entry.debug_run.active()
        {
            return Err("请指定普通或 Debug 实例".into());
        }
        let debug = action == "startDebug"
            || (matches!(action, "logs" | "stop" | "forceStop" | "restart")
                && input.mode.map_or_else(
                    || !entry.run.active() && entry.debug_run.active(),
                    |m| m == RunMode::Debug,
                ));
        let run = if debug { &entry.debug_run } else { &entry.run };
        match action {
            "cacheAvailable" => {
                let snapshot = entry.snapshot.clone();
                let tools = self.resolve_environment(p, &snapshot).await;
                drop(guard);
                let (jdk, maven) = tools?;
                let file = self.file.clone();
                let key = self.key.clone();
                let git = git_environment::for_build(self, &snapshot.root).await;
                return tokio::task::spawn_blocking(move || {
                    let cache = build::Cache::with_git(&file, &snapshot, &key, jdk, maven, git);
                    json!(cache.lookup(&snapshot).is_ok())
                })
                .await
                .map_err(|_| "检查编译缓存失败".into());
            }
            "status" => return Ok(entry.view()),
            "logs" => {
                let project = entry.view();
                let run = run.clone();
                let root = entry.snapshot.root.clone();
                drop(guard);
                return tokio::task::spawn_blocking(move || {
                    let mut page = run.page(&root, debug, &input)?;
                    page["project"] = project;
                    Ok(page)
                })
                .await
                .map_err(|_| "日志读取失败")?;
            }
            "remove" => {
                if entry.active() {
                    return Err("请先停止项目".into());
                }
                let root = entry.snapshot.root.clone();
                self.commit_config(p, &root, &input.id, None)?;
                p.entries.remove(&input.id);
            }
            "stop" => run.stop()?,
            "forceStop" => run.force_stop()?,
            "compile" | "clean" | "recompile" | "package" | "packageTest" | "start" | "restart"
            | "startDebug" => {
                let launch = matches!(action, "start" | "restart" | "startDebug");
                let root = &entry.snapshot.root;
                p.checked_root(root)?;
                if !directories::pom(root)
                    || p.warnings.contains_key(root)
                    || p.disk.get(root).map(AsRef::as_ref) != Some(&files::read(root)?)
                {
                    return Err("项目配置已变化或不可用，请刷新确认后再运行".into());
                }
                if launch && !entry.snapshot.missing_run.is_empty() {
                    return Err("请先编辑配置，补齐本机缺失的变量".into());
                }
                let (jdk, maven) = self.resolve_environment(p, &entry.snapshot).await?;
                let git = git_environment::for_build(self, root).await;
                let cache = build::Cache::with_git(&self.file, &entry.snapshot, &self.key, jdk, maven, git);
                let peer = if debug { &entry.run } else { &entry.debug_run };
                let shared = if matches!(action, "start" | "startDebug") {
                    peer.shared_build(&cache, &entry.snapshot)
                } else {
                    None
                };
                let cached = if shared.is_some() {
                    Err("加入已有编译")
                } else if launch {
                    cache.lookup(&entry.snapshot)
                } else {
                    Err("手动执行 Maven")
                };
                let goal = build::Goal::select(action, cached.is_ok());
                let compile = goal != build::Goal::Cached;
                if compile && shared.is_none() && cache.maven.is_none() {
                    return Err(
                        "未找到可用的 Maven，请在项目运行中添加或下载 Maven".into(),
                    );
                }
                if compile && goal != build::Goal::Clean && !entry.snapshot.missing_build.is_empty()
                {
                    return Err("请先编辑配置，补齐本机缺失的变量".into());
                }
                if compile && goal != build::Goal::Clean {
                    let missing = idea::build_missing(root, &entry.snapshot.config)?;
                    if !missing.is_empty() {
                        return Err(format!("缺少必填编译变量：{}", missing.join("、")));
                    }
                }
                if goal.cleans()
                    && p.entries
                        .values()
                        .any(|e| e.snapshot.root == entry.snapshot.root && e.active())
                {
                    return Err("请先停止同一项目的运行配置再清理编译缓存".into());
                }
                if shared.is_none()
                    && p.entries.values().any(|e| {
                        e.snapshot.root == entry.snapshot.root
                            && (e.run.building() || e.debug_run.building())
                    })
                {
                    return Err("同一项目正在编译，请稍后再试".into());
                }
                run.begin(
                    entry.launch_snapshot(debug),
                    action,
                    self.desktop,
                    cache,
                    cached,
                    shared,
                )?;
                if compile {
                    for other in p
                        .entries
                        .values()
                        .filter(|e| e.snapshot.root == entry.snapshot.root)
                    {
                        for sibling in [&other.run, &other.debug_run] {
                            if !std::ptr::eq(run, sibling) && !sibling.active() {
                                sibling.invalidate();
                            }
                        }
                    }
                }
            }
            _ => return Err("未知项目操作".into()),
        }
        Ok(json!(true))
    }
    fn save(&self, p: &Projects, id: &str, replace: Option<&Snapshot>) -> Result<(), String> {
        let snapshots = p
            .entries
            .values()
            .map(|e| e.snapshot.as_ref())
            .filter(|s| s.id != id)
            .chain(replace)
            .collect::<Vec<_>>();
        vault::save(&self.file, &self.key, &snapshots, &p.converted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[tokio::test]
    async fn branch_rescan_and_explicit_restore() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::write(
            root.join("pom.xml"),
            "<project><artifactId>demo</artifactId></project>",
        )
        .unwrap();
        let manager = Manager {
            desktop: true,
            key: Key::new([7; 32]),
            file: root.join("runner.enc"),
            projects: Mutex::new(Some(Projects {
                roots: BTreeSet::from([root.clone()]),
                ..Default::default()
            })),
        };
        let input = || Input {
            root: root.clone(),
            ..Default::default()
        };
        assert!(manager.execute("rescan", Input::default()).await.is_err());
        manager.execute("rescan", input()).await.unwrap();
        assert!(manager.list(false).await.unwrap()["projects"]
            .as_array()
            .unwrap()
            .is_empty());
        fs::create_dir(root.join(".idea")).unwrap();
        fs::write(root.join(".idea/workspace.xml"),r#"<project><component name="RunManager"><configuration type="Application" name="App"><option name="MAIN_CLASS_NAME" value="example.Main"/><envs><env name="TOKEN" value="fake-secret"/></envs></configuration></component></project>"#).unwrap();
        manager.execute("rescan", input()).await.unwrap();
        let list = manager.list(false).await.unwrap();
        let id = list["projects"][0]["id"].as_str().unwrap();
        let before = files::read(&root).unwrap();
        assert!(!before
            .values()
            .any(|v| String::from_utf8_lossy(v).contains("fake-secret")));
        let base = root.join(".super-toolbox");
        fs::remove_file(base.join("run/App.json")).unwrap();
        manager.execute("rescan", input()).await.unwrap();
        assert_eq!(
            manager.list(false).await.unwrap()["issues"][0]["canRestore"],
            true
        );
        assert!(!base.join("run/App.json").exists());
        manager.execute("restore", input()).await.unwrap();
        assert_eq!(files::read(&root).unwrap(), before);
        assert!(manager.execute("restore", input()).await.is_err());
        for file in before.keys() {
            fs::remove_file(base.join(file)).unwrap();
        }
        *manager.projects.lock().await = None;
        let missing = manager.execute("list", Input::default()).await.unwrap();
        assert_eq!(missing["issues"][0]["canRestore"], true);
        assert!(files::read(&root).unwrap().is_empty());
        manager.execute("restore", input()).await.unwrap();
        let restored = manager.list(false).await.unwrap();
        assert_eq!(restored["issues"], json!([]));
        assert_eq!(restored["projects"][0]["id"], id);
        assert_eq!(restored["projects"][0]["missingRun"], json!([]));
        assert_eq!(files::read(&root).unwrap(), before);
        fs::write(base.join("run/App.json"), b"{").unwrap();
        assert!(manager.execute("rescan", input()).await.is_err());
        assert!(manager.execute("restore", input()).await.is_err());
        assert_eq!(fs::read(base.join("run/App.json")).unwrap(), b"{");
    }

    #[tokio::test]
    async fn snapshots_hide_values_reopen_without_idea_and_require_authorization() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::create_dir(root.join(".idea")).unwrap();
        fs::write(
            root.join("pom.xml"),
            "<project><artifactId>test</artifactId><url>${env.JOOQ_DEV_URL}</url></project>",
        )
        .unwrap();
        fs::write(root.join(".idea/workspace.xml"),r#"<project>
            <component name="MavenRunner"><option name="environmentProperties"><map><entry key="JOOQ_DEV_URL" value="fake-build-secret"/></map></option></component>
            <component name="RunManager"><configuration type="Application" name="test">
                <option name="MAIN_CLASS_NAME" value="example.Main"/>
                <envs><env name="API_TOKEN" value="fake-runtime-secret"/></envs>
            </configuration></component></project>"#).unwrap();
        let manager = Manager {
            desktop: true,
            key: Key::new([7; 32]),
            file: root.join("runner.enc"),
            projects: Mutex::new(None),
        };
        let input = || Input {
            root: root.clone(),
            name: "test".into(),
            ..Default::default()
        };
        assert!(manager.execute("preview", input()).await.is_err());
        manager
            .projects
            .lock()
            .await
            .as_mut()
            .unwrap()
            .roots
            .insert(root.clone());
        let preview = manager.execute("preview", input()).await.unwrap();
        let imported = manager.execute("import", input()).await.unwrap();
        assert_eq!(preview[0]["buildEnv"], json!(["JOOQ_DEV_URL"]));
        assert_eq!(imported["runEnv"], json!(["API_TOKEN"]));
        let raw = fs::read(&manager.file).unwrap();
        assert!(!String::from_utf8_lossy(&raw).contains("fake-"));
        assert!(vault::read(&manager.file, &Key::new([8; 32])).is_err());
        fs::remove_file(root.join(".idea/workspace.xml")).unwrap();
        *manager.projects.lock().await = None;
        let list = manager.execute("list", Input::default()).await.unwrap();
        // A new manager has no in-memory log buffer, even for the same config.
        let mut restored = list["projects"][0].clone();
        assert_ne!(restored["logRevision"], imported["logRevision"]);
        restored["logRevision"] = imported["logRevision"].clone();
        assert_eq!(restored, imported);
        assert!(!json!([list, preview, imported])
            .to_string()
            .contains("fake-"));
        let mut corrupted = raw;
        *corrupted.last_mut().unwrap() ^= 1;
        fs::write(&manager.file, corrupted).unwrap();
        assert!(manager.load().is_err());
    }

    #[test]
    fn no_remote_or_arbitrary_execution() {
        assert!(serde_json::from_value::<Input>(json!({"command":"not allowed"})).is_err());
        assert!(serde_json::from_value::<Input>(json!({"pid":123})).is_err());
        let mut req = Request::new(axum::body::Body::empty());
        assert!(!local(&req, true));
        req.headers_mut()
            .insert("x-node-tools-desktop", "fixture".parse().unwrap());
        assert!(local(&req, true));
        req.headers_mut()
            .insert("x-node-tools-service", "remote".parse().unwrap());
        assert!(!local(&req, true));
        req.headers_mut().remove("x-node-tools-service");
        req.extensions_mut()
            .insert(Browser(tokio::sync::watch::channel(()).1));
        assert!(!local(&req, true));
    }
}
