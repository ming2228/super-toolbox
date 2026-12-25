//! A scan belongs to one authenticated account and one trust revision.
//! The filesystem walk never holds the project lock, including during stop.
use super::*;
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed},
    Mutex as StdMutex,
};
use tokio::sync::{Notify, Semaphore};

pub(super) static SCANS: Semaphore = Semaphore::const_new(2);

#[derive(Default)]
struct Progress {
    running: AtomicBool,
    stopped: Notify,
    visited: AtomicUsize,
    skipped: AtomicUsize,
    found: StdMutex<BTreeSet<PathBuf>>,
}

pub(super) struct Scan {
    id: String,
    directory_count: usize,
    progress: Arc<Progress>,
}

impl Drop for Scan {
    fn drop(&mut self) {
        self.stop();
    }
}

impl Scan {
    pub(super) fn start(directories: Vec<(PathBuf, bool)>) -> Self {
        let scan = Self {
            id: new_revision(),
            directory_count: directories.len(),
            progress: Arc::default(),
        };
        let progress = scan.progress.clone();
        progress.running.store(true, Relaxed);
        tokio::spawn(progress.run(&SCANS, directories));
        scan
    }

    fn stop(&self) {
        self.progress.running.store(false, Relaxed);
        self.progress.stopped.notify_one();
    }

    fn view(&self) -> Value {
        let p = &self.progress;
        let found = p.found.lock().unwrap();
        json!({"id":self.id,"running":p.running.load(Relaxed),"directoryCount":self.directory_count,
            "visited":p.visited.load(Relaxed),"skipped":p.skipped.load(Relaxed),"projects":*found})
    }
}

impl Progress {
    async fn run(self: Arc<Self>, pool: &'static Semaphore, directories: Vec<(PathBuf, bool)>) {
        let permit = tokio::select! {
            biased;
            _ = self.stopped.notified() => return,
            permit = pool.acquire() => permit.expect("scan pool stays open"),
        };
        let progress = self.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            progress.walk(directories);
        })
        .await;
        self.running.store(false, Relaxed);
    }

    fn walk(&self, mut pending: Vec<(PathBuf, bool)>) {
        let explicit: BTreeSet<_> = pending.iter().map(|(path, _)| path.clone()).collect();
        while let Some((dir, recursive)) = pending.pop() {
            if !self.running.load(Relaxed) {
                break;
            }
            self.visited.fetch_add(1, Relaxed);
            if !files::exists(&dir, true).unwrap_or(false) {
                self.skipped.fetch_add(1, Relaxed);
                continue;
            }
            if directories::pom(&dir) {
                let mut found = self.found.lock().unwrap();
                if self.running.load(Relaxed) {
                    found.insert(dir);
                }
                // A Maven reactor owns its modules.
                continue;
            }
            if !recursive {
                continue;
            }
            let Ok(entries) = std::fs::read_dir(dir) else {
                self.skipped.fetch_add(1, Relaxed);
                continue;
            };
            for entry in entries {
                if !self.running.load(Relaxed) {
                    return;
                }
                let Ok(entry) = entry else {
                    self.skipped.fetch_add(1, Relaxed);
                    continue;
                };
                if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                    continue;
                }
                let name = entry.file_name();
                let Some(name) = name.to_str() else { continue };
                if name.starts_with('.')
                    || matches!(
                        name,
                        "target" | "node_modules" | "dist" | "build" | "vendor" | "out"
                    )
                    || explicit.contains(&entry.path())
                {
                    continue;
                }
                pending.push((entry.path(), true));
            }
        }
    }
}

impl Manager {
    pub(super) fn sidebar_action(
        &self,
        p: &mut Projects,
        owner: &str,
        action: &str,
        input: Input,
    ) -> Result<Value, String> {
        if action == "removeProject" {
            if !p.roots.contains(&input.root) {
                return Err("项目已不存在，请刷新".into());
            }
            let mut trust = p.trust.clone();
            trust.set_visible(owner, input.root, false);
            self.update_sidebar(p, trust)?;
            return Ok(json!({}));
        }
        if action == "startScan" {
            let scan = Scan::start(p.trust.paths());
            let view = scan.view();
            p.scans.insert(owner.into(), scan);
            return Ok(view);
        }
        let scan = p
            .scans
            .get(owner)
            .filter(|s| s.id == input.id)
            .ok_or("扫描已失效，请重新扫描")?;
        match action {
            "scanStatus" => Ok(scan.view()),
            "stopScan" => {
                scan.stop();
                Ok(scan.view())
            }
            "addProjects" => {
                if input.projects.is_empty()
                    || !input
                        .projects
                        .is_subset(&scan.progress.found.lock().unwrap())
                {
                    return Err("请选择本次扫描发现的项目".into());
                }
                let mut trust = p.trust.clone();
                for root in input.projects {
                    if !files::exists(&root, true)? || !directories::pom(&root) {
                        return Err("所选项目已变化，请重新扫描".into());
                    }
                    trust.set_visible(owner, root, true);
                }
                self.update_sidebar(p, trust)?;
                Ok(json!({}))
            }
            _ => Err(access::DENIED.into()),
        }
    }

    fn update_sidebar(&self, p: &mut Projects, trust: directories::Trust) -> Result<(), String> {
        vault::save_trust(&self.trust_file(), &self.key, &trust)?;
        p.roots = trust.roots();
        p.trust = trust;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn stopping_a_queued_scan_does_not_wait_for_a_slot() {
        static POOL: Semaphore = Semaphore::const_new(0);
        let scan = Scan {
            id: new_revision(),
            directory_count: 1,
            progress: Arc::default(),
        };
        scan.progress.running.store(true, Relaxed);
        let pending = scan
            .progress
            .clone()
            .run(&POOL, vec![(PathBuf::new(), false)]);
        tokio::pin!(pending);
        tokio::select! {
            biased;
            _ = &mut pending => panic!("scan bypassed the limit"),
            _ = std::future::ready(()) => {}
        }
        scan.stop();
        tokio::time::timeout(std::time::Duration::from_secs(1), pending)
            .await
            .unwrap();
        assert_eq!(scan.view()["visited"], 0);
    }

    #[test]
    fn stopping_preserves_results_and_ignores_pending_directories() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let first = root.join("one");
        let second = root.join("two");
        for dir in [&first, &second] {
            std::fs::create_dir(dir).unwrap();
            std::fs::write(dir.join("pom.xml"), "<project/>").unwrap();
        }
        let scan = Scan {
            id: new_revision(),
            directory_count: 2,
            progress: Arc::default(),
        };
        scan.progress.running.store(true, Relaxed);
        scan.progress.walk(vec![(first.clone(), false)]);
        scan.stop();
        scan.progress.walk(vec![(second, false)]);
        let status = scan.view();
        assert_eq!(status["running"], false);
        assert_eq!(status["visited"], 1);
        assert_eq!(status["projects"], json!([first]));
    }
}
