use super::{download, Inventory, Manager, Registry, Tool, BUSY, GATE, UNAVAILABLE};
use crate::project_runner::{debug, vault};
use std::{
    path::{Path, PathBuf},
    process::Command,
};
use tokio::sync::RwLockReadGuard;

#[derive(Clone)]
pub(crate) struct Program {
    path: PathBuf,
    portable: Option<PathBuf>,
}

impl Program {
    #[cfg(test)]
    pub(crate) fn test_system() -> Self {
        Self {
            path: "git".into(),
            portable: None,
        }
    }

    pub(crate) fn command(&self) -> Command {
        let mut cmd = crate::background::command(&self.path);
        for key in ["GIT_EXEC_PATH", "GIT_TEMPLATE_DIR"] {
            cmd.env_remove(key);
        }
        if let Some(root) = self
            .portable
            .as_deref()
            .or_else(|| self.path.parent()?.parent())
        {
            cmd.envs(download::portable_env(root));
        }
        // Hooks invoking git should see the same binary as the parent.
        if let Some(bin) = self.path.parent() {
            let current = cmd
                .get_envs()
                .find(|(k, _)| *k == "PATH")
                .and_then(|(_, v)| v.map(|s| s.to_owned()))
                .or_else(|| std::env::var_os("PATH"));
            let dirs = std::iter::once(bin.to_owned())
                .chain(current.iter().flat_map(std::env::split_paths));
            if let Ok(path) = std::env::join_paths(dirs) {
                cmd.env("PATH", path);
            }
        }
        cmd
    }
}

pub(crate) struct Session {
    pub(crate) program: Program,
    _guard: RwLockReadGuard<'static, ()>,
}

fn requirements(action: &str) -> &'static [&'static str] {
    match action {
        "commit" => &["commit", "absolute"],
        "switch" => &["switch"],
        "discard" => &["restore"],
        "merge" => &["merge"],
        "cherry-pick" => &["mergeBase"],
        "stash/apply" | "stash/pop" => &["absolute", "mergeBase"],
        "stash/drop" | "stash/push" => &["absolute"],
        _ => &[],
    }
}

fn validate(tool: &Tool, action: &str) -> Result<(), String> {
    for name in requirements(action) {
        if !tool.supported(name) {
            let detail = match *name {
                "absolute" => "绝对路径解析",
                "mergeBase" => "指定合并基点的冲突预检",
                "merge" => "合并预检",
                "commit" => "按文件提交",
                "switch" => "安全切换分支",
                _ => "恢复文件",
            };
            return Err(format!(
                "Git {} 不支持{}，请在「Git 环境」中切换版本",
                tool.version, detail
            ));
        }
    }
    Ok(())
}

async fn resolve(m: &Manager, action: &str) -> Result<Program, String> {
    // Read the server inventory even for an account with its own private repository list.
    let reg: Registry = vault::load(
        &m.file.with_file_name("java-environment.v1.enc"),
        &m.key,
        super::super::LABEL,
    )?
    .unwrap_or_default();
    resolve_inventory(&reg.git, action).await
}

async fn resolve_inventory(inventory: &Inventory, action: &str) -> Result<Program, String> {
    let tools = if inventory.selected.is_empty() {
        inventory.tools(false).await
    } else {
        let mut selected = inventory
            .candidates()
            .into_iter()
            .filter(|t| t.id == inventory.selected)
            .collect::<Vec<_>>();
        if let Some(tool) = selected.first_mut() {
            tool.inspect(false).await;
        }
        selected
    };
    let tool = inventory.active(&tools).ok_or_else(|| {
        if inventory.selected.is_empty() {
            UNAVAILABLE.to_owned()
        } else {
            "指定的 Git 已失效，请在「Git 环境」中重新选择".to_owned()
        }
    })?;
    validate(tool, action)?;
    Ok(Program {
        path: tool.path.clone(),
        portable: tool.portable.clone(),
    })
}

pub(crate) async fn session(data: &Path, path: &str) -> Result<Session, String> {
    let guard = GATE.try_read().map_err(|_| BUSY)?;
    let manager = debug::manager(data)?;
    let action = path
        .trim_end_matches('/')
        .splitn(4, '/')
        .nth(3)
        .unwrap_or("");
    let program = resolve(&manager, action).await?;
    Ok(Session {
        program,
        _guard: guard,
    })
}

pub(in crate::project_runner) async fn for_build(
    manager: &Manager,
    root: &Path,
) -> Option<Program> {
    if !root.ancestors().any(|p| p.join(".git").exists()) {
        return None;
    }
    let _read = GATE.try_read().ok()?;
    resolve(manager, "").await.ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn partial_git_blocks_writes_before_preparation_and_allows_recovery() {
        let mut git = Tool::candidate("git".into(), "system");
        git.capabilities = vec!["basic".into(), "absolute".into(), "merge".into()];
        for action in [
            "merge",
            "operations",
            "cherry-pick/abort",
            "stash/push",
            "stash/drop",
            "log",
        ] {
            validate(&git, action).unwrap();
        }
        for action in [
            "switch",
            "commit",
            "discard",
            "cherry-pick",
            "stash/apply",
            "stash/pop",
        ] {
            assert!(validate(&git, action).is_err());
        }
    }
}
