//! One Git inventory for the whole service, independent of account workspaces.
mod download;
mod execution;
mod probe;
use super::{registry, scan, usage, Manager, Registry, Store, DENIED};
pub(in crate::project_runner) use execution::for_build;
pub(crate) use execution::{session, Program, Session};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use tokio::sync::{Mutex, RwLock};
use uuid::Uuid;

// Local metadata must stay accessible even when Git is missing.
pub(crate) fn requires_git(method: &str, path: &str) -> bool {
    let path = path.trim_end_matches('/');
    if method == "GET" && matches!(path, "git/repos" | "git/access") {
        return false;
    }
    !matches!(
        path.split('/').collect::<Vec<_>>().as_slice(),
        ["git", "repos", _, "rename" | "delete"]
    )
}

// A complete Git request uses a single executable, including safety preflights.
// Installation can run alongside reads, but never alongside migration or removal.
pub(crate) static GATE: RwLock<()> = RwLock::const_new(());
static DOWNLOAD: Mutex<()> = Mutex::const_new(());
const BUSY: &str = "Git 正在使用或依赖正在迁移，请稍后重试";
const UNAVAILABLE: &str = "服务端未检测到可用的 Git，请在「Git 环境」中重新检测或安装";
const INVALID: &str = "Git 安装目录已变化，无法确认归属";

#[derive(Default, Clone, Serialize, Deserialize)]
pub(super) struct Inventory {
    pub(super) installs: Vec<Install>,
    manual: Vec<PathBuf>,
    selected: String,
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Install {
    pub(super) id: String,
    pub(super) directory: PathBuf,
    pub(super) ownership: String,
    pub(super) executable: PathBuf,
}

#[derive(Serialize, Clone)]
struct Tool {
    id: String,
    path: PathBuf,
    source: &'static str,
    version: String,
    capabilities: Vec<String>,
    issue: Option<String>,
    orphaned: bool,
    #[serde(skip)]
    portable: Option<PathBuf>,
}

fn path_id(path: &Path) -> String {
    use ring::digest::{digest, SHA256};
    digest(&SHA256, path.as_os_str().as_encoded_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn rank(tool: &Tool) -> (usize, [u32; 4]) {
    let mut parts = [0; 4];
    for (n, v) in parts.iter_mut().zip(tool.version.split('.')) {
        *n = v.parse().unwrap_or_default();
    }
    (tool.capabilities.len(), parts)
}

impl Tool {
    fn candidate(path: PathBuf, source: &'static str) -> Self {
        Self {
            id: path_id(&path),
            path,
            source,
            version: String::new(),
            capabilities: vec![],
            issue: None,
            orphaned: false,
            portable: None,
        }
    }
    fn supported(&self, name: &str) -> bool {
        self.capabilities.iter().any(|c| c == name)
    }
    async fn inspect(&mut self, refresh: bool) {
        if self.issue.is_some() {
            return;
        }
        match probe::detect(&self.path, refresh).await {
            Err(e) => self.issue = Some(e),
            Ok(report) => {
                self.version = report.version;
                self.capabilities = report.capabilities;
                if !self.supported("basic") {
                    self.issue = Some("此 Git 不支持基本的仓库读取操作".into());
                }
            }
        }
    }
}

impl Install {
    fn owned(&self) -> bool {
        registry::owns(&self.directory, &self.ownership)
            && scan::normalize(&self.directory.join(&self.executable)).starts_with(&self.directory)
    }
}

impl Inventory {
    fn forget(&mut self, id: &str) -> Result<(), String> {
        if let Some(index) = self.installs.iter().position(|r| r.id == id) {
            if self.installs[index].owned() {
                return Err("安装归属已变化，请刷新后重试".into());
            }
            self.installs.remove(index);
        } else {
            let index = self
                .manual
                .iter()
                .position(|p| path_id(p) == id)
                .ok_or("只能移除手动添加或归属异常的 Git 记录")?;
            self.manual.remove(index);
        }
        Ok(())
    }

    fn candidates(&self) -> Vec<Tool> {
        let mut tools = vec![];
        for record in &self.installs {
            let path = record.directory.join(&record.executable);
            let mut tool = Tool::candidate(path, "download");
            tool.id = record.id.clone();
            tool.portable = Some(record.directory.clone());
            if !record.owned() {
                tool.orphaned = true;
                tool.issue = Some(INVALID.into());
            }
            tools.push(tool);
        }
        for (path, source) in self
            .manual
            .iter()
            .cloned()
            .map(|p| (p, "manual"))
            .chain(probe::candidates().into_iter().map(|p| (p, "system")))
        {
            let real = scan::normalize(&path);
            if self.installs.iter().any(|i| real.starts_with(&i.directory))
                || tools.iter().any(|t| scan::normalize(&t.path) == real)
            {
                continue;
            }
            tools.push(Tool::candidate(path, source));
        }
        tools
    }

    async fn tools(&self, refresh: bool) -> Vec<Tool> {
        let mut tools = self.candidates();
        for tool in &mut tools {
            tool.inspect(refresh).await;
        }
        tools.sort_by_key(|t| std::cmp::Reverse(rank(t)));
        tools
    }

    fn active<'a>(&self, tools: &'a [Tool]) -> Option<&'a Tool> {
        tools.iter().find(|t| {
            (self.selected.is_empty() || t.id == self.selected)
                && t.issue.is_none()
                && t.supported("basic")
        })
    }

    async fn state(&self, directory: PathBuf, manage: bool, refresh: bool) -> Value {
        let tools = self.tools(refresh).await;
        let active = self.active(&tools).map_or("", |t| &t.id);
        json!({"canManage":manage, "os":std::env::consts::OS, "arch":std::env::consts::ARCH,
            "directory":directory, "selected":self.selected, "active":active, "tools":tools,
            "downloadSources":download::sources()})
    }
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Request {
    action: String,
    path: String,
    id: String,
    version: String,
    source: download::Source,
}

impl Manager {
    pub(in crate::project_runner) async fn git_environment(
        &self,
        body: Value,
        manage: bool,
    ) -> Result<Value, String> {
        let req: Request = serde_json::from_value(body).map_err(|_| "Git 环境参数无效")?;
        let read = matches!(req.action.as_str(), "list" | "refresh");
        if !manage && !read {
            return Err(crate::project_runner::access::DENIED.into());
        }
        if req.action == "versions" {
            return Ok(json!(download::versions(req.source).await?));
        }
        let store = {
            let mut p = self.projects.lock().await;
            if p.is_none() {
                *p = Some(self.load()?);
            }
            Store::new(self, p.as_ref().unwrap())
        };
        if read || req.action == "download" {
            let _read = GATE.try_read().map_err(|_| BUSY)?;
            if !read {
                let _one = DOWNLOAD
                    .try_lock()
                    .map_err(|_| "已有 Git 下载任务正在执行")?;
                store.install_git(req.source, &req.version).await?;
            }
            let reg = store.load()?;
            return Ok(reg
                .git
                .state(reg.git_dir()?, manage, req.action == "refresh")
                .await);
        }
        // Let short, already-running status requests drain. Do not block
        // indefinitely on a network transfer, install or migration.
        let _write = tokio::time::timeout(std::time::Duration::from_secs(3), GATE.write())
            .await
            .map_err(|_| BUSY)?;
        let reg = store.load()?;
        let mut inventory = reg.git;
        let id = req.id.as_str();
        match req.action.as_str() {
            "add" => {
                let path = probe::resolve_launcher(Path::new(req.path.trim()));
                let name = if cfg!(windows) { "git.exe" } else { "git" };
                if !scan::local(&path)
                    || !path.is_file()
                    || !path
                        .file_name()
                        .is_some_and(|s| s.eq_ignore_ascii_case(name))
                {
                    return Err(format!("请选择服务端本机的 {name} 可执行文件"));
                }
                let real = scan::normalize(&path);
                if !scan::local(&real)
                    || inventory
                        .installs
                        .iter()
                        .any(|i| real.starts_with(&i.directory))
                {
                    return Err("请直接选择已下载的 Git 或提供有效本地路径".into());
                }
                let report = probe::detect(&path, true).await?;
                if !report.capabilities.iter().any(|c| c == "basic") {
                    return Err(UNAVAILABLE.into());
                }
                if let Some(existing) = inventory
                    .tools(false)
                    .await
                    .iter()
                    .find(|t| scan::normalize(&t.path) == real)
                {
                    inventory.selected = existing.id.clone();
                } else {
                    inventory.selected = path_id(&path);
                    inventory.manual.push(path);
                }
            }
            "select" => {
                if !id.is_empty()
                    && !inventory
                        .tools(false)
                        .await
                        .iter()
                        .any(|t| t.id == id && t.issue.is_none())
                {
                    return Err("所选 Git 不可用，请重新检测".into());
                }
                inventory.selected = req.id;
            }
            "remove" | "delete" if inventory.selected == id => {
                return Err("请先切换到其他 Git 或自动选择".into());
            }
            "remove" => inventory.forget(id)?,
            "delete" => {
                let index = inventory
                    .installs
                    .iter()
                    .position(|r| r.id == id)
                    .ok_or("只能删除本服务下载的 Git")?;
                let record = inventory.installs.remove(index);
                store.delete_git(&record, &inventory).await?;
                let reg = store.load()?;
                return Ok(reg.git.state(reg.git_dir()?, manage, false).await);
            }
            _ => return Err("未知 Git 环境操作".into()),
        }
        store.update_git(|reg| {
            reg.git = inventory;
            Ok(())
        })?;
        let reg = store.load()?;
        Ok(reg.git.state(reg.git_dir()?, manage, false).await)
    }
}

// Called from the blocking migration worker after the copy has been compared.
pub(super) fn verify_install(path: &Path) -> Result<(), String> {
    let report = tokio::runtime::Handle::current().block_on(probe::detect(path, true))?;
    if !report.capabilities.iter().any(|c| c == "basic") {
        return Err("新目录中的 Git 无法读取仓库，已停止迁移".into());
    }
    Ok(())
}

impl Store {
    fn update_git(
        &self,
        edit: impl FnOnce(&mut Registry) -> Result<(), String>,
    ) -> Result<(), String> {
        let _write = self.runtime.writes.lock().map_err(|_| DENIED)?;
        let mut reg = self.load()?;
        edit(&mut reg)?;
        self.save(&reg)
    }

    async fn install_git(&self, source: download::Source, version: &str) -> Result<(), String> {
        source.validate()?;
        if version.is_empty()
            || version.len() > 23
            || !version.bytes().all(|c| c.is_ascii_digit() || c == b'.')
        {
            return Err("请选择有效 Git 版本".into());
        }
        let prefix = source.install_prefix(version);
        let reg = self.load()?;
        let base = super::storage::prepare_directory(&reg.git_dir()?)?;
        if reg.git.installs.iter().any(|i| {
            i.directory
                .file_name()
                .is_some_and(|n| n.to_string_lossy().starts_with(&prefix))
        }) {
            return Err("此 Git 版本已下载，请先删除旧安装再重装".into());
        }
        let stage = tempfile::Builder::new()
            .prefix(".git-install-")
            .tempdir_in(&base)
            .map_err(|e| format!("无法创建 Git 暂存目录，{e}"))?;
        let executable = download::install(source, version, stage.path())
            .await
            .map_err(|e| format!("{} 下载失败，{e}", source.label()))?;
        let path = stage.path().join(&executable);
        if !scan::normalize(&path).starts_with(stage.path()) {
            return Err(INVALID.into());
        }
        let report = probe::detect(&path, true).await?;
        if !source.matches_version(version, &report.version)
            || !report.capabilities.iter().any(|c| c == "basic")
        {
            return Err("下载的 Git 无法读取仓库，已取消安装".into());
        }
        let ownership = Uuid::new_v4().to_string();
        fs::File::create_new(stage.path().join(registry::MARKER))
            .and_then(|mut file| file.write_all(ownership.as_bytes()))
            .map_err(|_| INVALID)?;
        let directory = base.join(format!("{prefix}{}", Uuid::new_v4().simple()));
        let result = self.update_git(|reg| {
            if reg.git_dir()? != base || scan::normalize(&base) != base {
                return Err("下载目录已变更，请重试".into());
            }
            super::download::publish(stage.path(), &directory)
                .map_err(|e| format!("无法发布 Git 安装，{e}"))?;
            reg.git.installs.push(Install {
                id: Uuid::new_v4().to_string(),
                directory: directory.clone(),
                ownership: ownership.clone(),
                executable,
            });
            Ok(())
        });
        if result.is_err() && registry::owns(&directory, &ownership) {
            let _ = fs::remove_dir_all(&directory);
        }
        result
    }

    async fn delete_git(&self, record: &Install, inventory: &Inventory) -> Result<(), String> {
        let dir = &record.directory;
        if matches!(dir.try_exists(), Ok(false)) {
            return self.update_git(|reg| {
                reg.git = inventory.clone();
                Ok(())
            });
        }
        if !record.owned() {
            return Err(INVALID.into());
        }
        let checked = usage::check(dir.clone()).await?;
        let trash = dir.with_file_name(format!(".git-removing-{}", Uuid::new_v4()));
        let result = self.update_git(|reg| {
            checked.verify(dir)?;
            if !record.owned() {
                return Err(INVALID.into());
            }
            super::download::publish(dir, &trash).map_err(|_| "无法移除 Git 安装目录")?;
            reg.git = inventory.clone();
            Ok(())
        });
        if result.is_err() {
            if registry::owns(&trash, &record.ownership) {
                let _ = super::download::publish(&trash, dir);
            }
            return result;
        }
        if !registry::owns(&trash, &record.ownership) || fs::remove_dir_all(&trash).is_err() {
            return Err(format!("已移除记录，未能清理 {}", trash.display()));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn broken_ownership_allows_forgetting_but_does_not_remove_files() {
        let temp = tempfile::tempdir().unwrap();
        let dir = scan::normalize(temp.path());
        let marker = dir.join(registry::MARKER);
        fs::write(&marker, "owned").unwrap();
        fs::write(dir.join("git"), "preserve").unwrap();
        let mut inventory = Inventory::default();
        inventory.installs.push(Install {
            id: "demo".into(),
            directory: dir.clone(),
            ownership: "owned".into(),
            executable: "git".into(),
        });
        assert!(inventory.forget("demo").is_err());
        fs::write(&marker, "other").unwrap();
        assert!(inventory.candidates().first().unwrap().orphaned);
        inventory.forget("demo").unwrap();
        assert!(inventory.installs.is_empty());
        assert_eq!(fs::read_to_string(dir.join("git")).unwrap(), "preserve");
    }

    #[test]
    fn repository_metadata_stays_available_without_git() {
        assert!(!requires_git("GET", "git/repos"));
        assert!(!requires_git("POST", "git/repos/id/delete"));
        assert!(requires_git("POST", "git/repos/id/branches/delete"));
        assert!(requires_git("POST", "git/repos"));
        assert!(requires_git("GET", "git/repos/id/log"));
    }

    #[test]
    fn selection_prefers_capabilities_then_numeric_versions() {
        let mut old = Tool::candidate("old".into(), "system");
        old.version = "2.9.0".into();
        old.capabilities = vec!["basic".into(), "switch".into()];
        let mut newer = old.clone();
        newer.version = "2.10.0".into();
        assert!(rank(&newer) > rank(&old));
        let mut rebuild = newer.clone();
        rebuild.version.push_str(".2");
        assert!(rank(&rebuild) > rank(&newer));
        newer.capabilities.pop();
        assert!(rank(&newer) < rank(&old));
        let pinned = Inventory {
            selected: "missing".into(),
            ..Default::default()
        };
        assert!(pinned.active(&[old, newer]).is_none());
    }
}
