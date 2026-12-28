//! Per-service tool inventory. Project files contain requirements, never server paths.
mod catalog;
mod download;
pub(crate) mod git;
mod jobs;
mod registry;
mod scan;
mod storage;
pub(crate) use storage::{ai_storage, AiStorage};
mod usage;

use super::{vault, Key, Manager, Projects, Snapshot};
use jobs::Job;
use registry::Registry;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Kind {
    Jdk,
    Maven,
}

#[derive(Default)]
pub(super) struct Runtime {
    job: Mutex<Option<Job>>,
    storage_view: Mutex<Option<Value>>,
    writes: Mutex<()>,
    ai: Arc<tokio::sync::RwLock<()>>,
    inspecting: tokio::sync::Mutex<()>,
}

pub(super) struct Access {
    pub(super) owner: String,
    pub(super) manage: bool,
}

#[derive(Clone)]
struct Store {
    file: PathBuf,
    key: Key,
    runtime: Arc<Runtime>,
}
pub(super) fn jdk_major(path: &Path) -> Option<u32> {
    scan::inspect(Kind::Jdk, path).major
}
pub(super) fn major(name: &str) -> Option<u32> {
    scan::major(name)
}

const LABEL: &[u8] = b"node-tools/project-runner/environment/v1";
const DENIED: &str = "环境记录不可用，请重试";

impl Store {
    fn new(manager: &Manager, p: &Projects) -> Self {
        Store {
            file: manager.file.with_file_name("java-environment.v1.enc"),
            key: manager.key.clone(),
            runtime: p.environment.clone(),
        }
    }
    fn load(&self) -> Result<Registry, String> {
        Ok(vault::load(&self.file, &self.key, LABEL)?.unwrap_or_default())
    }
    fn save(&self, reg: &Registry) -> Result<(), String> {
        vault::persist(&self.file, &self.key, LABEL, reg)
    }
    fn job(&self) -> Option<Job> {
        self.runtime
            .job
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
    fn state(&self, access: &Access) -> Result<Value, String> {
        // Read the job first. Completion is only published after the file is committed.
        let job = self.job().filter(|j| !j.storage());
        let mut registry = self.load()?;
        // Read-only checks discover tools in memory. Show the same inventory in the drawer.
        if !access.manage {
            registry.discover();
        }
        let mut state = registry.view()?;
        state["job"] = json!(job);
        if let Some(job) = job {
            state["job"]["canCancel"] = json!(job.cancellable() && job.can_cancel(access));
        }
        Ok(state)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Bindings {
    jdk: String,
    maven: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
struct Request {
    action: String,
    kind: Option<Kind>,
    version: String,
    source: String,
    id: String,
    path: String,
    directory: PathBuf,
    migrate: Option<bool>,
    scope: String,
    tool_id: Option<String>,
    bindings: Option<Bindings>,
    expected: Option<Bindings>,
    revision: String,
}

impl Request {
    fn kind(&self) -> Result<Kind, String> {
        self.kind.ok_or_else(|| "请选择环境类型".into())
    }
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|_| "处理服务端环境失败")?
}

fn check_projects(projects: &Projects, directory: &Path) -> Result<(), String> {
    for entry in projects.entries.values() {
        for (run, mode) in [(&entry.run, "普通"), (&entry.debug_run, "Debug")] {
            if run.uses_tool(directory) {
                return Err(format!(
                    "启动配置「{}」的{}任务正在使用此工具，请先停止任务后重试",
                    entry.snapshot.config.name, mode
                ));
            }
        }
    }
    Ok(())
}

impl Manager {
    pub(super) async fn environment(&self, body: Value, access: Access) -> Result<Value, String> {
        let input: Request = serde_json::from_value(body).map_err(|_| "环境参数无效")?;
        if input.action == "versions" {
            return Ok(json!(
                catalog::versions(input.kind()?, &input.version).await?
            ));
        }
        let mut guard = self.projects.lock().await;
        if guard.is_none() {
            *guard = Some(self.load()?);
        }
        let projects = guard.as_ref().unwrap();
        let store = Store::new(self, projects);
        if matches!(
            input.action.as_str(),
            "storage" | "previewStorage" | "saveStorage" | "cancelStorage"
        ) {
            return store.storage(input, &access, projects).await;
        }
        if input.action != "list" {
            store.ensure_idle_storage()?;
        }
        if matches!(input.action.as_str(), "check" | "bind") {
            let snapshot = if input.id.is_empty() && input.action == "check" {
                None
            } else {
                let entry = projects
                    .entries
                    .get(&input.id)
                    .ok_or("请先选择已授权的启动配置")?;
                projects.checked_root(&entry.snapshot.root)?;
                if input.revision != entry.snapshot.revision {
                    return Err("启动配置已变化，请刷新重试".into());
                }
                Some(entry.snapshot.clone())
            };
            drop(guard);
            return blocking(move || {
                let _guard = store.runtime.writes.lock().map_err(|_| DENIED)?;
                let mut reg = store.load()?;
                let save = reg.discover();
                if input.action == "bind" {
                    reg.bind(snapshot.as_deref().ok_or("请选择启动配置")?, &input)?;
                }
                if access.manage && (save || input.action == "bind") {
                    store.save(&reg)?;
                }
                let requested = snapshot
                    .as_ref()
                    .map_or(input.version.as_str(), |s| s.config.jdk.as_str());
                Ok(reg.check(snapshot.as_deref(), requested))
            })
            .await;
        }
        if input.action == "delete" {
            let runtime = store.runtime.clone();
            let _inspection = runtime
                .inspecting
                .try_lock()
                .map_err(|_| "正在检测工具占用，请稍后重试")?;
            // Only inspect a server-owned installation. Never probe an arbitrary client path.
            let target = store.load()?.deletion_target(&input)?;
            if let Some(path) = &target {
                check_projects(projects, path)?;
            }
            drop(guard);
            let checked = match target {
                Some(path) => Some(usage::check(path).await?),
                None => None,
            };
            // Launch and restart may have raced the scan. Keep the project lock
            // through the final ownership check and the actual removal.
            let guard = self.projects.try_lock().map_err(|_| usage::RETRY)?;
            check_projects(guard.as_ref().ok_or(DENIED)?, &input.directory)?;
            return blocking(move || store.mutate(input, &access, checked)).await;
        }
        drop(guard);
        match input.action.as_str() {
            "scan" | "download" => store.start(input, &access)?,
            "cancel" => store.cancel(&input.id, &access, false)?,
            "list" => {}
            "reveal" => {
                let entry = store.load()?.get(&input.id)?.directory.clone();
                if !entry.is_dir() || !entry.is_absolute() || scan::normalize(&entry) != entry {
                    return Err("工具目录已变化或不存在".into());
                }
                crate::storage::open_directory(&entry)
                    .await
                    .map_err(|_| "无法打开服务端目录")?;
            }
            _ => return blocking(move || store.mutate(input, &access, None)).await,
        }
        blocking(move || store.state(&access)).await
    }

    pub(super) async fn resolve_environment(
        &self,
        p: &Projects,
        s: &Snapshot,
    ) -> Result<(PathBuf, Option<PathBuf>), String> {
        let store = Store::new(self, p);
        store.ensure_idle_storage()?;
        let s = s.clone();
        blocking(move || {
            let mut reg = store.load()?;
            reg.discover();
            reg.resolve(&s)
        })
        .await
    }
}
