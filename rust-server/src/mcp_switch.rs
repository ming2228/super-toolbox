use crate::accounts::Accounts;
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Weak},
};
use tokio::sync::{watch, RwLock};

const FILE: &str = "mcp-enabled.json";
static CHANGES: LazyLock<watch::Sender<()>> = LazyLock::new(|| watch::channel(()).0);

static IDENTITY: LazyLock<watch::Sender<()>> = LazyLock::new(|| watch::channel(()).0);

pub(crate) fn identity_changed() {
    IDENTITY.send_replace(());
}

/// Notifications only trigger a refresh. Each tray authorizes against its own router.
#[derive(Clone)]
pub struct McpTray {
    data: PathBuf,
    accounts: Weak<RwLock<Accounts>>,
}

impl McpTray {
    pub(crate) fn new(data: PathBuf, accounts: &Arc<RwLock<Accounts>>) -> Self {
        Self {
            data,
            accounts: Arc::downgrade(accounts),
        }
    }

    pub fn subscribe_identity(&self) -> watch::Receiver<()> {
        IDENTITY.subscribe()
    }

    pub async fn can_manage(&self) -> bool {
        let Some(accounts) = self.accounts.upgrade() else {
            return false;
        };
        let state = accounts.read().await;
        state.desktop_root()
    }

    pub fn enabled(&self) -> bool {
        mcp_enabled(&self.data).unwrap_or(false)
    }

    pub fn set_enabled(&self, enabled: bool) -> Result<(), String> {
        // Keep the read lock through persistence. Never queue a stale menu click
        // behind a login or logout on the native event thread.
        let accounts = self.accounts.upgrade().ok_or("本地服务已停止")?;
        let state = accounts
            .try_read()
            .map_err(|_| "账号状态正在更新，请重试")?;
        if !state.desktop_root() {
            return Err("仅本机已登录的 root 可修改 MCP 开关".into());
        }
        set_mcp_enabled(&self.data, enabled)
    }
}

/// Re-read the saved setting after a change from the tray or desktop settings.
pub fn subscribe_mcp_changes() -> watch::Receiver<()> {
    CHANGES.subscribe()
}

pub fn mcp_enabled(data: &Path) -> Result<bool, String> {
    match fs::read(data.join(FILE)) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(true),
        Err(e) => Err(e.to_string()),
    }
}

pub fn set_mcp_enabled(data: &Path, enabled: bool) -> Result<(), String> {
    fs::create_dir_all(data).map_err(|e| e.to_string())?;
    let mut tmp = tempfile::NamedTempFile::new_in(data).map_err(|e| e.to_string())?;
    serde_json::to_writer(&mut tmp, &enabled).map_err(|e| e.to_string())?;
    tmp.persist(data.join(FILE)).map_err(|e| e.to_string())?;
    CHANGES.send_replace(());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn detached_tray_cannot_change_saved_setting() {
        let data = tempfile::tempdir().unwrap();
        let tray = McpTray {
            data: data.path().to_owned(),
            accounts: Weak::new(),
        };
        assert!(!tray.can_manage().await);
        assert!(tray.set_enabled(false).is_err());
        assert!(!data.path().join(FILE).exists());
    }
}
