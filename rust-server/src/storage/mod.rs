use crate::accounts::Key;
mod bootstrap;
mod crypto;
mod databases;
mod diagrams;
mod git;
mod git_pool;
mod mcp_select;
mod native;
pub(crate) use git::open_directory;
mod jobs;
mod logs;
mod mock;
mod perf;
mod portable;
mod redis;
mod sql;
use rquickjs::{prelude::*, Context, Function, Object, Promise, Runtime};
use serde_json::{json, Value};
pub(crate) use sql::check_workspace;
use std::{
    path::{Path, PathBuf},
    rc::Rc,
    sync::Arc,
};
use tokio::sync::{mpsc, oneshot};

// Keep rollback observable even when a dispatch exits early. The underlying
// rusqlite guard still handles unwinding and a failed explicit rollback.
struct MeasuredTransaction<'a>(rusqlite::Transaction<'a>);
impl MeasuredTransaction<'_> {
    fn commit(self) -> rusqlite::Result<()> {
        let start = perf::timer();
        let result = self.0.execute_batch("COMMIT");
        perf::commit(start, result.is_ok());
        result
    }
}
impl Drop for MeasuredTransaction<'_> {
    fn drop(&mut self) {
        if !self.0.is_autocommit() {
            let start = perf::timer();
            let result = self.0.execute_batch("ROLLBACK");
            perf::rollback(start, result.is_ok());
            if result.is_err() {
                eprintln!("app-store: transaction rollback failed");
            }
        }
    }
}

struct Reply {
    packet: Value,
    // Only the document-fetch continuation needs ownership of the original input.
    resume: Option<Value>,
}

struct Job {
    queued: Option<std::time::Instant>,
    // Keep Git operations serialized even if the HTTP future is cancelled.
    _git_guard: Option<git_pool::Lease>,
    // A cancelled HTTP future may leave a Redis mutation running. Keep the
    // queue live until that mutation returns, so idle cleanup cannot replace it.
    _redis_guard: Option<Queue>,
    input: Value,
    git: Option<crate::project_runner::git_environment::Session>,
    response: oneshot::Sender<Result<Reply, String>>,
}
#[derive(Clone)]
pub struct Storage {
    queue: Queue,
    git_pool: Arc<git_pool::Pool>,
    redis_worker: Option<Arc<redis::Worker>>,
}
#[derive(Clone)]
struct Queue(mpsc::Sender<Job>);

#[derive(Clone, Copy, PartialEq, Eq)]
enum WorkerKind {
    Primary,
    Git,
    Redis,
}

// Serialize directly into the QuickJS wire format. json! would first build
// a second Value tree, including every string and row of a SQL result.
#[derive(serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum Bridge<T> {
    Value(T),
    Error(String),
}

fn wrap<T: serde::Serialize>(result: Result<T, String>) -> String {
    let packet = match result {
        Ok(value) => Bridge::Value(value),
        Err(error) => Bridge::Error(error),
    };
    serde_json::to_string(&packet).unwrap_or_else(|_| r#"{"error":"存储结果序列化失败"}"#.into())
}

fn parser<'js>(ctx: rquickjs::Ctx<'js>, name: String) -> rquickjs::Result<Object<'js>> {
    let source = match name.as_str() {
        "mysql" => include_str!(concat!(env!("OUT_DIR"), "/mysql.js")),
        "sqlite" => include_str!(concat!(env!("OUT_DIR"), "/sqlite.js")),
        "postgresql" => include_str!(concat!(env!("OUT_DIR"), "/postgresql.js")),
        "editor" => include_str!(concat!(env!("OUT_DIR"), "/editor.js")),
        "java" => include_str!(concat!(env!("OUT_DIR"), "/java.js")),
        _ => return Err(rquickjs::Exception::throw_type(&ctx, "Unknown parser")),
    };
    let start = std::time::Instant::now();
    let result = ctx.eval(source);
    trace_init(&name, start);
    result
}

fn trace_init(name: &str, start: std::time::Instant) {
    if std::env::var_os("SUPER_TOOLBOX_TRACE_INIT").is_some() {
        eprintln!(
            "app-store: init={name} elapsed_us={}",
            start.elapsed().as_micros()
        );
    }
}

fn attach(
    ctx: &rquickjs::Ctx<'_>,
    db: Rc<rusqlite::Connection>,
    keys: Rc<crypto::Crypto>,
    clients: Rc<redis::Clients>,
    mocks: Rc<mock::Listeners>,
    jobs: jobs::Jobs,
    user_key: Option<Key>,
    kind: WorkerKind,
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
    host.set("maxLoopConcurrency", jobs::max_loop_concurrency() as u32)?;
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
            let start = perf::timer();
            let result = sql::execute(&db, &op, &query, &args);
            perf::sql(start);
            wrap(result)
        }),
    )?;
    host.set(
        "crypto",
        Func::from(move |op: String, input: String, key: String| {
            let start = perf::timer();
            let value = keys.call(&op, input, key);
            perf::crypto(start);
            wrap(value)
        }),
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
    let clock = std::time::Instant::now();
    host.set(
        "elapsed",
        Func::from(move || clock.elapsed().as_secs_f64() * 1000.0),
    )?;
    host.set("mcpRelation", Func::from(mcp_select::relation))?;
    host.set("parser", Func::from(parser))?;
    ctx.globals().set("host", host)?;
    let start = std::time::Instant::now();
    ctx.eval::<(), _>(include_str!(concat!(env!("OUT_DIR"), "/storage.js")))?;
    trace_init("storage", start);
    let start = std::time::Instant::now();
    let result = ctx
        .globals()
        .get::<_, Function>("initialize")?
        .call::<_, Promise>((kind == WorkerKind::Git, kind == WorkerKind::Redis, true))?
        .finish::<()>();
    trace_init("initialize", start);
    result
}
const STORAGE_MEMORY: usize = 192 * 1024 * 1024;
const GC_THRESHOLD: usize = STORAGE_MEMORY * 3 / 4;
const WORKER_STACK: usize = 12 * 1024 * 1024;
struct Worker {
    context: Option<Context>,
    parser_idle: Option<std::time::Instant>,
    host: Host,
    last_check: std::time::Instant,
    previous_fault: bool,
}
struct Host {
    kind: WorkerKind,
    sender: mpsc::WeakSender<Job>,
    user_key: Option<Key>,
    mocks: Rc<mock::Listeners>,
    clients: Rc<redis::Clients>,
    db: Rc<rusqlite::Connection>,
    keys: Rc<crypto::Crypto>,
}
impl Worker {
    fn new(
        dir: &Path,
        sender: mpsc::WeakSender<Job>,
        allow_import: bool,
        user_key: Option<Key>,
        kind: WorkerKind,
    ) -> Result<Self, String> {
        if user_key.is_some() {
            check_workspace(dir)?;
        }
        let db = Rc::new(sql::open(dir, allow_import && user_key.is_none())?);
        if kind != WorkerKind::Git {
            db.execute(
                "ATTACH DATABASE ? AS loop_data",
                [dir.join("temp_data.db").to_string_lossy().as_ref()],
            )
            .map_err(|e| e.to_string())?;
        }
        if kind == WorkerKind::Primary {
            db.execute_batch(include_str!("loop_data.sql"))
                .map_err(|e| e.to_string())?;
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
        }
        let host = Host {
            kind,
            clients: Rc::new(redis::Clients::default()),
            keys: Rc::new(crypto::Crypto::default()),
            db,
            mocks: Rc::new(mock::Listeners::new(sender.clone())),
            sender,
            user_key,
        };
        bootstrap::initialize(&host)?;
        Ok(Self {
            context: None,
            parser_idle: None,
            host,
            last_check: std::time::Instant::now(),
            previous_fault: false,
        })
    }
}
impl Host {
    fn context(&self) -> Result<Context, String> {
        let rt = Runtime::new().map_err(|e| e.to_string())?;
        rt.set_memory_limit(STORAGE_MEMORY);
        rt.set_max_stack_size(6 * 1024 * 1024);
        let context = Context::full(&rt).map_err(|e| e.to_string())?;
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            if self.kind != WorkerKind::Primary {
                rusqlite::TransactionBehavior::Deferred
            } else {
                rusqlite::TransactionBehavior::Immediate
            },
        )
        .map_err(|e| e.to_string())?;
        if self.kind == WorkerKind::Primary {
            // A fresh scheduler must never replay interrupted HTTP requests.
            self.db
                .execute(
                    "UPDATE loop_data.loop_run SET finished_order=0 WHERE finished_order IS NULL",
                    [],
                )
                .map_err(|e| e.to_string())?;
        }
        self.keys.unpin();
        let initialized = context.with(|ctx| {
            attach(
                &ctx,
                self.db.clone(),
                self.keys.clone(),
                self.clients.clone(),
                self.mocks.clone(),
                jobs::Jobs::new(self.sender.clone()),
                self.user_key.clone(),
                self.kind,
            )
            .catch(&ctx)
            .map_err(|e| e.to_string())
        });
        self.keys.clear();
        initialized?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(context)
    }
}
// Restore a collection budget relative to the live heap. A VM that has not
// loaded any parsers should not retain a full SQL worker's worth of garbage.
fn restore_gc(rt: &Runtime) {
    rt.run_gc();
    let live = rt.memory_usage().malloc_size as usize;
    rt.set_gc_threshold((live + 32 * 1024 * 1024).min(GC_THRESHOLD));
}
impl Worker {
    // Only discard stateless grammar caches. JS sessions, background promises,
    // delete cursors and their worker leases must survive this collection.
    fn release_parsers(&mut self, force: bool) -> usize {
        self.parser_idle = None;
        let Some(vm) = self.context.as_ref() else {
            return 0;
        };
        let (count, remaining) = vm
            .with(|ctx| {
                ctx.globals()
                    .get::<_, Function>("releaseStorageParsers")?
                    .call::<_, rquickjs::Array>((force,))
                    .and_then(|a| Ok((a.get::<usize>(0)?, a.get::<usize>(1)?)))
            })
            .unwrap_or_default();
        if remaining > 0 {
            self.parser_idle = Some(std::time::Instant::now());
        }
        if count > 0 {
            restore_gc(vm.runtime());
        }
        count
    }
    fn call(&mut self, input: impl std::borrow::Borrow<Value>) -> Result<Value, String> {
        let job = input.borrow();
        if let Some(result) = native::dispatch(&self.host, job) {
            return result;
        }
        // Finish or roll back the original transaction before recovery. Never
        // replay a request: a remote write may already have taken effect.
        if self.context.is_none() {
            self.context = Some(self.host.context()?);
        }
        let mut fault = false;
        // Keep the large porcelain payload out of QuickJS and consume it only
        // on this worker, for this authenticated HTTP listing.
        let browse = self.host.kind == WorkerKind::Git
            && job["method"] == "GET"
            && job["query"]["browse"] == "1"
            && job["path"]
                .as_str()
                .is_some_and(|p| p.trim_end_matches('/').ends_with("/selection"));
        git::take_listing();
        let mut result = self.dispatch(job, &mut fault);
        self.parser_idle.get_or_insert_with(std::time::Instant::now);
        if let (Some(raw), Ok(packet)) = (git::take_listing(), &mut result) {
            if browse
                && packet["response"]["success"] == true
                && packet["response"]["result"]["large"] == true
            {
                packet["response"]["result"]["raw"] = Value::String(raw);
            }
        }
        if self.host.kind != WorkerKind::Primary && !self.host.db.is_autocommit() {
            self.host
                .db
                .execute_batch("ROLLBACK")
                .map_err(|e| e.to_string())?;
            return Err("后台数据库事务未完成".into());
        }
        let repeated = self.previous_fault && fault;
        self.previous_fault = fault;
        if fault || self.last_check.elapsed().as_secs() >= 60 {
            self.last_check = std::time::Instant::now();
            self.check_heap(fault, repeated);
        }
        result
    }

    fn check_heap(&mut self, fault: bool, repeated: bool) {
        let rt = self.context.as_ref().expect("active VM").runtime();
        let before = rt.memory_usage().malloc_size as usize;
        if !fault && before < GC_THRESHOLD {
            return;
        }
        restore_gc(rt);
        let after = rt.memory_usage().malloc_size as usize;
        eprintln!("app-store: fault={fault} repeated={repeated} heap_before={before} heap_after={after} limit={STORAGE_MEMORY}");
        // Temporary allocations may already be gone by the time we measure.
        // Escalate consecutive VM failures even with apparent headroom.
        if fault && (repeated || after >= STORAGE_MEMORY * 9 / 10) {
            match self.host.context() {
                Ok(fresh) => {
                    self.context = Some(fresh);
                    self.previous_fault = false;
                    eprintln!("app-store: storage runtime restarted");
                }
                Err(_) => eprintln!("app-store: storage runtime restart failed"),
            }
        }
    }

    fn dispatch(&self, job: &Value, fault: &mut bool) -> Result<Value, String> {
        let backup = matches!(
            job["path"].as_str(),
            Some("dataShare/export" | "dataShare/preview" | "dataShare/commit")
        );
        let encode = perf::timer();
        let raw = job.to_string();
        perf::encode(encode, raw.len());
        // Background network/process waits must not keep a SQLite snapshot.
        // Multi-statement Git writes use native.js savepoints at the write site.
        let span = perf::Transaction(
            (self.host.kind == WorkerKind::Primary)
                .then(perf::timer)
                .flatten(),
        );
        // Only internal loop completions own their transaction. Releasing a
        // nested savepoint before the outer COMMIT used to advance JS state
        // and schedule another HTTP request even when the commit failed.
        let loop_completion = job["op"] == "resume" && job["loopCompletion"] == true;
        let tx = if self.host.kind != WorkerKind::Primary || loop_completion {
            None
        } else {
            Some(MeasuredTransaction(
                self.host.db.unchecked_transaction().map_err(|e| e.to_string())?,
            ))
        };
        // A backup temporarily holds JSON, ciphertext and decoded history at once.
        // Only the trusted storage VM processes this job, never request scripts.
        if backup {
            self.context
                .as_ref()
                .expect("active VM")
                .runtime()
                .set_memory_limit(1024 * 1024 * 1024);
        }
        let vm = perf::timer();
        let output = self.context.as_ref().expect("active VM").with(|ctx| {
            let run = || -> rquickjs::Result<String> {
                ctx.globals()
                    .get::<_, Function>("dispatch")?
                    .call::<_, Promise>((raw,))?
                    .finish::<String>()
            };
            run().catch(&ctx).map_err(|e| {
                // Under severe pressure even the JS error packet can fail.
                *fault = true;
                match &e {
                    rquickjs::CaughtError::Error(rquickjs::Error::Allocation) => {
                        "存储引擎内存不足".into()
                    }
                    rquickjs::CaughtError::Value(v) if v.is_null() || v.is_undefined() => {
                        "存储引擎异常，未收到错误详情".into()
                    }
                    _ => e.to_string(),
                }
            })
        });
        perf::vm(vm);
        if backup {
            restore_gc(self.context.as_ref().expect("active VM").runtime());
            self.context
                .as_ref()
                .expect("active VM")
                .runtime()
                .set_memory_limit(STORAGE_MEMORY);
        }
        self.host.clients.clear();
        self.host.keys.clear();
        let output = output?;
        let decode = perf::timer();
        let mut result: Value = serde_json::from_str(&output).map_err(|e| e.to_string())?;
        perf::decode(decode, output.len());
        drop(output);
        if let Some(packet) = result.as_object_mut() {
            *fault = packet.remove("runtimeFault").is_some();
        }
        if result["response"]["success"] == true {
            if let Some(tx) = tx {
                tx.commit().map_err(|e| e.to_string())?;
            }
            drop(span);
            // The JS import savepoint alone does not guarantee a committed change.
            if let Some(entries) = result["overwritten"].as_array() {
                self.context.as_ref().expect("active VM").with(|ctx| {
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
        Ok(Self {
            queue: Queue::start(
                dir.clone(),
                allow_import,
                user_key.clone(),
                WorkerKind::Primary,
            )?,
            redis_worker: user_key
                .clone()
                .map(|key| Arc::new(redis::Worker::new(dir.clone(), key))),
            git_pool: Arc::new(git_pool::Pool::new(dir, user_key)),
        })
    }

    pub async fn call(&self, mut input: Value) -> Result<Value, String> {
        if let Some(worker) = &self.redis_worker {
            if redis::handles(&input) {
                return worker.submit(input).await;
            }
        }
        // Repository registration changes also need ordering, even though
        // rename/delete don't require a Git executable or session.
        if input["gitReady"] == true
            || input["path"]
                .as_str()
                .is_some_and(|path| path.starts_with("git/"))
        {
            return self.git_pool.run(input, None).await;
        }
        // The trusted codec requests v3, then v2 if necessary. Release SQLite
        // before network I/O, including calls back to a local mock listener.
        let mut fetched = 0;
        loop {
            let Reply {
                packet: result,
                resume,
            } = self.queue.request(input, None, None, None).await?;
            let Some(doc) = result.get("fetchDoc") else {
                return Ok(result);
            };
            if fetched >= 2 {
                return Err("Swagger 地址发生变化".into());
            }
            let url = doc["url"].as_str().ok_or("缺少地址")?.to_owned();
            let auth = doc["auth"].as_str().unwrap_or("").to_owned();
            let mut response = portable::swagger(url.clone(), auth.clone()).await?;
            response["url"] = json!(url);
            response["auth"] = json!(auth);
            input = resume.ok_or("缺少 Swagger 请求上下文")?;
            if fetched == 0 {
                input["docs"] = Value::Array(Vec::with_capacity(2));
            }
            input["docs"]
                .as_array_mut()
                .ok_or("无效的 Swagger 请求上下文")?
                .push(response);
            fetched += 1;
        }
    }

    pub(crate) async fn call_git(
        &self,
        input: Value,
        session: crate::project_runner::git_environment::Session,
    ) -> Result<Value, String> {
        self.git_pool.run(input, Some(session)).await
    }
}

impl Queue {
    fn start(
        dir: PathBuf,
        allow_import: bool,
        user_key: Option<Key>,
        kind: WorkerKind,
    ) -> Result<Self, String> {
        let (tx, mut rx) = mpsc::channel::<Job>(32);
        let (ready, result) = std::sync::mpsc::sync_channel(1);
        let runtime = tokio::runtime::Handle::current();
        let weak = tx.downgrade();
        std::thread::Builder::new()
            .name(
                match kind {
                    WorkerKind::Git => "git-worker",
                    WorkerKind::Redis => "redis-worker",
                    WorkerKind::Primary => "app-store",
                }
                .into(),
            )
            .stack_size(WORKER_STACK)
            .spawn(move || {
                let _guard = runtime.enter();
                match Worker::new(&dir, weak, allow_import, user_key, kind) {
                    Ok(mut worker) => {
                        let _ = ready.send(Ok(()));
                        let mut window = perf::Window::default();
                        // Promise::finish stops at the route result. Continue the remaining
                        // background promises even when no browser is polling for progress.
                        loop {
                            let timeout = worker.parser_idle.map(|last| {
                                std::time::Duration::from_secs(15).saturating_sub(last.elapsed())
                            });
                            if timeout.is_some_and(|d| d.is_zero()) {
                                worker.release_parsers(false);
                                continue;
                            }
                            let job = match rx.try_recv() {
                                Ok(job) => job,
                                Err(mpsc::error::TryRecvError::Disconnected) => break,
                                Err(mpsc::error::TryRecvError::Empty) => {
                                    let busy = worker
                                        .context
                                        .as_ref()
                                        .is_some_and(|vm| vm.with(|ctx| ctx.execute_pending_job()));
                                    worker.host.clients.clear();
                                    worker.host.keys.clear();
                                    if busy {
                                        continue;
                                    }
                                    if let Some(delay) = timeout {
                                        match runtime.block_on(async {
                                            tokio::time::timeout(delay, rx.recv()).await
                                        }) {
                                            Ok(Some(job)) => job,
                                            Ok(None) => break,
                                            Err(_) => continue,
                                        }
                                    } else {
                                        let Some(job) = rx.blocking_recv() else { break };
                                        job
                                    }
                                }
                            };
                            if job.response.is_closed() {
                                continue;
                            }
                            let start = window.begin(job.queued, &job.input);
                            let result = match job.git {
                                Some(session) => {
                                    git::SESSION.sync_scope(session, || worker.call(&job.input))
                                }
                                None if job._redis_guard.is_some()
                                    || redis::primary(&job.input) =>
                                {
                                    redis::dispatch(&mut worker, &job.input)
                                }
                                None => worker.call(&job.input),
                            };
                            window.finish(start, rx.len(), || {
                                worker.context.as_ref().map_or(0, |vm| {
                                    vm.runtime().memory_usage().malloc_size as usize
                                })
                            });
                            let _ = job.response.send(result.map(|packet| Reply {
                                resume: packet.get("fetchDoc").map(|_| job.input),
                                packet,
                            }));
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
    async fn submit(
        &self,
        input: Value,
        git: Option<crate::project_runner::git_environment::Session>,
        guard: Option<git_pool::Lease>,
    ) -> Result<Value, String> {
        Ok(self.request(input, git, guard, None).await?.packet)
    }

    async fn request(
        &self,
        input: Value,
        git: Option<crate::project_runner::git_environment::Session>,
        guard: Option<git_pool::Lease>,
        redis_guard: Option<Queue>,
    ) -> Result<Reply, String> {
        let (response, rx) = oneshot::channel();
        self.0
            .send(Job {
                queued: perf::enqueue(),
                _git_guard: guard,
                _redis_guard: redis_guard,
                input,
                response,
                git,
            })
            .await
            .map_err(|_| "存储不可用")?;
        rx.await.map_err(|_| "存储不可用")?
    }
}

#[cfg(test)]
mod workspace_tests;

#[cfg(test)]
mod runtime_tests;
