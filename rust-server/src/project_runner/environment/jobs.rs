use super::*;

#[derive(Clone, Serialize)]
pub(super) struct Job {
    id: String,
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<&'static str>,
    phase: String,
    status: String,
    message: String,
    done: u64,
    total: Option<u64>,
    #[serde(skip)]
    owner: String,
    #[serde(skip)]
    cancel: bool,
    #[serde(skip)]
    committing: bool,
}
impl Job {
    pub(super) fn storage(&self) -> bool {
        self.kind == "storage"
    }
    pub(super) fn cancellable(&self) -> bool {
        self.running() && !self.cancel && !self.committing
    }
    pub(super) fn can_cancel(&self, access: &Access) -> bool {
        access.manage || (self.kind == "download" && self.owner == access.owner)
    }
    pub(super) fn running(&self) -> bool {
        self.status == "running"
    }
}

impl Store {
    pub(super) fn report(&self, done: u64, total: Option<u64>, phase: &str) -> bool {
        let mut guard = self.runtime.job.lock().unwrap_or_else(|e| e.into_inner());
        let Some(job) = guard.as_mut() else {
            return false;
        };
        if job.cancel {
            return false;
        }
        job.done = done;
        job.total = total;
        if job.phase != phase {
            job.phase = phase.to_owned();
        }
        true
    }

    pub(super) fn commit_job(&self) -> Result<(), String> {
        let mut guard = self.runtime.job.lock().map_err(|_| DENIED)?;
        let job = guard.as_mut().ok_or(DENIED)?;
        if job.cancel {
            return Err("任务已取消".into());
        }
        job.committing = true;
        Ok(())
    }

    pub(super) fn cancel(&self, id: &str, access: &Access, storage: bool) -> Result<(), String> {
        let mut guard = self.runtime.job.lock().map_err(|_| DENIED)?;
        let job = guard
            .as_mut()
            .filter(|j| j.id == id && j.storage() == storage)
            .ok_or("当前任务已结束")?;
        if !job.can_cancel(access) {
            return Err(super::super::access::DENIED.into());
        }
        if !job.running() {
            return Err("当前任务已结束".into());
        }
        if job.committing {
            return Err("正在保存结果，无法取消".into());
        }
        job.cancel = true;
        job.phase = "正在取消".into();
        Ok(())
    }

    pub(super) fn begin_job(
        &self,
        kind: &str,
        source: Option<&'static str>,
        access: &Access,
    ) -> Result<(), String> {
        let mut guard = self.runtime.job.lock().map_err(|_| DENIED)?;
        if guard.as_ref().is_some_and(Job::running) {
            return Err("已有扫描、下载或迁移任务正在执行".into());
        }
        *guard = Some(Job {
            id: uuid::Uuid::new_v4().to_string(),
            kind: kind.to_owned(),
            source,
            phase: "正在准备".into(),
            status: "running".into(),
            message: String::new(),
            done: 0,
            total: None,
            owner: access.owner.clone(),
            cancel: false,
            committing: false,
        });
        Ok(())
    }

    // A failed rollback must remain visible even when the user cancelled.
    pub(super) fn recovery_warning(&self) {
        if let Some(job) = self
            .runtime
            .job
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_mut()
        {
            job.cancel = false;
            job.committing = true;
        }
    }

    pub(super) fn finish_job(&self, result: Result<String, String>) {
        let mut guard = self.runtime.job.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(job) = guard.as_mut() {
            let (status, message) = match result {
                Ok(message) => ("success", message),
                Err(_) if job.cancel => ("cancelled", "任务已取消".into()),
                Err(message) => ("error", message),
            };
            job.status = status.into();
            job.message = message;
        }
    }

    pub(super) fn start(&self, input: Request, access: &Access) -> Result<(), String> {
        let site = if input.action == "download" {
            Some(catalog::source(input.kind()?, &input.source)?)
        } else {
            None
        };
        self.begin_job(&input.action, site.map(|s| s.label), access)?;
        let new_only = !access.manage;
        let store = self.clone();
        tokio::spawn(async move {
            let worker = store.clone();
            let result = tokio::spawn(async move {
                if let Some(site) = site {
                    worker
                        .download(input.kind()?, site, &input.version, new_only)
                        .await
                        .map_err(|e| format!("{} 下载失败，{}", site.label, e))
                } else {
                    blocking(move || worker.scan(&input.path)).await
                }
            })
            .await
            .unwrap_or_else(|_| Err("环境任务异常中断".into()));
            store.finish_job(result);
        });
        Ok(())
    }

    fn scan(&self, path: &str) -> Result<String, String> {
        self.report(0, None, "正在扫描");
        let (root, found) = if path.is_empty() {
            let saved = self.load()?;
            let tools = saved.quick();
            (None, tools)
        } else {
            let root = registry::expand(path)?;
            let items = scan::tree(&root, true, &mut |n| {
                self.report(n as u64, None, "扫描指定目录")
            })?;
            (Some(root), items)
        };
        let _guard = self.runtime.writes.lock().map_err(|_| DENIED)?;
        self.commit_job()?;
        let mut reg = self.load()?;
        let before = reg.len();
        reg.merge_scan(found, false, root.is_none());
        if let Some(root) = root {
            reg.roots.insert(root);
        }
        self.save(&reg)?;
        Ok(format!("扫描完成，新增 {} 项", reg.len() - before))
    }

    async fn download(
        &self,
        kind: Kind,
        site: catalog::Source,
        version: &str,
        new_only: bool,
    ) -> Result<String, String> {
        let registry = self.load()?;
        let target = registry.dir(kind)?;
        let base = storage::prepare_directory(&target)?;
        let base = scan::normalize(&base);
        if !scan::local(&base) || base.parent().is_none() {
            return Err("安装目录无效".into());
        }
        let reporter = self.clone();
        let prepared = download::install(
            kind,
            site,
            version,
            &base,
            new_only.then_some(&registry),
            Arc::new(move |n, total, phase| reporter.report(n, total, phase)),
        )
        .await?;
        if prepared.directory.parent() != Some(base.as_path())
            || base.canonicalize().is_err()
            || scan::normalize(&base) != base
        {
            return Err("安装位置已变化，未登记该目录".into());
        }
        let store = self.clone();
        blocking(move || {
            let _guard = store.runtime.writes.lock().map_err(|_| DENIED)?;
            store.commit_job()?;
            store.load()?.install(kind, &prepared, &store)?;
            Ok(format!("已安装到 {}", prepared.directory.display()))
        })
        .await
    }
}
