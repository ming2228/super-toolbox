use super::mysql::{self, ident, Error};
use futures_util::TryStreamExt;
use serde_json::{json, Value};
use sqlx::{Column, Either, Executor, MySqlConnection, Row};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{Mutex as AsyncMutex, Semaphore};

mod edits;
pub(super) mod export;
mod export_writer;
mod jobs;
pub(crate) use jobs::kill_orphan;
mod replay;
use sqlx::Connection;
mod metadata;
type Runs = Arc<Mutex<HashMap<(String, String, String), (Instant, Value)>>>;
struct Progress {
    map: Runs,
    key: (String, String, String),
}
impl Drop for Progress {
    fn drop(&mut self) {
        self.map.lock().unwrap().remove(&self.key);
    }
}
impl Progress {
    fn report(&self, stmt: &Value, i: usize) {
        self.map.lock().unwrap().insert(
            self.key.clone(),
            (
                Instant::now(),
                json!({"from":stmt["from"],"to":stmt["to"],"statement":i+1,"status":"running"}),
            ),
        );
    }
}
struct Session {
    source: String,
    edits: edits::Edits,
    result_edits: HashMap<usize, edits::Edits>,
    metadata: Vec<Value>,
    pinned: bool,
    conn: MySqlConnection,
    fingerprint: Vec<u8>,
    pending: bool,
    batch: String,
    rows: Vec<Vec<Value>>,
    last: Instant,
}
type Slot = Arc<AsyncMutex<Option<Session>>>;
const METADATA_IDLE: Duration = Duration::from_secs(300);
const METADATA_REUSE_WAIT: Duration = Duration::from_millis(50);
const SEARCH_CONCURRENCY: usize = 3;
const METADATA_LIMIT: usize = 16;
struct MetadataConnection {
    conn: MySqlConnection,
    fingerprint: ring::digest::Digest,
    last: Instant,
}
type MetadataSlot = Arc<AsyncMutex<Option<MetadataConnection>>>;
type MetadataSlots = Arc<Mutex<HashMap<String, MetadataSlot>>>;

#[derive(Clone)]
pub struct Workbench(
    Arc<Mutex<HashMap<(String, String), Slot>>>,
    Runs,
    export::Jobs,
    MetadataSlots,
    Arc<Semaphore>,
    jobs::Registry,
);

impl Workbench {
    pub fn new() -> Self {
        let state = Self(
            Default::default(),
            Default::default(),
            Default::default(),
            Default::default(),
            Arc::new(Semaphore::new(SEARCH_CONCURRENCY)),
            Default::default(),
        );
        let weak = Arc::downgrade(&state.0);
        let jobs = Arc::downgrade(&state.2);
        let metadata = Arc::downgrade(&state.3);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(30)).await;
                let Some(map) = weak.upgrade() else { break };
                if let Some(jobs) = jobs.upgrade() {
                    jobs.lock().unwrap().retain(|_, job| job.is_recent());
                }
                if let Some(slots) = metadata.upgrade() {
                    slots.lock().unwrap().retain(|_, slot| {
                        Arc::strong_count(slot) > 1
                            || slot.try_lock().is_ok_and(|v| {
                                v.as_ref().is_some_and(|c| c.last.elapsed() < METADATA_IDLE)
                            })
                    });
                }
                map.lock().unwrap().retain(|_, slot| {
                    Arc::strong_count(slot) > 1
                        || slot.try_lock().is_ok_and(|s| {
                            s.as_ref()
                                .is_some_and(|v| v.last.elapsed() < Duration::from_secs(600))
                        })
                });
            }
        });
        state
    }
    pub fn clear(&self, id: Option<&str>) {
        self.cancel_jobs(id, None);
        self.3
            .lock()
            .unwrap()
            .retain(|key, _| id.is_some_and(|v| v != key));
        self.2
            .lock()
            .unwrap()
            .retain(|_, job| id.is_some_and(|v| v != job.connection));
        self.0
            .lock()
            .unwrap()
            .retain(|(k, _), _| id.is_some_and(|v| v != k));
    }
    fn metadata_slot(&self, id: &str) -> MetadataSlot {
        let mut slots = self.3.lock().unwrap();
        if let Some(slot) = slots.get(id) {
            return slot.clone();
        }
        if slots.len() >= METADATA_LIMIT {
            let oldest = slots
                .iter()
                .filter(|(_, slot)| Arc::strong_count(slot) == 1)
                .min_by_key(|(_, slot)| slot.try_lock().ok()?.as_ref().map(|c| c.last))
                .map(|(key, _)| key.clone());
            let Some(key) = oldest else {
                // All slots are busy. Serve this request without retaining its connection.
                return MetadataSlot::default();
            };
            slots.remove(&key);
        }
        slots.entry(id.to_owned()).or_default().clone()
    }
    async fn browse_metadata(
        &self,
        cfg: &Value,
        op: &str,
        q: &HashMap<String, String>,
        body: &Value,
    ) -> Result<Value, Error> {
        let slot = self.metadata_slot(cfg["id"].as_str().ok_or("缺少连接")?);
        // Reuse the socket for short bursts. Neither a catalog nor an
        // interactive read should hold the other up for a slow query.
        let Ok(mut guard) = tokio::time::timeout(METADATA_REUSE_WAIT, slot.lock()).await else {
            let mut conn = mysql::connect(cfg).await?;
            return mysql::run(&mut conn, cfg, op, q, body).await;
        };
        let fingerprint = ring::digest::digest(&ring::digest::SHA256, &serde_json::to_vec(cfg)?);
        // Take ownership before I/O. Cancellation or errors discard the entire stream.
        let cached = guard.take().filter(|c| {
            c.fingerprint.as_ref() == fingerprint.as_ref() && c.last.elapsed() < METADATA_IDLE
        });
        let mut conn = if let Some(mut cached) = cached {
            if cached.conn.ping().await.is_ok() {
                cached.conn
            } else {
                mysql::connect(cfg).await?
            }
        } else {
            mysql::connect(cfg).await?
        };
        let result = mysql::run(&mut conn, cfg, op, q, body).await?;
        *guard = Some(MetadataConnection {
            conn,
            fingerprint,
            last: Instant::now(),
        });
        Ok(result)
    }
    async fn execute(
        &self,
        mut cfg: Value,
        op: &str,
        q: &HashMap<String, String>,
        body: &Value,
        job: Option<&jobs::Job>,
    ) -> Result<Value, Error> {
        let mut statements = cfg.as_object_mut().and_then(|o| o.remove("statements"));
        // Only keyword lookups and catalogs count, regardless of whether the
        // caller supplied a session. Manual database and table reads bypass it.
        let _search_permit = match op {
            "search" | "catalog" => Some(self.4.acquire().await?),
            _ => None,
        };
        let sid = body["session"].as_str().or_else(|| {
            q.get("session")
                .or_else(|| q.get("previewSession"))
                .map(String::as_str)
        });
        let Some(sid) = sid else {
            if matches!(op, "catalog" | "databases" | "tables" | "search") {
                return self.browse_metadata(&cfg, op, q, body).await;
            }
            if matches!(op, "query" | "session" | "delete" | "update")
                || op.starts_with("query/")
                || op.starts_with("cell-")
            {
                return Err("缺少会话".into());
            }
            let mut conn = mysql::connect(&cfg).await?;
            return mysql::run(&mut conn, &cfg, op, q, body).await;
        };
        if sid.len() != 32 || !sid.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("无效会话".into());
        }
        let key = (
            cfg["id"].as_str().ok_or("缺少连接")?.to_owned(),
            sid.to_owned(),
        );
        if let Some(run) = op.strip_prefix("query/progress/") {
            let map = self.1.lock().unwrap();
            return Ok(
                if let Some((start, v)) = map.get(&(key.0, key.1, run.into())) {
                    let mut value = v.clone();
                    value["elapsedMs"] = json!(start.elapsed().as_millis());
                    value
                } else {
                    Value::Null
                },
            );
        }

        // A background export may still hold this session for a transaction or temporary table.
        // Detach it now so the connection closes when the export releases its last reference.
        if op == "session" && body["action"] == "close" {
            self.cancel_jobs(Some(&key.0), Some(&key.1));
            self.0.lock().unwrap().remove(&key);
            return Ok(Value::Null);
        }
        let slot = {
            let mut map = self.0.lock().unwrap();
            if map.len() >= 32 && !map.contains_key(&key) {
                return Err("会话过多".into());
            }
            map.entry(key.clone()).or_default().clone()
        };
        let mut guard = slot.try_lock().map_err(|_| "该会话正在执行操作")?;
        if let Some(job) = job {
            job.bind(&slot)?;
        }
        let progress = body["runId"]
            .as_str()
            .filter(|_| op == "query")
            .map(|id| Progress {
                map: self.1.clone(),
                key: (key.0.clone(), key.1.clone(), id.into()),
            });
        let fingerprint = ring::digest::digest(&ring::digest::SHA256, &serde_json::to_vec(&cfg)?)
            .as_ref()
            .to_vec();
        let manual = cfg["settings"]["transaction"] == "manual";
        let replay = if let Some(id) = op
            .strip_prefix("query/results/")
            .filter(|_| body.is_object())
        {
            let batch = id.strip_suffix("/refresh").unwrap_or(id);
            let index = body["index"].as_u64().ok_or("结果不存在")? as usize;
            let stmt = statements.take().ok_or("缺少查询")?[0].take();
            let binding = replay::Binding(&fingerprint, sid, batch, index, &stmt["originalSql"]);
            let context = binding.verify(body["replayToken"].as_str().ok_or("缺少查询凭证")?)?;
            if !context.allows(guard.as_ref(), batch) {
                return Err("会话已变更，请重新执行".into());
            }
            if let Some(s) = guard.as_mut() {
                if s.conn.ping().await.is_err() {
                    guard.take();
                    if !context.allows(None, batch) {
                        return Err("原查询依赖已断开的会话".into());
                    }
                }
            }
            Some((batch, context, stmt))
        } else {
            None
        };
        // A cancelled request drops its connection rather than recycling a half-read stream.
        let mut s = if let Some(s) = guard.take() {
            if s.fingerprint != fingerprint {
                return Err("连接设置已变更，请重新打开会话".into());
            }
            s
        } else {
            if matches!(op, "session" | "query/delete-row" | "delete" | "update")
                || (op.starts_with("query/results/") && replay.is_none())
                || op.starts_with("cell-")
            {
                return Err("会话或结果已过期".into());
            }
            Session::open(&cfg, fingerprint, manual).await?
        };
        if let Some(job) = job {
            if let Err(error) = job.begin(&mut s.conn, &cfg).await {
                *guard = Some(s);
                return Err(error);
            }
        }
        let result = match op {
            "session" => match body["action"].as_str() {
                Some("commit" | "rollback") => {
                    s.conn
                        .execute(if body["action"] == "commit" {
                            "COMMIT"
                        } else {
                            "ROLLBACK"
                        })
                        .await?;
                    s.edits = Default::default();
                    s.result_edits.clear();
                    s.pending = false;
                    Ok(Value::Null)
                }
                _ => Err("无效的会话操作".into()),
            },
            "query" => {
                s.query(
                    &cfg,
                    body,
                    sid,
                    statements.ok_or("缺少语句")?,
                    manual,
                    progress.as_ref(),
                    job,
                )
                .await
            }
            "rows" => s.browse(&cfg, q, body).await,
            "query/delete-row" | "delete" | "update" => {
                s.mutate_row(&cfg, body, manual, op, q).await
            }
            "cell-edit" | "cell-edits" => {
                s.edit_result(&cfg, body, op == "cell-edit", manual).await
            }
            _ if op.starts_with("cell-text/") => s.result_text(&op[10..]),
            _ if op.starts_with("query/results/") && body.is_object() => {
                let (batch, context, mut stmt) = replay.ok_or("缺少查询")?;
                match context.restore(&mut s, batch, &mut stmt).await {
                    Ok(()) => {
                        s.replay(&cfg, op.ends_with("/refresh"), body, &stmt, job)
                            .await
                    }
                    Err(err) => Err(err),
                }
            }
            _ if op.starts_with("query/results/") => s.page(&cfg, &op[14..], q).await,
            _ => mysql::run(&mut s.conn, &cfg, op, q, body).await,
        };
        if let Some(job) = job {
            job.end().await;
        }
        s.last = Instant::now();
        *guard = Some(s);
        result
    }
}
impl Session {
    async fn open(cfg: &Value, fingerprint: Vec<u8>, manual: bool) -> Result<Self, Error> {
        let mut conn = tokio::time::timeout(Duration::from_secs(12), mysql::connect(cfg))
            .await
            .map_err(|_| "建立数据库连接超时")??;
        if cfg["settings"]["readOnly"] == true {
            conn.execute("SET SESSION TRANSACTION READ ONLY").await?;
        }
        if manual {
            conn.execute("SET autocommit=0").await?;
        }
        Ok(Self {
            source: uuid::Uuid::new_v4().simple().to_string(),
            edits: Default::default(),
            result_edits: Default::default(),
            metadata: vec![],
            pinned: manual,
            conn,
            fingerprint,
            pending: false,
            batch: String::new(),
            rows: vec![],
            last: Instant::now(),
        })
    }

    async fn read_page(
        &mut self,
        sql: String,
        job: Option<&jobs::Job>,
    ) -> Result<(Vec<Value>, Vec<String>, bool), Error> {
        if job.is_some_and(jobs::Job::stopped) {
            return Err("已停止执行".into());
        }
        let mut rows = vec![];
        let mut names = vec![];
        let mut size = 0;
        let mut truncated = false;
        let sql = jobs::statement(job, &sql);
        let mut stream = (&mut self.conn).fetch_many(&*sql);
        while let Some(item) = stream.try_next().await? {
            if let Either::Right(row) = item {
                if rows.is_empty() {
                    names = row.columns().iter().map(|c| c.name().to_string()).collect()
                }
                if size >= 8 * 1024 * 1024 || rows.len() >= 10000 {
                    truncated = true;
                    continue;
                }
                let mut cells = vec![];
                for j in 0..row.len() {
                    let value = row.try_get_unchecked::<Option<Vec<u8>>, _>(j)?;
                    size += value.as_ref().map_or(0, |v| v.len() + 16);
                    cells.push(match value {
                        None => Value::Null,
                        Some(bytes) => match String::from_utf8(bytes) {
                            Ok(v) => Value::String(v),
                            Err(e) => {
                                json!({"kind":"binary","bytes":e.as_bytes().len().to_string()})
                            }
                        },
                    });
                }
                rows.push(Value::Array(cells))
            }
        }
        drop(stream);

        Ok((rows, names, truncated))
    }
    async fn replay(
        &mut self,
        cfg: &Value,
        refresh: bool,
        body: &Value,
        stmt: &Value,
        job: Option<&jobs::Job>,
    ) -> Result<Value, Error> {
        let i = body["index"].as_u64().ok_or("结果不存在")? as usize;
        let mut page = body["page"].as_u64().unwrap_or(1).clamp(1, 1000000) as usize;
        let start = Instant::now();
        let (rows, names, count, automatic, truncated) =
            if let Some(paging) = stmt["paging"].as_array() {
                let sql = |p: usize| {
                    format!(
                        "{}{}{}",
                        paging[0].as_str().unwrap(),
                        (p - 1) * 500,
                        paging[1].as_str().unwrap()
                    )
                };
                let (mut rows, mut names, mut truncated) = self.read_page(sql(page), job).await?;
                if refresh && page > 1 && rows.is_empty() {
                    let (mut low, mut high) = (1, page);
                    while low + 1 < high {
                        let mid = (low + high) / 2;
                        let (data, columns, cut) = self.read_page(sql(mid), job).await?;
                        if data.is_empty() {
                            high = mid;
                        } else {
                            low = mid;
                            rows = data;
                            names = columns;
                            truncated = cut;
                        }
                    }
                    page = low;
                    if low == 1 {
                        (rows, names, truncated) = self.read_page(sql(1), job).await?;
                    }
                }
                let count = rows.len();
                (rows, names, count, true, truncated)
            } else {
                if !refresh {
                    return Err("该查询不支持自动翻页".into());
                }
                let (rows, names, truncated) = self
                    .read_page(stmt["sql"].as_str().ok_or("缺少语句")?.to_owned(), job)
                    .await?;
                let count = rows.len();
                page = page.min(count.div_ceil(500).max(1));
                (
                    rows.into_iter().skip((page - 1) * 500).take(500).collect(),
                    names,
                    count,
                    false,
                    truncated,
                )
            };
        let mut output = json!({"columns":names,"rows":rows,"rowCount":count,"truncated":truncated,"readOnly":true,"pendingTransaction":self.pending});
        if automatic {
            output["autoLimit"] = json!(500);
            output["hasNext"] = json!(count == 500);
        }
        // A failed probe for the next page leaves the current page visible.
        if refresh || count > 0 {
            self.prepare_result(cfg, i, stmt, &mut output).await;
        }
        if refresh {
            output["statement"] = json!(i + 1);
            output["part"] = json!(1);
            output["summary"] = stmt["summary"].clone();
            output["sql"] = stmt["originalSql"].clone();
            output["refreshable"] = json!(true);
            output["replayToken"] = body["replayToken"].clone();
            return Ok(
                json!({"result":output,"page":page,"elapsedMs":start.elapsed().as_millis(),"pendingTransaction":self.pending}),
            );
        }
        Ok(output)
    }
    async fn page(
        &mut self,
        cfg: &Value,
        id: &str,
        q: &HashMap<String, String>,
    ) -> Result<Value, Error> {
        if id != self.batch {
            return Err("查询结果已过期".into());
        }
        let number = |k: &str| {
            q.get(k)
                .and_then(|v| v.parse::<usize>().ok())
                .ok_or("分页参数错误")
        };
        let rows = self.rows.get(number("index")?).ok_or("结果不存在")?;
        let size = number("size")?.clamp(1, 500);
        let offset = number("page")?
            .saturating_sub(1)
            .saturating_mul(size)
            .min(rows.len());
        let mut output = json!({"rows":&rows[offset..(offset+size).min(rows.len())],"total":rows.len(),"readOnly":true});
        let i = number("index")?;
        let stmt = self.metadata.get(i).ok_or("结果不存在")?.clone();
        output["columns"] = stmt["resultColumns"].clone();
        self.prepare_result(cfg, i, &stmt, &mut output).await;
        Ok(output)
    }
    async fn query(
        &mut self,
        cfg: &Value,
        body: &Value,
        sid: &str,
        statements: Value,
        manual: bool,
        progress: Option<&Progress>,
        job: Option<&jobs::Job>,
    ) -> Result<Value, Error> {
        if let Some(db) = body["database"].as_str() {
            if cfg["settings"]["databases"]
                .as_array()
                .is_some_and(|ds| !ds.iter().any(|d| d == db))
            {
                return Err("未选择该数据库".into());
            }
            self.conn
                .execute(format!("USE {}", ident(db)?).as_str())
                .await?;
        }
        let start = Instant::now();
        self.result_edits.clear();
        self.edits = Default::default();
        self.rows.clear();
        self.metadata.clear();
        self.batch = uuid::Uuid::new_v4().simple().to_string();
        let mut results: Vec<Value> = vec![];
        let mut bytes = 0;
        for (i, stmt) in statements.as_array().ok_or("缺少语句")?.iter().enumerate() {
            if job.is_some_and(jobs::Job::stopped) {
                break;
            }
            if let Some(run) = progress {
                run.report(stmt, i)
            }
            self.metadata.push(json!({"rowSource":stmt["rowSource"]}));
            if stmt["replayable"] != true {
                self.pinned = true;
                for prior in &mut results {
                    if let Some(object) = prior.as_object_mut() {
                        for field in ["hasNext", "refreshable", "replayToken"] {
                            object.remove(field);
                        }
                    }
                }
            }
            let context = if stmt["replayable"] == true {
                replay::Context::capture(self, stmt).await.ok()
            } else {
                None
            };
            let sql = stmt["sql"].as_str().ok_or("无效 SQL")?;
            if job.is_some_and(jobs::Job::stopped) {
                break;
            }
            let mut result = json!({"statement":i+1,"part":1,"summary":stmt["summary"],"sql":stmt["originalSql"],"readOnly":true});
            let mut rows = Vec::new();
            let sql = jobs::statement(job, sql);
            let mut stream = (&mut self.conn).fetch_many(&*sql);
            loop {
                match stream.try_next().await {
                    Ok(Some(Either::Right(row))) => {
                        if rows.is_empty() {
                            result["columns"] =
                                json!(row.columns().iter().map(|c| c.name()).collect::<Vec<_>>());
                        }
                        if bytes >= 8 * 1024 * 1024 || rows.len() >= 10000 {
                            result["truncated"] = json!(true);
                            continue;
                        }
                        let mut cells = vec![];
                        for index in 0..row.len() {
                            let raw = row.try_get_unchecked::<Option<Vec<u8>>, _>(index)?;
                            cells.push(match raw{
                                None=>Value::Null,
                                Some(v)=>{bytes+=v.len()+16;match String::from_utf8(v){Ok(text)=>Value::String(text),Err(e)=>json!({"kind":"binary","bytes":e.as_bytes().len().to_string()})}}
                            });
                        }
                        rows.push(Value::Array(cells));
                    }
                    Ok(Some(Either::Left(done))) => {
                        result["affectedRows"] = json!(done.rows_affected())
                    }
                    Ok(None) => break,
                    Err(e) => {
                        result["error"] = json!(e.to_string());
                        break;
                    }
                }
            }
            drop(stream);
            if !rows.is_empty() {
                result["rowCount"] = json!(rows.len());
                result["rows"] = json!(&rows[..rows.len().min(500)]);
            }
            if stmt["paging"].is_array() {
                result["autoLimit"] = json!(500);
                if context.is_some() {
                    result["hasNext"] = json!(rows.len() >= 500);
                }
            }
            if let Some(context) = context.filter(|_| result["error"].is_null()) {
                result["refreshable"] = json!(true);
                if rows.is_empty() {
                    result["columns"] = json!([]);
                    result["rows"] = json!([]);
                    result["rowCount"] = json!(0);
                }
                result["replayToken"] = json!(context.issue(&replay::Binding(
                    &self.fingerprint,
                    sid,
                    &self.batch,
                    i,
                    &stmt["originalSql"]
                ))?);
            }
            if result["error"].is_null() && !rows.is_empty() {
                self.metadata[i]["resultColumns"] = result["columns"].clone();
                self.prepare_result(cfg, i, stmt, &mut result).await;
            }
            self.rows.push(rows);
            let error = result["error"].is_string();
            results.push(result);
            if error {
                break;
            }
            match stmt["command"].as_str() {
                Some("COMMIT" | "ROLLBACK") => self.pending = stmt["transactionContinues"] == true,
                Some("BEGIN" | "START") => self.pending = true,
                _ if manual => self.pending = true,
                _ => {}
            }
        }
        Ok(
            json!({"batchId":self.batch,"results":results,"elapsedMs":start.elapsed().as_millis(),"pendingTransaction":self.pending}),
        )
    }
}
