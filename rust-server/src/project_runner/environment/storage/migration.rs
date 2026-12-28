//! The encrypted registry is the commit point. The journal names only our private
//! staging directories and copies. On restart the registry tells us which side won.
use super::*;

const LABEL: &[u8] = b"node-tools/project-runner/environment/migration/v1";
const FAILED: &str = "迁移目录已变化或权限不足，已停止操作";
const CLEANUP: &str = "依赖目录已更新，部分旧目录无法安全清理，已保留原文件";

#[derive(Serialize, Deserialize)]
pub(super) struct Journal {
    token: String,
    pub(super) items: Vec<Item>,
}

impl Journal {
    fn stamp(&self) -> String {
        format!(".super-toolbox-migration-{}", self.token)
    }

    fn stage(&self, index: usize) -> PathBuf {
        self.items[index]
            .destination
            .with_file_name(format!("{}-{index}", self.stamp()))
    }

    fn stamped(&self, dir: &Path) -> bool {
        let stamp = dir.join(self.stamp());
        dir.symlink_metadata().is_ok_and(|m| m.is_dir())
            && scan::normalize(dir) == dir
            && stamp
                .symlink_metadata()
                .is_ok_and(|m| m.is_file() && m.len() == self.token.len() as u64)
            && fs::read_to_string(stamp).is_ok_and(|s| s == self.token)
    }

    // After publication both paths are visible, even if the service crashed
    // before committing. Either side may since have been edited or put to use.
    fn remove_redundant(&self, item: &Item, path: &Path) -> Result<(), String> {
        let intact = || {
            owns(&item.directory, &item.marker)
                && owns(&item.destination, &item.marker)
                && self.stamped(&item.destination)
        };
        if !intact() {
            return Err(CHANGED.into());
        }
        files::verify(item, &self.stamp(), || Ok(()))?;
        idle(path)?;
        if !intact() {
            return Err(CHANGED.into());
        }
        fs::remove_dir_all(path).map_err(|_| FAILED.into())
    }

    fn rollback(&self, registry: &Registry) -> Result<(), String> {
        let mut failed = false;
        for (index, item) in self.items.iter().enumerate() {
            if !registered(registry, item, &item.directory) || !owns(&item.directory, &item.marker)
            {
                failed = true;
                continue;
            }
            for path in [&self.stage(index), &item.destination] {
                if !self.stamped(path) {
                    continue;
                }
                if registry
                    .locations()
                    .any(|(_, _, dir, _)| dir.starts_with(path))
                    || if path == &item.destination {
                        self.remove_redundant(item, path).is_err()
                    } else {
                        fs::remove_dir_all(path).is_err()
                    }
                {
                    failed = true;
                }
            }
        }
        if failed {
            return Err(
                "原配置未变，部分迁移副本已发生变化、正在使用或无法安全清理，已保留".into(),
            );
        }
        Ok(())
    }

    fn clean_sources(&self, registry: &Registry) -> Result<(), String> {
        let mut failed = false;
        for item in &self.items {
            if !registered(registry, item, &item.destination)
                || !owns(&item.destination, &item.marker)
            {
                failed = true;
                continue;
            }
            let old = &item.directory;
            let missing = matches!(old.symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound);
            if !missing
                && (registry
                    .locations()
                    .any(|(_, _, dir, _)| dir.starts_with(old))
                    || self.remove_redundant(item, old).is_err())
            {
                failed = true;
                continue;
            }
            if self.stamped(&item.destination) {
                failed |= fs::remove_file(item.destination.join(self.stamp())).is_err();
            }
        }
        if failed {
            return Err(CLEANUP.into());
        }
        Ok(())
    }
}

fn registered(registry: &Registry, item: &Item, dir: &Path) -> bool {
    registry.locations().any(|(kind, id, path, marker)| {
        item.kind == kind && id == item.id && marker == Some(&item.marker) && dir == path
    })
}

// Called only from the migration worker on the blocking pool. A probe error,
// timeout or busy holder must leave the source untouched.
fn idle(dir: &Path) -> Result<(), String> {
    tokio::runtime::Handle::current()
        .block_on(usage::check(dir.into()))?
        .verify(dir)
}

impl Store {
    fn journal(&self) -> PathBuf {
        self.file.with_file_name("environment-migration.v1.enc")
    }

    pub(super) fn pending(&self) -> Result<Option<Journal>, String> {
        vault::load(&self.journal(), &self.key, LABEL)
    }

    pub(super) fn start_storage(
        &self,
        access: &Access,
        plan: Plan,
        gate: (
            tokio::sync::RwLockWriteGuard<'static, ()>,
            tokio::sync::OwnedRwLockWriteGuard<()>,
        ),
        recovery: Option<Journal>,
    ) -> Result<Value, String> {
        let mut view = plan.view(None)?;
        let mut current = self.runtime.storage_view.lock().map_err(|_| DENIED)?;
        self.begin_job("storage", None, access)?;
        view["job"] = json!(self.job());
        view["job"]["canCancel"] = json!(recovery.is_none());
        *current = Some(view.clone());
        let store = self.clone();
        tokio::spawn(async move {
            let worker = store.clone();
            let result = blocking(move || {
                let _gate = gate;
                let _writer = worker.runtime.writes.lock().map_err(|_| DENIED)?;
                let registry = worker.load()?;
                if let Some(journal) = recovery {
                    worker.commit_job()?;
                    worker.report(0, None, "正在恢复中断的迁移");
                    worker.recover(&registry, &journal)?;
                    return Ok("已恢复上次中断的迁移，请重新确认目录".into());
                }
                worker.migrate(registry, plan)
            })
            .await;
            let mut current = store
                .runtime
                .storage_view
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            *current = None;
            store.finish_job(result);
        });
        Ok(view)
    }

    fn recover(&self, registry: &Registry, journal: &Journal) -> Result<(), String> {
        let result = if journal
            .items
            .iter()
            .all(|item| registered(registry, item, &item.destination))
        {
            journal.clean_sources(registry)
        } else {
            journal.rollback(registry)
        };
        fs::remove_file(self.journal()).map_err(|_| "无法清理迁移记录")?;
        result
    }

    fn migrate(&self, mut registry: Registry, plan: Plan) -> Result<String, String> {
        if registry.plan(plan.target.clone())?.revision != plan.revision
            || self.pending()?.is_some()
        {
            return Err(CHANGED.into());
        }
        registry.check_conflicts(&plan.items)?;
        let total = plan
            .items
            .iter()
            .try_fold(0u64, |n, i| n.checked_add(i.bytes))
            .ok_or(FAILED)?;
        for subdir in SUBDIRS {
            prepare_directory(&plan.target.join(subdir))?;
        }
        if files::available(&plan.target)? < total {
            return Err("目标磁盘可用空间不足，请释放空间后重试".into());
        }
        for item in &plan.items {
            self.progress(0, total, "正在检查工具占用")?;
            idle(&item.directory)?;
        }
        let journal = Journal {
            token: Uuid::new_v4().to_string(),
            items: plan.items,
        };
        vault::persist(&self.journal(), &self.key, LABEL, &journal)?;
        registry.storage_root = Some(plan.target);
        let result = self.transfer(&mut registry, &journal, total);
        // Always consult the committed file, even if saving returned an error.
        let committed = self.load()?;
        let cleanup = self.recover(&committed, &journal);
        match (result, cleanup) {
            (Ok(()), Ok(())) => Ok(format!("已迁移 {} 项依赖", journal.items.len())),
            (Ok(()), Err(warning)) => Ok(warning),
            (Err(error), Ok(())) => Err(error),
            (Err(error), Err(warning)) => {
                self.recovery_warning();
                Err(format!("{error}。{warning}"))
            }
        }
    }

    fn progress(&self, done: u64, total: u64, phase: &str) -> Result<(), String> {
        if !self.report(done, Some(total), phase) {
            return Err("已取消迁移".into());
        }
        Ok(())
    }

    fn transfer(&self, reg: &mut Registry, journal: &Journal, total: u64) -> Result<(), String> {
        let mut done = 0;
        for (index, item) in journal.items.iter().enumerate() {
            self.progress(done, total, "正在复制依赖")?;
            let stage = journal.stage(index);
            validate(stage.parent().ok_or(FAILED)?)?;
            fs::create_dir(&stage).map_err(|_| FAILED)?;
            use std::io::Write;
            if fs::File::create_new(stage.join(journal.stamp()))
                .and_then(|mut file| file.write_all(journal.token.as_bytes()))
                .is_err()
            {
                let _ = fs::remove_dir(&stage);
                return Err(FAILED.into());
            }
            if !owns(&item.directory, &item.marker) {
                return Err(CHANGED.into());
            }
            files::copy(item, &stage, |n| {
                self.progress(done + n, total, "正在复制依赖")
            })?;
            done += item.bytes;
            if !owns(&stage, &item.marker) || !journal.stamped(&stage) {
                return Err(CHANGED.into());
            }
            download::publish(&stage, &item.destination).map_err(|_| "目标目录已存在或无法写入")?;
            files::verify(item, &journal.stamp(), || {
                self.progress(done, total, "正在核对副本")
            })?;
            reg.relocate(item)?;
        }
        for item in &journal.items {
            self.progress(done, total, "正在复核工具占用")?;
            idle(&item.directory)?;
            if !owns(&item.directory, &item.marker)
                || !owns(&item.destination, &item.marker)
                || !journal.stamped(&item.destination)
            {
                return Err(CHANGED.into());
            }
        }
        self.commit_job()?;
        self.progress(total, total, "正在更新配置并清理旧目录")?;
        self.save(reg)
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::fixture;
    use super::*;

    #[tokio::test]
    async fn interrupted_publication_removes_only_stamped_copies() {
        let (temp, store, registry) = fixture();
        let plan = registry
            .plan(scan::normalize(temp.path()).join(NAME))
            .unwrap();
        let journal = Journal {
            token: Uuid::new_v4().to_string(),
            items: plan.items,
        };
        vault::persist(&store.journal(), &store.key, LABEL, &journal).unwrap();
        // Crash after publication of the first item and half way through the second.
        let published = &journal.items[0].destination;
        let staging = journal.stage(1);
        let unrelated = &journal.items[2].destination;
        for dir in [published, &staging] {
            fs::create_dir_all(dir).unwrap();
            fs::write(dir.join(journal.stamp()), &journal.token).unwrap();
        }
        files::copy(&journal.items[0], published, |_| Ok(())).unwrap();
        fs::create_dir_all(unrelated).unwrap();
        fs::write(unrelated.join(registry::MARKER), &journal.items[2].marker).unwrap();
        let reloaded = store.pending().unwrap().unwrap();
        let worker = store.clone();
        blocking(move || worker.recover(&worker.load()?, &reloaded))
            .await
            .unwrap();
        assert!(!published.exists() && !staging.exists());
        assert!(unrelated.is_dir());
        assert!(journal
            .items
            .iter()
            .all(|item| owns(&item.directory, &item.marker)));
        assert!(store.pending().unwrap().is_none());
    }

    #[tokio::test]
    async fn rollback_preserves_edited_and_busy_destinations() {
        let (temp, _, reg) = fixture();
        let plan = reg.plan(scan::normalize(temp.path()).join(NAME)).unwrap();
        let journal = Journal {
            token: Uuid::new_v4().to_string(),
            items: plan.items.into_iter().take(2).collect(),
        };
        for item in &journal.items {
            fs::create_dir_all(&item.destination).unwrap();
            fs::write(item.destination.join(journal.stamp()), &journal.token).unwrap();
            files::copy(item, &item.destination, |_| Ok(())).unwrap();
        }
        let edited = journal.items[0].destination.join("Contents/Home/bin/tool");
        let busy = journal.items[1].destination.join("bin/tool");
        fs::write(&edited, b"edit").unwrap();
        let _holder = fs::File::open(&busy).unwrap();
        assert!(blocking(move || journal.rollback(&reg)).await.is_err());
        assert_eq!(fs::read(&edited).unwrap(), b"edit");
        assert!(busy.exists());
    }

    #[test]
    fn changed_source_after_commit_is_never_deleted() {
        let (temp, store, mut reg) = fixture();
        let plan = reg.plan(scan::normalize(temp.path()).join(NAME)).unwrap();
        let journal = Journal {
            token: Uuid::new_v4().to_string(),
            items: plan.items.into_iter().take(1).collect(),
        };
        let item = &journal.items[0];
        fs::create_dir_all(&item.destination).unwrap();
        fs::write(item.destination.join(journal.stamp()), &journal.token).unwrap();
        files::copy(item, &item.destination, |_| Ok(())).unwrap();
        reg.relocate(item).unwrap();
        store.save(&reg).unwrap();
        fs::write(item.directory.join("Contents/Home/bin/tool"), "edit").unwrap();
        assert!(journal.clean_sources(&store.load().unwrap()).is_err());
        assert!(item.directory.exists() && item.destination.exists());
    }

    #[test]
    fn cancellation_blocks_publication_and_respects_the_commit_boundary() {
        let (_, store, _) = fixture();
        let access = Access {
            owner: "root".into(),
            manage: true,
        };
        store.begin_job("storage", None, &access).unwrap();
        let job = json!(store.job());
        store
            .cancel(job["id"].as_str().unwrap(), &access, true)
            .unwrap();
        assert!(store.progress(0, 1, "复制").is_err());
        assert!(store.commit_job().is_err());
        store.finish_job(Err("cancel".into()));
        assert_eq!(json!(store.job())["status"], "cancelled");
        store.begin_job("storage", None, &access).unwrap();
        store.commit_job().unwrap();
        let job = json!(store.job());
        assert!(store
            .cancel(job["id"].as_str().unwrap(), &access, true)
            .is_err());
    }
}
