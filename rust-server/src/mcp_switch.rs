use std::{fs, io::ErrorKind, path::Path, sync::LazyLock};
use tokio::sync::watch;

const FILE: &str = "mcp-enabled.json";
static CHANGES: LazyLock<watch::Sender<()>> = LazyLock::new(|| watch::channel(()).0);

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
