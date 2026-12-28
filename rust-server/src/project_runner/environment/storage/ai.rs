//! AI models and runtimes form one installation. Keep resolving the registered
//! directory after a preference-only change until the migration commits.
use super::*;
use crate::project_runner::debug;

fn missing(dir: &Path) -> bool {
    dir.symlink_metadata()
        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
}

#[derive(Serialize, Deserialize)]
pub(in crate::project_runner::environment) struct AiDirectory {
    pub(super) directory: PathBuf,
    pub(super) marker: String,
}

#[derive(Clone)]
pub(crate) struct AiStorage {
    pub(crate) root: PathBuf,
    store: Store,
    _guard: Arc<tokio::sync::OwnedRwLockReadGuard<()>>,
}

pub(crate) async fn ai_storage(data: &Path) -> Result<AiStorage, String> {
    let manager = debug::manager(data)?;
    let store = {
        let mut projects = manager.projects.lock().await;
        if projects.is_none() {
            *projects = Some(manager.load()?);
        }
        Store::new(&manager, projects.as_ref().unwrap())
    };
    blocking(move || store.ai_storage()).await
}

impl Store {
    pub(super) fn ai_storage(&self) -> Result<AiStorage, String> {
        let guard = self.runtime.ai.clone().try_read_owned().map_err(|_| BUSY)?;
        let _writer = self.runtime.writes.lock().map_err(|_| DENIED)?;
        let registry = self.load()?;
        let root = if let Some(ai) = registry.ai.as_ref().filter(|ai| !missing(&ai.directory)) {
            if !owns(&ai.directory, &ai.marker) {
                return Err(format!(
                    "AI 目录已变化，请恢复原目录并检查安装标记和目录权限：{}",
                    ai.directory.display()
                ));
            }
            ai.directory.clone()
        } else {
            if self.pending()?.is_some() {
                return Err("请先在扩展依赖设置中恢复未完成的迁移".into());
            }
            let dir = registry.root()?.join(".ai");
            validate(&dir)?;
            if dir.try_exists().map_err(|_| PATH_ERROR)? {
                return Err("AI 目录已存在且未登记，请选择其他扩展依赖目录".into());
            }
            dir
        };
        Ok(AiStorage {
            root,
            store: self.clone(),
            _guard: Arc::new(guard),
        })
    }
}

impl AiStorage {
    // Reading the model catalog must not create or claim a directory.
    pub(crate) async fn prepare(&self) -> Result<(), String> {
        let storage = self.clone();
        blocking(move || {
            let store = &storage.store;
            let _writer = store.runtime.writes.lock().map_err(|_| DENIED)?;
            let mut registry = store.load()?;
            if store.pending()?.is_some() {
                return Err("请先在扩展依赖设置中恢复未完成的迁移".into());
            }
            // Recreate a missing installation only on a new download. Never
            // adopt an existing folder, even when the registry points at it.
            if let Some(ai) = registry.ai.as_ref().filter(|ai| !missing(&ai.directory)) {
                return if storage.root == ai.directory && owns(&ai.directory, &ai.marker) {
                    Ok(())
                } else {
                    Err(CHANGED.into())
                };
            }
            let parent = registry.root()?;
            if storage.root != parent.join(".ai") {
                return Err(CHANGED.into());
            }
            validate(&parent)?;
            fs::create_dir_all(&parent).map_err(|_| PATH_ERROR)?;
            validate(&parent)?;
            let stage = tempfile::tempdir_in(parent).map_err(|_| PATH_ERROR)?;
            let marker = Uuid::new_v4().to_string();
            fs::write(stage.path().join(registry::MARKER), &marker).map_err(|_| PATH_ERROR)?;
            download::publish(stage.path(), &storage.root).map_err(|_| PATH_ERROR)?;
            if !owns(&storage.root, &marker) {
                return Err(CHANGED.into());
            }
            registry.ai = Some(AiDirectory {
                directory: storage.root.clone(),
                marker: marker.clone(),
            });
            if let Err(e) = store.save(&registry) {
                if owns(&storage.root, &marker) {
                    let _ = fs::remove_file(storage.root.join(registry::MARKER));
                    let _ = fs::remove_dir(&storage.root);
                }
                return Err(e);
            }
            Ok(())
        })
        .await
    }
}
