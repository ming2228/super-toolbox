// One bounded pool per account. A job owns its locks until the worker exits
// the route, even when the HTTP client disconnects during a write.
use super::{Key, Queue};
use crate::project_runner::git_environment::Session;
use serde_json::Value;
use std::{
    collections::HashMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex, Weak},
    time::{Duration, Instant},
};
use tokio::sync::{
    Mutex as AsyncMutex, OnceCell, OwnedMutexGuard, OwnedRwLockReadGuard, OwnedRwLockWriteGuard,
    OwnedSemaphorePermit, RwLock, RwLockReadGuard, RwLockWriteGuard, Semaphore,
};

const WORKERS: usize = 3;
const IDLE: Duration = Duration::from_secs(120);
type Reply = Result<Value, String>;
type Flight = OnceCell<Reply>;
type Slot = Arc<AsyncMutex<Option<(Queue, Instant)>>>;
type FetchLocks = Mutex<HashMap<String, Weak<AsyncMutex<()>>>>;
type RepoGate = RwLock<FetchLocks>;
static REPOS: LazyLock<Mutex<HashMap<PathBuf, Weak<RepoGate>>>> = LazyLock::new(Default::default);
static REGISTRATION: LazyLock<Arc<AsyncMutex<()>>> = LazyLock::new(Default::default);
static EXCLUSIVE: RwLock<()> = RwLock::const_new(());

pub(super) struct Pool {
    dir: PathBuf,
    key: Option<Key>,
    admission: Arc<Semaphore>,
    capacity: Arc<Semaphore>,
    slots: [Slot; WORKERS],
    revisions: Mutex<HashMap<String, Weak<Flight>>>,
}

// Drop the slot before releasing capacity.
pub(super) struct Lease {
    _slot: OwnedMutexGuard<Option<(Queue, Instant)>>,
    _capacity: OwnedSemaphorePermit,
    _repo: Option<RepoLease>,
    _shared: Option<RwLockReadGuard<'static, ()>>,
    _exclusive: Option<RwLockWriteGuard<'static, ()>>,
    _admission: OwnedSemaphorePermit,
}

// Handle both .git directories and linked worktrees, including relative
// gitdir/commondir entries. Never follow a metadata file into an unbounded read.
fn metadata_line(path: &Path) -> Option<String> {
    if !path.is_file() {
        return None;
    }
    let mut text = String::new();
    fs::File::open(path)
        .ok()?
        .take(16385)
        .read_to_string(&mut text)
        .ok()?;
    (text.len() <= 16384).then(|| text.trim_end_matches(['\r', '\n']).to_owned())
}
fn common_dir(dir: &Path, id: &str) -> Option<PathBuf> {
    let db = rusqlite::Connection::open_with_flags(
        dir.join("app-store.db"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .ok()?;
    let root: String = db
        .query_row("SELECT path FROM git_repo WHERE id=?", [id], |row| {
            row.get(0)
        })
        .ok()?;
    drop(db);
    let root = PathBuf::from(root);
    let mut git = root.join(".git");
    if !git.is_dir() {
        git = root.join(metadata_line(&git)?.strip_prefix("gitdir: ")?);
    }
    let common = git.join("commondir");
    if common.try_exists().ok()? {
        git = git.join(metadata_line(&common)?);
    }
    git.canonicalize().ok()
}
fn repo_gate(path: PathBuf) -> Arc<RepoGate> {
    let mut map = REPOS.lock().unwrap();
    map.retain(|_, gate| gate.strong_count() > 0);
    if let Some(gate) = map.get(&path).and_then(Weak::upgrade) {
        return gate;
    }
    let gate = Arc::new(RwLock::with_max_readers(FetchLocks::default(), WORKERS as u32));
    map.insert(path, Arc::downgrade(&gate));
    gate
}

enum RepoLease {
    Registration { _guard: OwnedMutexGuard<()> },
    Exclusive { _guard: OwnedRwLockWriteGuard<FetchLocks> },
    Fetch {
        _remote: OwnedMutexGuard<()>,
        _repo: OwnedRwLockReadGuard<FetchLocks>,
    },
}

// Only the plain HTTP fetch route writes exclusively to a single remote's
// tracking namespace. Pull, remote edits and MCP dispatch keep exclusive access.
fn fetch_remote<'a>(path: &str, input: &'a Value) -> Option<&'a str> {
    let (id, route) = path.strip_prefix("git/repos/")?.split_once('/')?;
    let body = &input["body"];
    if id.is_empty() || route != "remote" || input["method"] != "POST"
        || input["gitReady"] == true || body["action"] != "fetch"
    {
        return None;
    }
    let name = body["remote"].as_str()?;
    (!name.is_empty() && name.len() <= 127
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b)))
        .then_some(name)
}

async fn lock_repo(gate: Arc<RepoGate>, remote: Option<&str>) -> RepoLease {
    let Some(name) = remote else {
        return RepoLease::Exclusive { _guard: gate.write_owned().await };
    };
    let repo = gate.read_owned().await;
    let guard = {
        let mut locks = repo.lock().unwrap();
        locks.retain(|_, lock| lock.strong_count() > 0);
        // Case variants can refer to the same loose refs on Windows and macOS.
        let entry = locks.entry(name.to_ascii_lowercase()).or_default();
        let lock = entry.upgrade().unwrap_or_default();
        *entry = Arc::downgrade(&lock);
        lock
    };
    RepoLease::Fetch { _remote: guard.lock_owned().await, _repo: repo }
}

impl Pool {
    pub fn new(dir: PathBuf, key: Option<Key>) -> Self {
        Self {
            dir,
            key,
            admission: Arc::new(Semaphore::new(32)),
            capacity: Arc::new(Semaphore::new(WORKERS)),
            slots: Default::default(),
            revisions: Mutex::default(),
        }
    }
    pub async fn run(&self, input: Value, session: Option<Session>) -> Reply {
        let admission = self
            .admission
            .clone()
            .try_acquire_owned()
            .map_err(|_| "Git 请求过多，请稍后重试")?;
        let path = input["gitPath"]
            .as_str()
            .or_else(|| input["path"].as_str())
            .unwrap_or("")
            .trim_end_matches('/');
        let id = path
            .strip_prefix("git/repos/")
            .and_then(|s| s.split_once('/'))
            .and_then(|(id, _)| {
                percent_encoding::percent_decode_str(id)
                    .decode_utf8()
                    .ok()
                    .map(|s| s.into_owned())
            });
        // Coalesce only concurrent HTTP polling. Never share MCP authorization
        // or responses, and never join a poll from before a queued mutation.
        let flight = {
            let mut map = self.revisions.lock().unwrap();
            if input["method"] != "GET" {
                map.clear();
            }
            map.retain(|_, weak| weak.upgrade().is_some_and(|cell| cell.get().is_none()));
            if input["method"] == "GET"
                && input["gitReady"] != true
                && id.is_some()
                && path.ends_with("/revision")
            {
                let key = serde_json::json!([
                    path,
                    input["query"],
                    input["gitAdmin"],
                    input["localRoot"]
                ])
                .to_string();
                let entry = map.entry(key).or_default();
                let cell = entry.upgrade().unwrap_or_default();
                *entry = Arc::downgrade(&cell);
                Some(cell)
            } else {
                None
            }
        };
        let probing = path == "git/credential-test";
        let remote = fetch_remote(path, &input).map(str::to_owned);
        let registering = matches!(path, "git/clone" | "git/repos") && input["method"] == "POST";
        let relocating = id.is_some() && path.ends_with("/relocate");
        let execute = || async move {
            let mut shared = None;
            let mut exclusive = None;
            let mut repo = None;
            if relocating {
                // A move changes the gate key and can race with registration.
                exclusive = Some(EXCLUSIVE.write().await);
            } else if let Some(id) = id {
                // Keep the registered path stable from lookup through execution.
                let stable = EXCLUSIVE.read().await;
                let dir = self.dir.clone();
                let common = tokio::task::spawn_blocking(move || common_dir(&dir, &id))
                    .await
                    .map_err(|_| "无法识别 Git 仓库")?;
                if let Some(path) = common {
                    repo = Some(lock_repo(repo_gate(path), remote.as_deref()).await);
                    shared = Some(stable);
                } else {
                    drop(stable);
                    // Let the route return the original validation error safely.
                    exclusive = Some(EXCLUSIVE.write().await);
                }
            } else if registering {
                // Serialize registration with clone, without blocking other repositories.
                repo = Some(RepoLease::Registration { _guard: REGISTRATION.clone().lock_owned().await });
                shared = Some(EXCLUSIVE.read().await);
            } else if probing || input["method"] == "GET" {
                shared = Some(EXCLUSIVE.read().await);
            } else {
                exclusive = Some(EXCLUSIVE.write().await);
            }
            let capacity = self
                .capacity
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| "Git 队列已关闭")?;
            let slot = self
                .slots
                .iter()
                .find_map(|s| s.clone().try_lock_owned().ok())
                .ok_or("Git 执行线程忙")?;
            let mut lease = Lease {
                _slot: slot,
                _capacity: capacity,
                _repo: repo,
                _shared: shared,
                _exclusive: exclusive,
                _admission: admission,
            };
            if lease._slot.as_ref().is_none_or(|(q, _)| q.0.is_closed()) {
                let dir = self.dir.clone();
                let key = self.key.clone();
                let queue =
                    tokio::task::spawn_blocking(move || Queue::start(dir, false, key, super::WorkerKind::Git))
                        .await
                        .map_err(|_| "Git 线程启动失败")??;
                *lease._slot = Some((queue, Instant::now()));
                let weak = Arc::downgrade(OwnedMutexGuard::mutex(&lease._slot));
                let capacity = self.capacity.clone();
                tokio::spawn(async move {
                    loop {
                        tokio::time::sleep(IDLE).await;
                        let Some(slot) = weak.upgrade() else { break };
                        let Ok(_permit) = capacity.try_acquire() else {
                            continue;
                        };
                        let Ok(mut value) = slot.try_lock() else {
                            continue;
                        };
                        if value
                            .as_ref()
                            .is_none_or(|(_, last)| last.elapsed() >= IDLE)
                        {
                            *value = None;
                            break;
                        }
                    }
                });
            }
            let (queue, last) = lease._slot.as_mut().unwrap();
            *last = Instant::now();
            queue.clone().submit(input, session, Some(lease)).await
        };
        if let Some(cell) = flight {
            cell.get_or_init(execute).await.clone()
        } else {
            execute().await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::time::timeout;

    #[test]
    fn only_plain_fetch_requests_share_repo_access() {
        let path = "git/repos/id/remote";
        let mut input = json!({"method":"POST","body":{"action":"fetch","remote":"origin"}});
        assert_eq!(fetch_remote(path, &input), Some("origin"));
        assert_eq!(fetch_remote("git/repos/id/other", &input), None);
        input["body"]["action"] = json!("pull");
        assert_eq!(fetch_remote(path, &input), None);
        input["body"]["action"] = json!("fetch");
        input["gitReady"] = json!(true);
        assert_eq!(fetch_remote(path, &input), None);
    }

    #[tokio::test]
    async fn repo_fetches_are_bounded_and_keep_other_operations_exclusive() {
        let path = PathBuf::from("test-fetch-pool");
        let lock = |name| lock_repo(repo_gate(path.clone()), name);
        let wait = Duration::from_millis(15);
        let origin = lock(Some("origin")).await;
        assert!(timeout(wait, lock(Some("ORIGIN"))).await.is_err());
        let second = timeout(wait, lock(Some("second"))).await.unwrap();
        let third = timeout(wait, lock(Some("third"))).await.unwrap();
        assert!(timeout(wait, lock(Some("fourth"))).await.is_err());
        drop((second, third));
        assert!(timeout(wait, lock(None)).await.is_err());
        drop(origin);
        let exclusive = timeout(wait, lock(None)).await.unwrap();
        assert!(timeout(wait, lock(Some("origin"))).await.is_err());
        drop(exclusive);
        assert!(timeout(wait, lock(Some("origin"))).await.is_ok());
    }
}
