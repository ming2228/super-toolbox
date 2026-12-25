//! Full result exports use the original read-only SQL, never the paged preview.
use super::super::{shares, HttpState};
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
        atomic::{AtomicUsize, Ordering},
        OnceLock,
    },
};
use tokio::{
    sync::oneshot,
    task::{spawn_blocking, JoinHandle},
};
use tokio_util::io::ReaderStream;

// The queue limits each job. Share a second limit across simultaneous jobs.
static ENCODERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(6);

pub(super) type Jobs = Arc<Mutex<HashMap<String, Job>>>;
#[derive(Default)]
struct Stats {
    rows: AtomicUsize,
    total: OnceLock<u64>,
    sql: OnceLock<String>,
}

impl Stats {
    async fn count(&self, conn: &mut MySqlConnection, source: &str, filter: Option<&str>) {
        // Keep trailing line comments inside the derived table. Some otherwise valid
        // SELECTs (e.g. duplicate column names) cannot be used there. Counting is optional.
        let sql = format!(
            "SELECT /*+ MAX_EXECUTION_TIME(5000) */ CAST(COUNT(*) AS UNSIGNED) FROM (\n{source}\n) AS export_rows"
        );
        let mut count = sqlx::query_scalar::<_, u64>(&sql).persistent(false);
        if let Some(value) = filter {
            count = count.bind(value);
        }
        if let Ok(total) = count.fetch_one(conn).await {
            let _ = self.total.set(total);
        }
    }
}

pub(super) struct Job {
    pub(super) connection: String,
    fingerprint: Vec<u8>,
    started: Instant,
    last: Instant,
    stats: Arc<Stats>,
    // Dropping a job also cancels it on expiry or vault lock.
    _stop: oneshot::Sender<()>,
    finished: oneshot::Receiver<()>,
    result: Option<(Duration, Result<File, String>)>,
}
impl Job {
    pub(super) fn is_recent(&self) -> bool {
        self.last.elapsed() < Duration::from_secs(600)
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
            "elapsedMs":elapsed.as_millis(),"message":message});
        if let Some(sql) = self.stats.sql.get().filter(|_| include_sql) {
            progress["sql"] = json!(sql);
        }
        progress
    }
}

#[derive(Clone, Copy)]
struct Options {
    format: Format,
    threads: usize,
    limit: Option<u64>,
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
                .ok_or("导出线程数应为 1 到 6")? as usize,
        };
        let limit = match &body["limit"] {
            Value::Null => None,
            n => Some(
                n.as_u64()
                    .filter(|n| (1..=9_007_199_254_740_991).contains(n))
                    .ok_or("导出行数应为正整数")?,
            ),
        };
        Ok(Self {
            format,
            threads,
            limit,
        })
    }
}

pub(in crate::http) async fn handle(
    state: &HttpState,
    access: shares::Access,
    path: &str,
    id: &str,
    op: &str,
    req: Request,
) -> Result<Response, Error> {
    if id.is_empty()
        || !req
            .headers()
            .get("x-node-tools-database")
            .is_some_and(|v| v == "1")
    {
        return Err("请求来源未授权".into());
    }
    let Json(body) = Json::<Value>::from_request(req, &()).await?;
    let shares = access.resolve(path, "POST", &body).await?;
    // Recheck access and connection settings on every poll and download.
    let mut packet = state
        .store
        .call(json!({"op":"credentials","area":"databaseManager","id":id,
        "action":op,"shares":shares,"body":body,"headers":{"x-node-tools-database":"1"}}))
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
            .start_export(id, cfg, fingerprint, body, statements)?;
        return Ok(crate::ok(json!({"jobId":key})).into_response());
    }
    let (key, action) = op
        .strip_prefix("export/")
        .and_then(|v| v.split_once('/'))
        .ok_or("导出操作无效")?;
    let authorized = |job: &Job| job.connection == id && job.fingerprint == fingerprint;
    if action == "cancel" {
        let removed = {
            let mut jobs = state.sessions.2.lock().unwrap();
            if jobs.get(key).is_some_and(|job| !authorized(job)) {
                return Err("导出任务已失效".into());
            }
            jobs.remove(key)
        };
        // A live session must drain its stream before it can safely be reused.
        // A download already owns its file and will release it on HTTP abort.
        if let Some(job) = removed {
            drop(job._stop);
            let _ = job.finished.await;
        }
        return Ok(crate::ok(Value::Null).into_response());
    }
    let mut jobs = state.sessions.2.lock().unwrap();
    let job = jobs
        .get_mut(key)
        .filter(|j| authorized(j))
        .ok_or("导出任务已失效")?;
    job.last = Instant::now();
    match action {
        "progress" => Ok(crate::ok(job.progress(body["omitSql"] != true)).into_response()),
        "download" => {
            let (_, file) = job.result.take().ok_or("文件尚未生成")?;
            jobs.remove(key);
            let file = file?;
            let size = file.metadata()?.len();
            let stream = ReaderStream::new(tokio::fs::File::from_std(file));
            Ok(Response::builder()
                .header("content-type", "application/octet-stream")
                .header("content-length", size)
                .header("cache-control", "no-store")
                .body(Body::from_stream(stream))?)
        }
        _ => Err("导出操作无效".into()),
    }
}

impl Workbench {
    fn start_export(
        &self,
        id: &str,
        cfg: Value,
        fingerprint: Vec<u8>,
        body: Value,
        statements: Option<Value>,
    ) -> Result<String, Error> {
        let options = Options::parse(&body)?;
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
        let key = uuid::Uuid::new_v4().simple().to_string();
        let stats = Arc::new(Stats::default());
        let (stop, mut cancelled) = oneshot::channel();
        let (finished_tx, finished) = oneshot::channel();
        let now = Instant::now();
        {
            let mut jobs = self.2.lock().unwrap();
            if jobs.len() >= 8 {
                return Err("导出任务过多，请稍后重试".into());
            }
            jobs.insert(
                key.clone(),
                Job {
                    connection: id.to_owned(),
                    fingerprint: fingerprint.clone(),
                    started: now,
                    last: now,
                    stats: stats.clone(),
                    _stop: stop,
                    finished,
                    result: None,
                },
            );
        }
        let jobs = Arc::downgrade(&self.2);
        let job_id = key.clone();
        tokio::spawn(async move {
            let result: Result<File, Error> = async {
                // Keep temporary tables, session variables and open transactions on their original session.
                if let Some(s) = guard.as_deref_mut().and_then(Option::as_mut) {
                    let result = source
                        .run(s, &cfg, options, stats, Some(&mut cancelled))
                        .await;
                    s.last = Instant::now();
                    return result;
                }
                let mut s = tokio::select! {
                    _=&mut cancelled=>return Err("已取消".into()),
                    s=Session::open(&cfg,fingerprint,false)=>s?,
                };
                tokio::select! {
                    _=&mut cancelled=>Err("已取消".into()),
                    result=source.run(&mut s,&cfg,options,stats,None)=>result,
                }
            }
            .await;
            drop(guard);
            let _ = finished_tx.send(());
            if let Some(jobs) = jobs.upgrade() {
                if let Some(job) = jobs.lock().unwrap().get_mut(&job_id) {
                    job.result = Some((now.elapsed(), result.map_err(|e| e.to_string())));
                }
            }
        });
        Ok(key)
    }
}

enum Source {
    Query {
        batch: String,
        context: replay::Context,
        statement: Value,
    },
    Table(HashMap<String, String>),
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
                Ok(Self::Table(q))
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
        mut cancel: Option<&mut oneshot::Receiver<()>>,
    ) -> Result<File, Error> {
        let mut output = Pipeline::new(options, &stats.rows);
        let mut columns = Vec::new();
        let mut binary = Vec::new();
        let mut cancelled = || {
            cancel.as_mut().is_some_and(|rx| {
                rx.try_recv()
                    .is_err_and(|e| e == oneshot::error::TryRecvError::Closed)
            })
        };
        let (sql, table_count, filter) = match self {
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
                (sql, None, None)
            }
            Self::Table(mut q) => {
                let mut plan = mysql::run(&mut s.conn, cfg, "export", &q, &Value::Null).await?;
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
                binary = serde_json::from_value(plan["binary"].take())?;
                (text, Some(count), q.remove("filter"))
            }
        };
        let sql = stats.sql.get_or_init(|| sql).as_str();
        if cancelled() {
            return Err("已取消".into());
        }
        // Only verified, replayable SELECTs or the server-generated table plan reach here.
        stats
            .count(
                &mut s.conn,
                table_count.as_deref().unwrap_or(sql),
                filter.as_deref(),
            )
            .await;
        if cancelled() {
            return Err("已取消".into());
        }
        let mut stream = if table_count.is_some() {
            let mut query = sqlx::query(sql);
            if let Some(value) = filter {
                query = query.bind(value);
            }
            query.fetch(&mut s.conn)
        } else {
            (&mut s.conn).fetch(sql)
        };
        while let Some(row) = stream.try_next().await? {
            if cancelled() {
                // Don't discard or roll back a live transaction just because a file was cancelled.
                while stream.try_next().await?.is_some() {}
                return Err("已取消".into());
            }
            if columns.is_empty() {
                columns = row.columns().iter().map(|c| c.name().to_owned()).collect();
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
            output.push(row, &binary, &columns).await?;
        }
        drop(stream);
        if columns.is_empty() {
            columns = (&mut s.conn)
                .describe(sql)
                .await?
                .columns()
                .iter()
                .map(|c| c.name().to_owned())
                .collect();
        }
        output.finish(&columns).await
    }
}

type Page = Vec<Vec<Option<String>>>;
type Encoded = (usize, JoinHandle<Result<Vec<u8>, String>>);
struct Pipeline<'a> {
    options: Options,
    read: &'a AtomicUsize,
    writer: Option<Writer>,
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
            self.bytes += 24 + text.as_ref().map_or(0, String::len);
            cells.push(text);
        }
        self.page.push(cells);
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
    async fn queue(&mut self, columns: &[String]) -> Result<(), Error> {
        let format = self.options.format;
        if self.writer.is_none() {
            let names = columns.to_owned();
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
        let first = self.sent;
        self.sent += page.len();
        self.bytes = 0;
        let permit = ENCODERS.acquire().await?;
        self.pending.push_back((
            page.len(),
            spawn_blocking(move || {
                let _permit = permit;
                export_writer::encode(format, first, page)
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
