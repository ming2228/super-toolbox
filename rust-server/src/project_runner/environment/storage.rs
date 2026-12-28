//! One download root for all tools. A change of preference never moves files implicitly.
mod ai;
pub(super) use ai::AiDirectory;
pub(crate) use ai::{ai_storage, AiStorage};
mod files;
mod migration;
#[cfg(test)]
mod tests;

use super::*;
use registry::{expand, owns};
use ring::digest::{digest, SHA256};
use std::{collections::BTreeSet, fs};
use uuid::Uuid;

const NAME: &str = if option_env!("SUPER_TOOLBOX_DEBUG_BUILD").is_some() {
    ".super-toolbox-debug"
} else {
    ".super-toolbox"
};
const BUSY: &str = "正在迁移工具，请等待迁移结束";
const CHANGED: &str = "工具目录或安装记录已变化，请重新确认迁移范围";
const PATH_ERROR: &str = "保存目录不可用或存在链接，请重新选择本地目录";
const SUBDIRS: [&str; 3] = [".jdks", ".mavens", ".gits"];

pub(super) fn default_root() -> Result<PathBuf, String> {
    let home = std::env::home_dir().ok_or("无法读取服务端用户目录")?;
    Ok(scan::normalize(&home).join(NAME))
}

fn target(raw: &str) -> Result<PathBuf, String> {
    let path = Path::new(raw.trim());
    let root = if raw.trim().is_empty() {
        default_root()?
    } else {
        let parent = if path.ends_with(NAME) {
            path.parent().ok_or(PATH_ERROR)?
        } else {
            path
        };
        // The parent may be a drive root, but the managed directory never is.
        if parent.is_absolute() && parent.parent().is_none() {
            parent.join(NAME)
        } else {
            expand(parent.to_str().ok_or(PATH_ERROR)?)?.join(NAME)
        }
    };
    validate(&root)?;
    validate(&root.join(".ai"))?;
    for subdir in SUBDIRS {
        validate(&root.join(subdir))?;
    }
    Ok(root)
}

fn validate(dir: &Path) -> Result<(), String> {
    if expand(dir.to_str().ok_or(PATH_ERROR)?)? != dir {
        return Err(PATH_ERROR.into());
    }
    match dir.symlink_metadata() {
        Ok(metadata) if metadata.is_dir() && dir.canonicalize().is_ok() => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => Err(PATH_ERROR.into()),
    }
}

pub(super) fn prepare_directory(dir: &Path) -> Result<PathBuf, String> {
    let root = dir.parent().ok_or(PATH_ERROR)?;
    validate(root)?;
    validate(dir)?;
    fs::create_dir_all(dir).map_err(|_| "无法创建保存目录，请检查服务端权限")?;
    validate(root)?;
    validate(dir)?;
    Ok(dir.to_owned())
}

#[derive(Serialize, Deserialize)]
struct Item {
    kind: String,
    directory: PathBuf,
    bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    issue: Option<String>,
    id: String,
    marker: String,
    destination: PathBuf,
}

struct Plan {
    root: PathBuf,
    target: PathBuf,
    revision: String,
    items: Vec<Item>,
}

impl Plan {
    fn view(&self, job: Option<Job>) -> Result<Value, String> {
        let items: Vec<_> = self
            .items
            .iter()
            .map(|item| {
                let mut view =
                    json!({"kind":item.kind,"directory":item.directory,"bytes":item.bytes});
                if let Some(issue) = &item.issue {
                    view["issue"] = json!(issue);
                }
                view
            })
            .collect();
        let mut state = json!({"root":self.root,"defaultRoot":default_root()?,
            "target":self.target,"revision":self.revision,"items":items,"job":job});
        if let Some(job) = job {
            state["job"]["canCancel"] = json!(job.cancellable());
        }
        Ok(state)
    }
}

fn check_tool(kind: Kind, home: &Path) -> Result<(), String> {
    let tool = scan::inspect(kind, home);
    if let Some(issue) = tool.issue {
        return Err(format!("工具不可用，无法迁移 {}：{issue}", home.display()));
    }
    if tool.home != home {
        return Err(CHANGED.into());
    }
    Ok(())
}

impl Registry {
    pub(super) fn root(&self) -> Result<PathBuf, String> {
        self.storage_root.clone().map_or_else(default_root, Ok)
    }

    fn locations(&self) -> impl Iterator<Item = (&str, &str, &Path, Option<&str>)> {
        self.tools
            .iter()
            .map(|t| {
                let kind = match t.kind {
                    Kind::Jdk => "jdk",
                    Kind::Maven => "maven",
                };
                (
                    kind,
                    t.id.as_str(),
                    t.directory.as_path(),
                    t.ownership.as_deref(),
                )
            })
            .chain(self.git.installs.iter().map(|t| {
                (
                    "git",
                    t.id.as_str(),
                    t.directory.as_path(),
                    Some(t.ownership.as_str()),
                )
            }))
            .chain(self.ai.iter().map(|ai| {
                (
                    "ai",
                    ai.marker.as_str(),
                    ai.directory.as_path(),
                    Some(ai.marker.as_str()),
                )
            }))
    }

    fn plan(&self, target: PathBuf) -> Result<Plan, String> {
        let root = self.root()?;
        let mut items = Vec::new();
        for (kind, id, directory, marker) in self.locations() {
            if target.starts_with(directory) {
                return Err("保存目录不能位于已登记的工具目录内".into());
            }
            let Some(marker) = marker else { continue };
            let destination = if kind == "ai" {
                target.join(".ai")
            } else {
                target
                    .join(format!(".{kind}s"))
                    .join(directory.file_name().ok_or(CHANGED)?)
            };
            if directory == destination || !owns(directory, marker) {
                continue;
            }
            let (bytes, issue) = match files::measure(directory) {
                Ok(bytes) => (bytes, None),
                Err(reason) => (0, Some(reason)),
            };
            items.push(Item {
                kind: kind.into(),
                id: id.into(),
                directory: directory.into(),
                bytes,
                issue,
                marker: marker.into(),
                destination,
            });
        }
        let data = serde_json::to_vec(&(&root, &target, &items)).map_err(|_| DENIED)?;
        let revision = base64::Engine::encode(
            &base64::engine::general_purpose::URL_SAFE_NO_PAD,
            digest(&SHA256, &data),
        );
        Ok(Plan {
            root,
            target,
            revision,
            items,
        })
    }

    fn check_conflicts(&self, items: &[Item]) -> Result<(), String> {
        let mut destinations = BTreeSet::new();
        for item in items {
            if item.kind != "git" && item.kind != "ai" {
                let tool = self.get(&item.id)?;
                if !tool.home.starts_with(&item.directory) {
                    return Err(CHANGED.into());
                }
                check_tool(tool.kind, &tool.home)?;
            }
            if !destinations.insert(&item.destination)
                || !matches!(item.destination.symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
                || self.locations().any(|(_, id, path, _)| {
                    (item.id != id && path.starts_with(&item.directory))
                        || path.starts_with(&item.destination)
                        || item.destination.starts_with(path)
                })
            {
                return Err(format!(
                    "迁移目录存在冲突，未覆盖任何文件：{}",
                    item.destination.display()
                ));
            }
        }
        Ok(())
    }

    fn relocate(&mut self, item: &Item) -> Result<(), String> {
        if item.kind == "ai" {
            let ai = self.ai.as_mut().ok_or(CHANGED)?;
            if ai.directory != item.directory || ai.marker != item.marker {
                return Err(CHANGED.into());
            }
            ai.directory = item.destination.clone();
        } else if item.kind == "git" {
            let git = self
                .git
                .installs
                .iter_mut()
                .find(|t| t.id == item.id)
                .ok_or(CHANGED)?;
            if git.directory != item.directory
                || git.ownership != item.marker
                || !git
                    .executable
                    .components()
                    .all(|c| matches!(c, std::path::Component::Normal(_)))
                || !item.destination.join(&git.executable).is_file()
            {
                return Err(CHANGED.into());
            }
            git::verify_install(&item.destination.join(&git.executable))?;
            git.directory = item.destination.clone();
        } else {
            let tool = self
                .tools
                .iter_mut()
                .find(|t| t.id == item.id)
                .ok_or(CHANGED)?;
            if tool.directory != item.directory || tool.ownership.as_ref() != Some(&item.marker) {
                return Err(CHANGED.into());
            }
            let relative = tool
                .home
                .strip_prefix(&item.directory)
                .map_err(|_| CHANGED)?;
            let home = item.destination.join(relative);
            check_tool(tool.kind, &home)?;
            tool.home = home;
            tool.directory = item.destination.clone();
        }
        Ok(())
    }
}

impl Store {
    pub(super) fn ensure_idle_storage(&self) -> Result<(), String> {
        if self.job().is_some_and(|j| j.storage() && j.running()) {
            return Err(BUSY.into());
        }
        Ok(())
    }

    pub(super) async fn storage(
        &self,
        input: Request,
        access: &Access,
        projects: &Projects,
    ) -> Result<Value, String> {
        if input.action == "cancelStorage" {
            self.cancel(&input.id, access, true)?;
        }
        let save = input.action == "saveStorage";
        let preview = input.action == "previewStorage" || save;
        let store = self.clone();
        let mut job = self.job().filter(Job::storage);
        if job.as_ref().is_some_and(Job::running) && !preview {
            if let Some(mut state) = self
                .runtime
                .storage_view
                .lock()
                .map_err(|_| DENIED)?
                .clone()
            {
                state["job"] = json!(job);
                state["job"]["canCancel"] = json!(job.as_ref().is_some_and(Job::cancellable));
                return Ok(state);
            }
            job = self.job().filter(Job::storage);
        }
        self.ensure_idle_storage()?;
        let (plan, pending) = blocking(move || {
            let reg = store.load()?;
            let target = if preview {
                target(&input.path)?
            } else {
                reg.root()?
            };
            Ok((reg.plan(target)?, store.pending()?))
        })
        .await?;
        if !save && pending.is_none() {
            return plan.view(job);
        }
        let _inspection = self
            .runtime
            .inspecting
            .try_lock()
            .map_err(|_| "正在检查工具占用，请稍后重试")?;
        let ai_gate = self
            .runtime
            .ai
            .clone()
            .try_write_owned()
            .map_err(|_| "AI 正在使用，请停止下载并卸载模型后重试")?;
        let git_gate = git::GATE
            .try_write()
            .map_err(|_| "Git 正在使用或下载中，请稍后重试")?;
        let gate = (git_gate, ai_gate);
        if let Some(pending) = pending {
            if preview {
                return Err("上次迁移意外中断，请重新打开依赖目录设置以恢复".into());
            }
            for item in &pending.items {
                check_projects(projects, &item.directory)?;
                check_projects(projects, &item.destination)?;
            }
            return self.start_storage(access, plan, gate, Some(pending));
        }
        if plan.revision != input.revision {
            return Err(CHANGED.into());
        }
        if input.migrate.ok_or("请确认是否迁移已有工具")? && !plan.items.is_empty() {
            for item in &plan.items {
                if let Some(issue) = &item.issue {
                    return Err(format!("{}：{issue}", item.directory.display()));
                }
                check_projects(projects, &item.directory)?;
            }
            return self.start_storage(access, plan, gate, None);
        }
        let store = self.clone();
        blocking(move || {
            let _gate = gate;
            let _writer = store
                .runtime
                .writes
                .try_lock()
                .map_err(|_| "环境正在更新，请稍后重试")?;
            let mut active = store.runtime.job.lock().map_err(|_| DENIED)?;
            if active.as_ref().is_some_and(Job::running) {
                return Err("请等待当前环境任务结束".into());
            }
            let mut reg = store.load()?;
            if reg.plan(plan.target.clone())?.revision != plan.revision {
                return Err(CHANGED.into());
            }
            for subdir in SUBDIRS {
                let base = prepare_directory(&plan.target.join(subdir))?;
                tempfile::NamedTempFile::new_in(base)
                    .map_err(|_| "无法写入所选目录，请检查服务端权限")?;
            }
            reg.storage_root = Some(plan.target.clone());
            store.save(&reg)?;
            if active.as_ref().is_some_and(Job::storage) {
                *active = None;
            }
            reg.plan(plan.target)?.view(None)
        })
        .await
    }
}
