use crate::accounts::Key;
mod crypto;
mod databases;
mod git;
mod jobs;
mod logs;
mod mock;
mod portable;
mod redis;
mod sql;
use rquickjs::{prelude::*, Context, Function, Object, Promise, Runtime};
use serde_json::{json, Value};
pub(crate) use sql::check_workspace;
use std::{
    path::{Path, PathBuf},
    rc::Rc,
};
use tokio::sync::{mpsc, oneshot};

struct Job {
    input: Value,
    response: oneshot::Sender<Result<Value, String>>,
}
#[derive(Clone)]
pub struct Storage(mpsc::Sender<Job>);

fn wrap<T: serde::Serialize>(result: Result<T, String>) -> String {
    match result {
        Ok(value) => json!({"value":value}),
        Err(error) => json!({"error":error}),
    }
    .to_string()
}
fn attach(
    ctx: &rquickjs::Ctx<'_>,
    db: Rc<rusqlite::Connection>,
    keys: Rc<crypto::Crypto>,
    clients: Rc<redis::Clients>,
    mocks: mock::Listeners,
    jobs: jobs::Jobs,
    user_key: Option<Key>,
) -> rquickjs::Result<()> {
    let host = Object::new(ctx.clone())?;
    host.set(
        "userDataKey",
        Func::from(move || -> String {
            user_key
                .as_ref()
                .map(|k| k.iter().map(|b| format!("{b:02x}")).collect())
                .unwrap_or_default()
        }),
    )?;
    let databases = databases::Databases::default();
    host.set(
        "database",
        Func::from(move |op: String, args: String| wrap(databases.call(&op, &args))),
    )?;
    host.set("logs", Func::from(|raw: String| wrap(logs::run(&raw))))?;
    host.set("separator", std::path::MAIN_SEPARATOR_STR)?;
    host.set(
        "git",
        Func::from(|op: String, args: String| {
            wrap(git::run(&op, &args).map_err(|e| e.to_string()))
        }),
    )?;
    host.set(
        "schedule",
        Func::from(move |id: String, raw: String, delay: i64| jobs.schedule(id, raw, delay)),
    )?;
    host.set(
        "mock",
        Func::from(move |id: String, port: u16| wrap(mocks.update(id, port))),
    )?;
    host.set(
        "archive",
        Func::from(|write: bool, data: String, password: String| {
            wrap(portable::archive(write, &data, &password).map_err(|e| e.to_string()))
        }),
    )?;
    host.set(
        "redis",
        Func::from(move |id: u32, name: String, args: String| wrap(clients.run(id, &name, &args))),
    )?;
    host.set(
        "sql",
        Func::from(move |op: String, query: String, args: String| {
            wrap(sql::execute(&db, &op, &query, &args))
        }),
    )?;
    host.set(
        "crypto",
        Func::from(move |op: String, input: String, key: String| wrap(keys.call(&op, input, key))),
    )?;
    host.set("uuid", Func::from(|| uuid::Uuid::new_v4().to_string()))?;
    host.set("bytes", Func::from(|s: String| s.len() as u32))?;
    host.set(
        "prefix",
        Func::from(|s: String, n: u32| {
            s[..s.floor_char_boundary((n as usize).min(s.len()))].to_string()
        }),
    )?;
    host.set(
        "url",
        Func::from(|s: String| {
            wrap(
                reqwest::Url::parse(&s)
                    .map(|u| json!({"protocol":format!("{}:",u.scheme()),"href":u.as_str(),"origin":u.origin().ascii_serialization(),"hostname":u.host_str(),"pathname":u.path()}))
                    .map_err(|e| e.to_string()),
            )
        }),
    )?;
    host.set(
        "absolute",
        Func::from(|p: String| Path::new(&p).is_absolute()),
    )?;
    host.set(
        "root",
        Func::from(|p: String| {
            Path::new(&p)
                .ancestors()
                .last()
                .unwrap_or(Path::new(""))
                .display()
                .to_string()
        }),
    )?;
    host.set(
        "directory",
        Func::from(|p: String| {
            wrap(
                std::fs::canonicalize(p)
                    .ok()
                    .filter(|v| v.is_dir())
                    .map(|v| v.display().to_string())
                    .ok_or("目录不可用".to_string()),
            )
        }),
    )?;
    ctx.globals().set("host", host)?;
    ctx.eval::<(), _>(include_str!(concat!(env!("OUT_DIR"), "/storage.js")))?;
    ctx.globals()
        .get::<_, Function>("initialize")?
        .call::<_, Promise>(())?
        .finish::<()>()
}
const STORAGE_MEMORY: usize = 192 * 1024 * 1024;
struct Worker {
    clients: Rc<redis::Clients>,
    context: Context,
    db: Rc<rusqlite::Connection>,
    keys: Rc<crypto::Crypto>,
}
impl Worker {
    fn new(
        dir: &Path,
        sender: mpsc::WeakSender<Job>,
        allow_import: bool,
        user_key: Option<Key>,
    ) -> Result<Self, String> {
        if user_key.is_some() {
            check_workspace(dir)?;
        }
        let db = Rc::new(sql::open(dir, allow_import && user_key.is_none())?);
        db.execute(
            "ATTACH DATABASE ? AS reading",
            [dir.join("reading-progress.db").to_string_lossy().as_ref()],
        )
        .map_err(|e| e.to_string())?;
        db.execute_batch("PRAGMA reading.journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS reading.document_progress(
          content_md5 TEXT PRIMARY KEY,file_name TEXT NOT NULL,doc_type TEXT NOT NULL,
          page_number INTEGER NOT NULL DEFAULT 1,num_pages INTEGER NOT NULL DEFAULT 0,
          zoom REAL NOT NULL DEFAULT 1,scroll_ratio REAL NOT NULL DEFAULT 0,updated_at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS reading.idx_document_progress_updated ON document_progress(updated_at DESC);").map_err(|e|e.to_string())?;
        db.execute(
            "ATTACH DATABASE ? AS node_cache",
            [dir.join("cache.db").to_string_lossy().as_ref()],
        )
        .map_err(|e| e.to_string())?;
        db.execute_batch("PRAGMA node_cache.journal_mode=WAL;
          CREATE TABLE IF NOT EXISTS node_cache.cache_entry(id TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL,type TEXT NOT NULL,end_time INTEGER NOT NULL);
          CREATE INDEX IF NOT EXISTS node_cache.cache_entry_end_time_idx ON cache_entry(end_time);").map_err(|e|e.to_string())?;
        let clients = Rc::new(redis::Clients::default());
        let keys = Rc::new(crypto::Crypto::default());
        let rt = Runtime::new().map_err(|e| e.to_string())?;
        rt.set_memory_limit(STORAGE_MEMORY);
        rt.set_max_stack_size(2 * 1024 * 1024);
        let context = Context::full(&rt).map_err(|e| e.to_string())?;
        db.execute_batch("BEGIN IMMEDIATE")
            .map_err(|e| e.to_string())?;
        context.with(|ctx| {
            attach(
                &ctx,
                db.clone(),
                keys.clone(),
                clients.clone(),
                mock::Listeners::new(sender.clone()),
                jobs::Jobs::new(sender),
                user_key,
            )
            .catch(&ctx)
            .map_err(|e| e.to_string())
        })?;
        keys.clear();
        db.execute_batch("COMMIT").map_err(|e| e.to_string())?;
        Ok(Self {
            context,
            db,
            keys,
            clients,
        })
    }
    fn call(&self, job: Value) -> Result<Value, String> {
        let backup = matches!(
            job["path"].as_str(),
            Some("dataShare/export" | "dataShare/preview" | "dataShare/commit")
        );
        let raw = job.to_string();
        let tx = self.db.unchecked_transaction().map_err(|e| e.to_string())?;
        // A backup temporarily holds JSON, ciphertext and decoded history at once.
        // Only the trusted storage VM processes this job, never request scripts.
        if backup {
            self.context.runtime().set_memory_limit(1024 * 1024 * 1024);
        }
        let output = self.context.with(|ctx| {
            let run = || -> rquickjs::Result<String> {
                ctx.globals()
                    .get::<_, Function>("dispatch")?
                    .call::<_, Promise>((raw,))?
                    .finish::<String>()
            };
            run().catch(&ctx).map_err(|e| e.to_string())
        });
        if backup {
            self.context.runtime().run_gc();
            self.context.runtime().set_memory_limit(STORAGE_MEMORY);
        }
        self.clients.clear();
        self.keys.clear();
        let result: Value = serde_json::from_str(&output?).map_err(|e| e.to_string())?;
        if result["response"]["success"] == true {
            tx.commit().map_err(|e| e.to_string())?;
            // The JS import savepoint alone does not guarantee a committed change.
            if let Some(entries) = result["overwritten"].as_array() {
                self.context.with(|ctx| {
                    let expire = || -> rquickjs::Result<()> {
                        let release: Function = ctx.globals().get("expireMysqlSessions")?;
                        for entry in entries {
                            if let (Some("mysql"), Some(id)) =
                                (entry["kind"].as_str(), entry["id"].as_str())
                            {
                                release.call::<_, ()>((id,))?;
                            }
                        }
                        Ok(())
                    };
                    expire().catch(&ctx).map_err(|e| e.to_string())
                })?;
            }
        }
        Ok(result)
    }
}
impl Storage {
    #[cfg(test)]
    pub fn open(dir: PathBuf) -> Result<Self, String> {
        Self::start(dir, true, None)
    }
    pub fn start(dir: PathBuf, allow_import: bool, user_key: Option<Key>) -> Result<Self, String> {
        let (tx, mut rx) = mpsc::channel::<Job>(32);
        let (ready, result) = std::sync::mpsc::sync_channel(1);
        let runtime = tokio::runtime::Handle::current();
        let weak = tx.downgrade();
        std::thread::Builder::new()
            .name("app-store".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let _guard = runtime.enter();
                match Worker::new(&dir, weak, allow_import, user_key) {
                    Ok(worker) => {
                        let _ = ready.send(Ok(()));
                        // Promise::finish stops at the route result. Continue the remaining
                        // background promises even when no browser is polling for progress.
                        loop {
                            let job = match rx.try_recv() {
                                Ok(job) => job,
                                Err(mpsc::error::TryRecvError::Disconnected) => break,
                                Err(mpsc::error::TryRecvError::Empty) => {
                                    let busy = worker.context.with(|ctx| ctx.execute_pending_job());
                                    worker.clients.clear();
                                    worker.keys.clear();
                                    if busy {
                                        continue;
                                    }
                                    let Some(job) = rx.blocking_recv() else { break };
                                    job
                                }
                            };
                            if !job.response.is_closed() {
                                let _ = job.response.send(worker.call(job.input));
                            }
                        }
                    }
                    Err(e) => {
                        let _ = ready.send(Err(e));
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        result.recv().map_err(|e| e.to_string())??;
        Ok(Self(tx))
    }
    pub async fn call(&self, mut input: Value) -> Result<Value, String> {
        // The trusted codec requests v3, then v2 if necessary. Release SQLite
        // before network I/O, including calls back to a local mock listener.
        let mut docs = vec![];
        loop {
            let result = self.submit(input.clone()).await?;
            let Some(doc) = result.get("fetchDoc") else {
                return Ok(result);
            };
            if docs.len() >= 2 {
                return Err("Swagger 地址发生变化".into());
            }
            let url = doc["url"].as_str().ok_or("缺少地址")?.to_owned();
            let auth = doc["auth"].as_str().unwrap_or("").to_owned();
            let mut response = portable::swagger(url.clone(), auth.clone()).await?;
            response["url"] = json!(url);
            response["auth"] = json!(auth);
            docs.push(response);
            input["docs"] = json!(docs);
        }
    }
    async fn submit(&self, input: Value) -> Result<Value, String> {
        let (response, rx) = oneshot::channel();
        self.0
            .send(Job { input, response })
            .await
            .map_err(|_| "存储不可用")?;
        rx.await.map_err(|_| "存储不可用")?
    }
}

#[cfg(test)]
mod workspace_tests;
