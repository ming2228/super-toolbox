//! Full result exports use the original read-only SQL, never the paged preview.
use super::super::{query_watch::Watch, shares, HttpState};
use super::export_writer::{self, Format, Writer};
use super::*;
use axum::{
    body::Body,
    extract::{FromRequest, Request},
    response::{IntoResponse, Response},
    Json,
};
use sqlx::{mysql::MySqlRow, TypeInfo};
use std::{
    collections::VecDeque,
    fs::File,
    io::Seek,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        OnceLock,
    },
};
use tokio::{
    sync::oneshot,
    task::{spawn_blocking, JoinHandle},
};
use tokio_util::io::ReaderStream;

pub(super) mod processing;

const STOP_RETRY: Duration = Duration::from_secs(60);

// The queue limits each job. Share a second limit across simultaneous jobs.
static ENCODERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(6);

pub(super) type Jobs = Arc<Mutex<Registry>>;

#[derive(Default)]
pub(super) struct Registry {
    active: HashMap<String, Job>,
    // Cancel can overtake a remote POST during authorization. A marker
    // blocks late admission, but does not certify that a query was stopped.
    cancelled: VecDeque<(String, String, Instant)>,
    // Keep only a bounded receipt after the worker releases its session.
    // A missing ID alone is not evidence that a query stopped.
    receipts: VecDeque<(String, String, Vec<u8>, Instant)>,
}

impl Registry {
    fn prevent_late_start(&mut self, connection: &str, key: &str) {
        if key.len() != 32 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            return;
        }
        self.cancelled.retain(|(conn, k, _)| conn != connection || k != key);
        if self.cancelled.len() >= 4096 {
            self.cancelled.pop_front();
        }
        self.cancelled.push_back((connection.to_owned(), key.to_owned(), Instant::now()));
    }

    fn release(&mut self, key: &str) {
        if let Some(job) = self.active.remove(key) {
            if self.receipts.len() >= 512 { self.receipts.pop_front(); }
            self.receipts.push_back((key.to_owned(), job.connection, job.fingerprint, Instant::now()));
        }
    }

    pub(super) fn prune(&mut self) {
        self.cancelled.retain(|(_, _, at)| at.elapsed() < Duration::from_secs(300));
        self.receipts.retain(|(_, _, _, at)| at.elapsed() < Duration::from_secs(600));
        self.active.retain(|_, job| job.result.is_none() || job.is_recent());
    }

    pub(super) fn clear(&mut self, id: Option<&str>) {
        self.active.retain(|_, job| id.is_some_and(|v| v != job.connection));
        self.receipts.retain(|(_, conn, _, _)| id.is_some_and(|v| v != conn));
    }
}
#[derive(Default)]
struct Stats {
    stopping_read: AtomicBool,
    rows: AtomicUsize,
    read_rows: AtomicUsize,
    filtered_rows: AtomicUsize,
    filter_errors: AtomicUsize,
    transform_errors: AtomicUsize,
    total: OnceLock<u64>,
    sql: OnceLock<String>,
}

fn disconnected(error: &sqlx::Error) -> bool {
    matches!(error, sqlx::Error::Io(_) | sqlx::Error::Tls(_) | sqlx::Error::Protocol(_))
}

#[test]
fn export_transport_failure_is_not_completion() {
    for kind in [std::io::ErrorKind::UnexpectedEof, std::io::ErrorKind::ConnectionReset] {
        let error: Error = sqlx::Error::Io(kind.into()).into();
        assert!(error.downcast_ref::<sqlx::Error>().is_some_and(disconnected));
    }
    assert!(disconnected(&sqlx::Error::Protocol("truncated packet".into())));
    assert!(!disconnected(&sqlx::Error::RowNotFound));
}

impl Stats {
    async fn count(&self, conn: &mut MySqlConnection, source: &str, params: &[String], control: &jobs::Job) -> Result<(), Error> {
        // Keep trailing line comments inside the derived table. Some otherwise valid
        // SELECTs (e.g. duplicate column names) cannot be used there. Counting is optional.
        let sql = format!(
            "SELECT /*+ MAX_EXECUTION_TIME(5000) */ CAST(COUNT(*) AS UNSIGNED) FROM (\n{source}\n) AS export_rows"
        );
        let sql = jobs::statement(Some(control), &sql);
        let mut count = sqlx::query_scalar::<_, u64>(&sql).persistent(false);
        for value in params {
            count = count.bind(value);
        }
        match count.fetch_one(conn).await {
            Ok(total) => { let _ = self.total.set(total); }
            Err(error) if disconnected(&error) => return Err(error.into()),
            Err(_) => {}
        }
        Ok(())
    }
}

pub(super) struct Job {
    pub(super) connection: String,
    fingerprint: Vec<u8>,
    started: Instant,
    last: Instant,
    cancel_requested: Option<Instant>,
    stats: Arc<Stats>,
    client: Option<Arc<processing::Client>>,
    // Dropping a job also cancels it on expiry or vault lock.
    stop: Option<oneshot::Sender<()>>,
    control: Arc<jobs::Job>,
    finished: tokio::sync::watch::Receiver<bool>,
    watch: Option<Watch>,
    result: Option<(Duration, Result<File, String>)>,
}
impl Job {
    fn is_recent(&self) -> bool {
        let active = self.client.is_some() && self.result.is_none();
        self.last.elapsed() < Duration::from_secs(if active { 90 } else { 600 })
    }
    fn progress(&self, include_sql: bool) -> Value {
        let (status, elapsed, message) = match &self.result {
            Some((time, Ok(_))) => ("done", *time, None),
            Some((time, Err(e))) => ("failed", *time, Some(e)),
            None => ("running", self.started.elapsed(), None),
        };
        let rows = self.stats.rows.load(Ordering::Relaxed);
        // Under autocommit the count and the export can see different snapshots.
        let total = if matches!(self.result, Some((_, Ok(_)))) {
            Some(rows as u64)
        } else {
            self.stats
                .total
                .get()
                .copied()
                .filter(|n| *n >= rows as u64)
        };
        let mut progress = json!({"status":status,"rows":rows,"totalRows":total,
            "readRows": self.stats.read_rows.load(Ordering::Relaxed).max(rows),
            "filteredRows": self.stats.filtered_rows.load(Ordering::Relaxed),
            "filterErrors": self.stats.filter_errors.load(Ordering::Relaxed),
            "transformErrors": self.stats.transform_errors.load(Ordering::Relaxed),
            "elapsedMs":elapsed.as_millis(),"message":message});
        if let Some(sql) = self.stats.sql.get().filter(|_| include_sql) {
            progress["sql"] = json!(sql);
        }
        if self.result.is_none() && self.stats.stopping_read.load(Ordering::Relaxed) {
            progress["stopWarning"] = json!("尚未确认剩余查询已停止，服务端将在 60 秒后重试。取消导出会放弃文件。");
        }
        progress
    }
}

#[derive(Clone, Copy)]
struct Options {
    format: Format,
    threads: usize,
    limit: Option<u64>,
    output_limit: Option<u64>,
}
impl Options {
    fn parse(body: &Value) -> Result<Self, Error> {
        let format = match body["format"].as_str().unwrap_or("xlsx") {
            "xlsx" => Format::Xlsx,
            "csv" => Format::Csv,
            "json" => Format::Json,
            _ => return Err("导出格式无效".into()),
        };
        let threads = match body.get("threads") {
            None => 6,
            Some(n) => n
                .as_u64()
                .filter(|n| (1..=6).contains(n))
                .ok_or("最大线程数应为 1 到 6")? as usize,
        };
        let parse_limit = |value: &Value| match value {
            Value::Null => Ok(None),
            n => n.as_u64()
                .filter(|n| (1..=9_007_199_254_740_991).contains(n))
                .map(Some)
                .ok_or("导出行数应为正整数"),
        };
        let limit = parse_limit(&body["limit"])?;
        let output_limit = parse_limit(&body["outputLimit"])?;
        if output_limit.is_some() && (limit.is_some() || !body["processing"].is_null() || body["source"] != "query") {
            return Err("独立导出上限仅适用于未配置字段的原始查询".into());
        }
        Ok(Self {
            format,
            threads,
            limit,
            output_limit,
        })
    }
}

async fn stop_job(registry: &Jobs, key: &str, control: &Arc<jobs::Job>) -> Result<(), Error> {
    {
        let mut jobs = registry.lock().unwrap();
        if let Some(job) = jobs.active.get_mut(key).filter(|job| Arc::ptr_eq(&job.control, control)) {
            // An explicit cancel is independent of the last successful poll or
            // socket. Even a lost HTTP response must leave a retry deadline.
            job.cancel_requested.get_or_insert_with(Instant::now);
        }
    }
    // A failed control connection must not evict the job or block on a
    // transactional reader. Another attempt can target this same session.
    control.stop_export().await
        .map_err(|e| format!("无法确认 MySQL 已停止查询，请重试，{e}"))?;
    let mut finished = {
        let mut jobs = registry.lock().unwrap();
        let Some(job) = jobs.active.get_mut(key) else {
            return if jobs.receipts.iter().any(|(id, ..)| id == key) { Ok(()) }
                else { Err("导出任务已失效，无法确认停止".into()) };
        };
        if !Arc::ptr_eq(&job.control, control) { return Err("导出任务已变更".into()); }
        job.stop.take();
        job.client.take();
        job.finished.clone()
    };
    finished.wait_for(|done| *done).await.map_err(|_| "无法确认导出已停止")?;
    let mut jobs = registry.lock().unwrap();
    if jobs.active.get(key).is_some_and(|j| Arc::ptr_eq(&j.control, control)) {
        jobs.release(key);
    }
    Ok(())
}

pub(in crate::http) async fn handle(
    state: &HttpState,
    access: shares::Access,
    path: &str,
    id: &str,
    op: &str,
    req: Request,
    retain_queries: bool,
    web_destination: Option<crate::AppDownloads>,
) -> Result<Response, Error> {
    if id.is_empty()
        || !req
            .headers()
            .get("x-super-toolbox-database")
            .is_some_and(|v| v == "1")
    {
        return Err("请求来源未授权".into());
    }
    let remote_id = req.headers().get("x-super-toolbox-export-id")
        .and_then(|v| v.to_str().ok())
        .filter(|v| retain_queries && !state.desktop && v.len() == 32 && v.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_owned);
    let Json(mut body) = Json::<Value>::from_request(req, &()).await?;
    let shares = access.resolve(path, "POST", &body).await?;
    // Never forward submitted result data to the credentials worker.
    let auth_body = if op == "export" { &body } else { &Value::Null };
    // Recheck access and connection settings on every poll and download.
    let mut packet = state
        .store
        .call(json!({"op":"credentials","area":"databaseManager","id":id,
        "action":op,"shares":shares,"body":auth_body,"headers":{"x-super-toolbox-database":"1"}}))
        .await?;
    if packet["response"]["code"] != 200 {
        return Ok(Json(packet["response"].take()).into_response());
    }
    let mut cfg = packet["response"]["result"].take();
    let statements = cfg.as_object_mut().ok_or("连接无效")?.remove("statements");
    let fingerprint = ring::digest::digest(&ring::digest::SHA256, &serde_json::to_vec(&cfg)?)
        .as_ref()
        .to_vec();
    if op == "export" {
        let key = state
            .sessions
            .start_export(id, cfg, fingerprint, body, statements, retain_queries, remote_id)?;
        return Ok(crate::ok(json!({"jobId":key,"retained":retain_queries,
            "localSave":state.desktop || web_destination.is_some(),"submitNext":true})).into_response());
    }
    let (key, action) = op
        .strip_prefix("export/")
        .and_then(|v| v.split_once('/'))
        .ok_or("导出操作无效")?;
    let authorized = |job: &Job| job.connection == id && job.fingerprint == fingerprint;
    if matches!(action, "next" | "submit") {
        let client = {
            let mut jobs = state.sessions.2.lock().unwrap();
            let job = jobs.active
                .get_mut(key)
                .filter(|j| authorized(j))
                .ok_or("导出任务已失效")?;
            job.last = Instant::now();
            if job.result.is_some() {
                return Ok(crate::ok(json!({"done":true})).into_response());
            }
            job.client.clone().ok_or("该导出不需要客户端处理")?
        };
        let result = if action == "next" {
            let next = body["id"].as_u64().ok_or("缺少有效的导出批次序号")?;
            // A serial worker can acknowledge the previous batch in the same
            // round trip. Both operations already tolerate a lost HTTP reply.
            if let Some(submit) = body.get_mut("submit") {
                if submit["id"].as_u64().and_then(|v| v.checked_add(1)) != Some(next) {
                    return Err("导出批次序号不匹配".into());
                }
                let result = client.submit(submit.take())?;
                if result["done"] == true { return Ok(crate::ok(result).into_response()); }
            }
            client.next(next).await?
        } else {
            client.submit(body)?
        };
        return Ok(crate::ok(result).into_response());
    }
    if action == "cancel" {
        let control = {
            let mut jobs = state.sessions.2.lock().unwrap();
            let Some(job) = jobs.active.get_mut(key) else {
                if jobs.receipts.iter().any(|(k, conn, fp, _)| k == key && conn == id && *fp == fingerprint) {
                    return Ok(crate::ok(Value::Null).into_response());
                }
                jobs.prevent_late_start(id, key);
                return Ok(crate::error(410, "导出任务已失效，无法确认停止，请核对数据库执行情况").into_response());
            };
            if !authorized(job) { return Err("导出任务已失效".into()); }
            job.last = Instant::now();
            job.control.clone()
        };
        stop_job(&state.sessions.2, key, &control).await?;
        return Ok(crate::ok(Value::Null).into_response());
    }
    let file = {
        let mut jobs = state.sessions.2.lock().unwrap();
        let job = jobs.active
            .get_mut(key)
            .filter(|j| authorized(j))
            .ok_or("导出任务已失效")?;
        job.last = Instant::now();
        if action == "progress" {
            let mut progress = job.progress(body["omitSql"] != true);
            if let Some(watch) = &job.watch {
                if body["attach"] == true {
                    progress["ticket"] = json!(watch.issue());
                } else if watch.stale() {
                    progress["reconnect"] = json!(true);
                }
            }
            return Ok(crate::ok(progress).into_response());
        }
        if action != "download" { return Err("导出操作无效".into()); }
        let (_, file) = job.result.take().ok_or("文件尚未生成")?;
        jobs.release(key);
        file?
    };
    if let Some(filename) = body.get("localFile") {
        let name = filename.as_str().ok_or("缺少文件名")?.to_owned();
        let desktop = state.desktop;
        let exports = if desktop { state.exports.clone() } else { web_destination.ok_or("仅限本机数据库导出")? };
        let record = spawn_blocking(move || exports.save_export(file, &name, desktop)).await??;
        return Ok(crate::ok(record).into_response());
    }
    let size = file.metadata()?.len();
    let stream = ReaderStream::new(tokio::fs::File::from_std(file));
    Ok(Response::builder()
        .header("content-type", "application/octet-stream")
        .header("content-length", size)
        .header("cache-control", "no-store")
        .body(Body::from_stream(stream))?)
}

impl Workbench {
    fn start_export(
        &self,
        id: &str,
        cfg: Value,
        fingerprint: Vec<u8>,
        body: Value,
        statements: Option<Value>,
        retain_queries: bool,
        remote_id: Option<String>,
    ) -> Result<String, Error> {
        let options = Options::parse(&body)?;
        let (processing, client) = processing::create(&body, options)?;
        let sid = body["session"]
            .as_str()
            .filter(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or("无效会话")?;
        let slot = self
            .0
            .lock()
            .unwrap()
            .get(&(id.to_owned(), sid.to_owned()))
            .cloned();
        let mut guard = slot
            .map(|s| s.try_lock_owned())
            .transpose()
            .map_err(|_| "该会话正在执行操作")?;
        let current = guard.as_deref().and_then(Option::as_ref);
        if current.is_some_and(|s| s.fingerprint != fingerprint) {
            return Err("连接设置已变更，请重新打开会话".into());
        }
        let source = Source::verify(&body, statements, &fingerprint, sid, current)?;
        if cfg["settings"]["transaction"] == "manual" && current.is_none() {
            return Err("事务会话已过期，请重新查询".into());
        }
        if !current.is_some_and(|s| s.pinned || s.pending || source.session_bound()) {
            guard = None;
        }
        let key = remote_id.unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string());
        let stats = Arc::new(Stats::default());
        let watch = (!retain_queries).then(Watch::default);
        let (stop, mut cancelled) = oneshot::channel();
        let (finished_tx, finished) = tokio::sync::watch::channel(false);
        let control = Arc::new(jobs::Job::new());
        let now = Instant::now();
        {
            let mut jobs = self.2.lock().unwrap();
            // Keep the marker for retries. Admission shares the cancellation lock.
            if jobs.cancelled.iter().any(|(conn, k, _)| conn == id && k == &key) {
                return Err("导出已取消".into());
            }
            if jobs.active.contains_key(&key) || jobs.receipts.iter().any(|(k, ..)| *k == key) {
                return Err("导出任务已存在".into());
            }
            if jobs.active.len() >= 8 {
                return Err("导出任务过多，请稍后重试".into());
            }
            jobs.active.insert(
                key.clone(),
                Job {
                    connection: id.to_owned(),
                    fingerprint: fingerprint.clone(),
                    started: now,
                    last: now,
                    cancel_requested: None,
                    stats: stats.clone(),
                    client,
                    watch: watch.clone(),
                    stop: Some(stop),
                    control: control.clone(),
                    finished,
                    result: None,
                },
            );
        }
        let jobs = Arc::downgrade(&self.2);
        {
            let jobs = jobs.clone();
            let key = key.clone();
            let owner = Arc::downgrade(&control);
            tokio::spawn(async move {
                let mut delay = Duration::from_millis(500);
                loop {
                    tokio::time::sleep(delay).await;
                    let Some(jobs) = jobs.upgrade() else { break };
                    let Some(control) = owner.upgrade() else { break };
                    {
                        let registry = jobs.lock().unwrap();
                        let Some(job) = registry.active.get(&key) else { break };
                        if !Arc::ptr_eq(&job.control, &control) || job.result.is_some() { break; }
                        let retry_due = job.cancel_requested.is_some_and(|at| at.elapsed() >= STOP_RETRY);
                        if !retry_due && job.is_recent() && !watch.as_ref().is_some_and(Watch::expired) { continue; }
                    }
                    // Never remove the only retry handle merely because the
                    // browser closed its socket. Keep manual retry available.
                    if stop_job(&jobs, &key, &control).await.is_ok() { break; }
                    delay = STOP_RETRY;
                }
                if let Some(watch) = watch { watch.retire(); }
            });
        }
        let job_id = key.clone();
        tokio::spawn(async move {
            let pinned = guard.is_some();
            let result: Result<File, Error> = async {
                let mut dedicated;
                let s = if let Some(s) = guard.as_deref_mut().and_then(Option::as_mut) {
                    s
                } else {
                    dedicated = tokio::select! {
                        biased;
                        _ = &mut cancelled => return Err("已取消".into()),
                        s = Session::open(&cfg, fingerprint, false) => s?,
                    };
                    &mut dedicated
                };
                let work = async {
                    source.run(s, &cfg, options, stats.clone(), processing, &control, pinned)
                        .await
                        .inspect_err(|error| {
                            if error.downcast_ref::<sqlx::Error>().is_some_and(disconnected) {
                                control.export_reader_lost();
                            }
                        })
                };
                tokio::pin!(work);
                tokio::select! {
                    biased;
                    _ = &mut cancelled => {
                        // Keep the original session locked while KILL is in flight.
                        // Poll the reader too, so a full result socket cannot stall KILL.
                        // Clearing the registry (e.g. vault lock) removes the
                        // watchdog too. Keep retrying until KILL or reader EOF.
                        let kill = control.retry_export_stop(STOP_RETRY);
                        tokio::pin!(kill);
                        tokio::select! {
                            biased;
                            _ = &mut kill => {
                                if pinned { let _ = work.await; }
                            }
                            _ = &mut work => {}
                        };
                        Err("已取消".into())
                    }
                    result = &mut work => result,
                }
            }.await;
            // A transport failure is not EOF. Keep the target and registration
            // until a successful KILL or a read-only check confirms inactivity.
            if control.export_disconnected() {
                if let Some(slot) = guard.as_deref_mut() {
                    slot.take();
                }
                stats.stopping_read.store(true, Ordering::Relaxed);
                control.retry_export_stop(STOP_RETRY).await;
            }
            control.end().await;
            if let Some(s) = guard.as_deref_mut().and_then(Option::as_mut) {
                s.last = Instant::now();
            }
            drop(guard);
            if let Some(jobs) = jobs.upgrade() {
                let mut registry = jobs.lock().unwrap();
                if let Some(job) = registry.active.get_mut(&job_id)
                    .filter(|job| Arc::ptr_eq(&job.control, &control)) {
                    job.client = None;
                    if let Some(watch) = job.watch.take() { watch.retire(); }
                    job.result = Some((now.elapsed(), result.map_err(|e| e.to_string())));
                    if job.stop.is_none() || job.cancel_requested.is_some() { registry.release(&job_id); }
                }
            }
            finished_tx.send_replace(true);
        });
        Ok(key)
    }
}

// A local limit ends the export, not necessarily the SELECT. Keep the
// registration and connection until KILL succeeds or the stream ends.
// Read and discard in parallel with retries so a full socket cannot block
// termination. Transaction sessions always need a fully drained stream.
async fn stop_remaining(
    stream: &mut futures_util::stream::BoxStream<'_, Result<MySqlRow, sqlx::Error>>,
    control: &jobs::Job,
    stats: &Stats,
    pinned: bool,
) -> Result<(), Error> {
    let mut confirmed = control.stop_export().await.is_ok();
    stats.stopping_read.store(!confirmed, Ordering::Relaxed);
    let mut retry = tokio::time::Instant::now() + STOP_RETRY;
    let result = loop {
        if confirmed && !pinned { break Ok(()); }
        tokio::select! {
            biased;
            _ = tokio::time::sleep_until(retry), if !confirmed => {
                confirmed = control.stop_export().await.is_ok();
                retry = tokio::time::Instant::now() + STOP_RETRY;
            }
            row = stream.try_next() => match row {
                Ok(Some(_)) => continue,
                Ok(None) => break Ok(()),
                // The control response can be lost after the server acted.
                Err(sqlx::Error::Database(e)) if e.code().as_deref() == Some("70100") => break Ok(()),
                Err(e) => break Err(e.into()),
            }
        }
    };
    stats.stopping_read.store(false, Ordering::Relaxed);
    result
}

enum Source {
    Query {
        batch: String,
        context: replay::Context,
        statement: Value,
    },
    Table(HashMap<String, String>, Value),
}
impl Source {
    fn verify(
        body: &Value,
        mut statements: Option<Value>,
        fingerprint: &[u8],
        sid: &str,
        current: Option<&Session>,
    ) -> Result<Self, Error> {
        match body["source"].as_str() {
            Some("query") => {
                let statement = statements
                    .as_mut()
                    .and_then(Value::as_array_mut)
                    .filter(|v| v.len() == 1)
                    .map(|v| v.remove(0))
                    .filter(|s| s["replayable"] == true && s["originalSql"].is_string())
                    .ok_or("仅能导出原始只读查询")?;
                let batch = body["batchId"].as_str().ok_or("缺少查询批次")?;
                let index = body["index"].as_u64().ok_or("缺少结果序号")? as usize;
                let context =
                    replay::Binding(fingerprint, sid, batch, index, &statement["originalSql"])
                        .verify(body["replayToken"].as_str().ok_or("缺少查询凭证")?)?;
                if !context.allows(current, batch) {
                    return Err("会话已变更，请重新执行".into());
                }
                Ok(Self::Query {
                    batch: batch.to_owned(),
                    context,
                    statement,
                })
            }
            Some("table") => {
                let mut q = HashMap::new();
                for k in ["database", "table"] {
                    let value = body[k].as_str().ok_or("缺少库表信息")?;
                    ident(value)?;
                    q.insert(k.to_owned(), value.to_owned());
                }
                if !body["filter"].is_null() || !body["filterColumn"].is_null() {
                    let col = body["filterColumn"].as_str().ok_or("筛选字段无效")?;
                    ident(col)?;
                    let value = body["filter"]
                        .as_str()
                        .filter(|s| s.chars().count() <= 1000)
                        .ok_or("筛选值无效")?;
                    q.insert("filterColumn".into(), col.to_owned());
                    q.insert("filter".into(), value.to_owned());
                }
                let filter = match body.get("where") {
                    Some(group) => json!({"where":group}),
                    None => Value::Null,
                };
                Ok(Self::Table(q, filter))
            }
            _ => Err("导出来源无效".into()),
        }
    }
    fn session_bound(&self) -> bool {
        matches!(self,Self::Query{context,..} if context.session_bound())
    }

    async fn run(
        self,
        s: &mut Session,
        cfg: &Value,
        options: Options,
        stats: Arc<Stats>,
        mut processing: Option<processing::Processor>,
        control: &jobs::Job,
        pinned: bool,
    ) -> Result<File, Error> {
        let mut output = Pipeline::new(options, &stats.rows);
        let mut columns = Vec::new();
        let mut types = Vec::new();
        let mut binary = Vec::new();
        control.begin(&mut s.conn, cfg).await?;
        let (sql, table_count, params) = match self {
            Self::Query {
                batch,
                context,
                mut statement,
            } => {
                context.restore(s, &batch, &mut statement).await?;
                // Only the tokenizer can insert a limit before trailing comments. A user LIMIT is never replaced.
                let sql = statement["exportSql"]
                    .as_str()
                    .or_else(|| statement["originalSql"].as_str())
                    .ok_or("缺少查询")?
                    .to_owned();
                (sql, None, Vec::<String>::new())
            }
            Self::Table(q, filter) => {
                let mut plan = mysql::run(&mut s.conn, cfg, "export", &q, &filter).await?;
                let mut text = plan["sql"].as_str().ok_or("缺少表查询")?.to_owned();
                let mut count = plan["countSource"]
                    .as_str()
                    .ok_or("缺少表统计查询")?
                    .to_owned();
                if let Some(n) = options.limit {
                    let limit = format!(" LIMIT {n}");
                    text.push_str(&limit);
                    count.push_str(&limit);
                }
                columns = serde_json::from_value(plan["columns"].take())?;
                types = serde_json::from_value(plan["types"].take())?;
                binary = serde_json::from_value(plan["binary"].take())?;
                (text, Some(count), serde_json::from_value(plan["params"].take())?)
            }
        };
        let sql = stats.sql.get_or_init(|| sql).as_str();
        if control.stopped() {
            return Err("已取消".into());
        }
        // Only verified, replayable SELECTs or the server-generated table plan reach here.
        stats
            .count(
                &mut s.conn,
                table_count.as_deref().unwrap_or(sql),
                &params,
                control,
            )
            .await?;
        if control.stopped() {
            return Err("已取消".into());
        }
        let tagged = jobs::statement(Some(control), sql);
        let sql = tagged.as_ref();
        let mut stream = if table_count.is_some() {
            let mut query = sqlx::query(sql).persistent(false);
            for value in params {
                query = query.bind(value);
            }
            query.fetch(&mut s.conn)
        } else {
            (&mut s.conn).fetch(sql)
        };
        let limit_hit = processing.as_ref().and_then(processing::Processor::limit_signal);
        loop {
            // The client can fill its quota while MySQL is computing the next
            // row. Wake the reader without waiting for another full page.
            let row = if let Some(signal) = &limit_hit {
                tokio::select! {
                    biased;
                    _ = signal.notified() => {
                        processing.as_mut().unwrap().discard_unissued();
                        stop_remaining(&mut stream, control, &stats, pinned).await?;
                        break;
                    }
                    row = stream.try_next() => row?,
                }
            } else {
                stream.try_next().await?
            };
            let Some(row) = row else { break };
            if control.stopped() {
                // A buffered row does not confirm a failed KILL. Keep both
                // dedicated and pinned readers registered for stop_job retries.
                // A confirmed cancellation can still drop a dedicated reader
                // through the outer cancellation select.
                while stream.try_next().await?.is_some() {}
                return Err("已取消".into());
            }
            if columns.is_empty() {
                columns = row.columns().iter().map(|c| c.name().to_owned()).collect();
                types = row
                    .columns()
                    .iter()
                    .map(|c| query_data_type(c.type_info().name()))
                    .collect();
                binary = row
                    .columns()
                    .iter()
                    .map(|c| {
                        matches!(
                            c.type_info().name(),
                            "BLOB"
                                | "MEDIUMBLOB"
                                | "LONGBLOB"
                                | "TINYBLOB"
                                | "VARBINARY"
                                | "BINARY"
                                | "GEOMETRY"
                                | "BIT"
                        )
                    })
                    .collect();
            }
            if let Some(proc) = processing.as_mut() {
                let result = proc
                    .push(&mut output, &stats, row, &binary, &columns, &types)
                    .await;
                if !matches!(result, Ok(false)) {
                    // A local/filtered limit can finish before the server SELECT.
                    // Explicit SQL LIMITs already bound the read on the server.
                    if options.limit.is_none() || result.is_err() {
                        stop_remaining(&mut stream, control, &stats, pinned).await?;
                    } else if pinned {
                        while stream.try_next().await?.is_some() {}
                    }
                    result?;
                    break;
                }
            } else {
                output.push(row, &binary, &columns).await?;
                // Count both encoded rows and the pending page, even before its first flush.
                if options.output_limit == Some((output.sent + output.page.len()) as u64) {
                    stop_remaining(&mut stream, control, &stats, pinned).await?;
                    break;
                }
            }
        }
        drop(stream);
        if columns.is_empty() {
            if control.stopped() {
                return Err("已取消".into());
            }
            let description = (&mut s.conn).describe(sql).await?;
            columns = description.columns().iter().map(|c| c.name().to_owned()).collect();
            types = description.columns().iter().map(|c| query_data_type(c.type_info().name())).collect();
        }
        control.end().await;
        if let Some(proc) = processing {
            proc.finish(output, &stats, &columns, &types).await
        } else {
            output.finish(&columns).await
        }
    }
}

type Page = Vec<Vec<Option<String>>>;
type Encoded = (usize, JoinHandle<Result<Vec<u8>, String>>);
struct Pipeline<'a> {
    options: Options,
    read: &'a AtomicUsize,
    writer: Option<Writer>,
    json_keys: Arc<[String]>,
    pending: VecDeque<Encoded>,
    page: Page,
    bytes: usize,
    sent: usize,
}
impl<'a> Pipeline<'a> {
    fn new(options: Options, read: &'a AtomicUsize) -> Self {
        Self {
            options,
            read,
            writer: None,
            json_keys: Arc::default(),
            pending: VecDeque::new(),
            page: Vec::new(),
            bytes: 0,
            sent: 0,
        }
    }
    async fn push(
        &mut self,
        row: MySqlRow,
        binary: &[bool],
        columns: &[String],
    ) -> Result<(), Error> {
        self.page.push(Self::cells(row, binary, &mut self.bytes)?);
        // Report reads immediately, even when the first encoding batch isn't full yet.
        self.read
            .store(self.sent + self.page.len(), Ordering::Relaxed);
        // Bound memory on wide rows, and never split one encoded batch across work sheets.
        if self.page.len() >= 5000
            || self.bytes >= 2 * 1024 * 1024
            || (self.options.format == Format::Xlsx
                && (self.sent + self.page.len()) % export_writer::SHEET_ROWS == 0)
        {
            self.queue(columns).await?;
        }
        Ok(())
    }
    fn cells(
        row: MySqlRow,
        binary: &[bool],
        size: &mut usize,
    ) -> Result<Vec<Option<String>>, Error> {
        if row.len() != binary.len() {
            return Err("结果列已变化，请重新查询".into());
        }
        let mut cells = Vec::with_capacity(row.len());
        for (i, bin) in binary.iter().enumerate() {
            let raw = row.try_get_unchecked::<Option<Vec<u8>>, _>(i)?;
            let text = raw.map(|bytes| {
                if !bin {
                    match String::from_utf8(bytes) {
                        Ok(text) => text,
                        Err(err) => hex(err.as_bytes()),
                    }
                } else {
                    hex(&bytes)
                }
            });
            *size += 24 + text.as_ref().map_or(0, String::len);
            cells.push(text);
        }
        Ok(cells)
    }
    async fn queue(&mut self, columns: &[String]) -> Result<(), Error> {
        let format = self.options.format;
        if self.writer.is_none() {
            let names = if format == Format::Json {
                self.json_keys = export_writer::json_keys(columns).into();
                Vec::new()
            } else {
                columns.to_owned()
            };
            self.writer = Some(
                spawn_blocking(move || {
                    Writer::new(
                        tempfile::tempfile().map_err(|e| e.to_string())?,
                        format,
                        names,
                    )
                })
                .await??,
            );
        }
        if self.page.is_empty() {
            return Ok(());
        }
        let page = std::mem::take(&mut self.page);
        self.bytes = 0;
        self.encode(page.len(), move |first, keys| {
            export_writer::encode(format, keys, first, page)
        })
        .await
    }
    async fn encode(
        &mut self,
        count: usize,
        encode: impl FnOnce(usize, &[String]) -> Result<Vec<u8>, String> + Send + 'static,
    ) -> Result<(), Error> {
        let first = self.sent;
        let keys = self.json_keys.clone();
        self.sent += count;
        let permit = ENCODERS.acquire().await?;
        self.pending.push_back((
            count,
            spawn_blocking(move || {
                let _permit = permit;
                encode(first, &keys)
            }),
        ));
        if self.pending.len() >= self.options.threads
            || self
                .pending
                .front()
                .is_some_and(|(_, handle)| handle.is_finished())
        {
            self.write_next().await?;
        }
        Ok(())
    }
    async fn write_next(&mut self) -> Result<(), Error> {
        let (n, handle) = self.pending.pop_front().ok_or("没有待写数据")?;
        let bytes = handle.await??;
        let mut writer = self.writer.take().ok_or("文件未创建")?;
        self.writer = Some(
            spawn_blocking(move || {
                writer.append(&bytes, n)?;
                Ok::<_, String>(writer)
            })
            .await??,
        );
        Ok(())
    }
    async fn finish(mut self, columns: &[String]) -> Result<File, Error> {
        self.queue(columns).await?;
        while !self.pending.is_empty() {
            self.write_next().await?;
        }
        let writer = self.writer.take().ok_or("文件未创建")?;
        spawn_blocking(move || {
            let mut file = writer.finish()?;
            file.rewind()?;
            Ok(file)
        })
        .await?
    }
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut text = String::with_capacity(bytes.len() * 2 + 2);
    text.push_str("0x");
    for b in bytes {
        write!(&mut text, "{b:02X}").unwrap();
    }
    text
}
