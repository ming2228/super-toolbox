use super::mysql::{self, ident, Error};
use futures_util::TryStreamExt;
use serde_json::{json, Value};
use sqlx::{Column, Either, Executor, MySqlConnection, Row, TypeInfo};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{Mutex as AsyncMutex, Semaphore};

mod edits;
pub(super) mod export;
mod export_writer;
pub(super) mod mcp_data;
mod jobs;
pub(crate) use jobs::kill_orphan;
mod replay;
mod write_guard;
use sqlx::Connection;
mod metadata;
type Runs = Arc<Mutex<HashMap<(String, String, String), (Instant, Value)>>>;

// SQLx describes TINYINT(1) as BOOLEAN even when the actual value is not 0 or 1.
// Match INFORMATION_SCHEMA.DATA_TYPE, including for unsigned integer expressions.
pub(crate) fn query_data_type(name: &str) -> String {
    match name {
        "BOOLEAN" => "tinyint".to_owned(),
        _ => name.trim_end_matches(" UNSIGNED").to_ascii_lowercase(),
    }
}

#[test]
fn query_column_types_match_table_data_types() {
    for (wire, base) in [
        ("BOOLEAN", "tinyint"), ("BIGINT UNSIGNED", "bigint"),
        ("DECIMAL", "decimal"), ("JSON", "json"), ("DATETIME", "datetime"),
    ] {
        assert_eq!(query_data_type(wire), base);
    }
}

const PAGE_SIZE: usize = 500;

fn window_sql(stmt: &Value, page: usize) -> Option<String> {
    let window = &stmt["manualWindow"];
    let limit = window["limit"].as_u64()?;
    if limit <= PAGE_SIZE as u64 {
        return None;
    }
    let skipped = ((page - 1) * PAGE_SIZE) as u64;
    let size = limit.saturating_sub(skipped).min(PAGE_SIZE as u64);
    let offset = window["offset"].as_u64()? + skipped.min(limit);
    Some(format!("{} LIMIT {size} OFFSET {offset} {}", window["prefix"].as_str()?, window["suffix"].as_str()?))
}

fn has_next(stmt: &Value, page: usize, rows: usize) -> bool {
    rows == PAGE_SIZE && stmt["manualWindow"]["limit"].as_u64()
        .is_none_or(|limit| limit > (page * PAGE_SIZE) as u64)
}

// Use positional metadata, not a name map. Aliases can repeat across joins.
#[derive(Default)]
struct QueryColumns {
    names: Vec<String>,
    types: Vec<String>,
}

impl QueryColumns {
    fn from_row(row: &sqlx::mysql::MySqlRow) -> Self {
        let (names, types) = row
            .columns()
            .iter()
            .map(|c| (c.name().to_owned(), query_data_type(c.type_info().name())))
            .unzip();
        Self { names, types }
    }
}

// Both initial and replayed console queries use MySQL's text protocol. Keep
// BIGINT and DECIMAL bytes as text all the way to the grid and clipboard.
fn query_cell(raw: Option<Vec<u8>>, bytes: &mut usize) -> Value {
    let Some(raw) = raw else { return Value::Null };
    *bytes += raw.len() + 16;
    match String::from_utf8(raw) {
        Ok(text) => Value::String(text),
        Err(e) => json!({"kind":"binary","bytes":e.as_bytes().len().to_string()}),
    }
}

#[test]
fn mysql_query_cells_preserve_exact_text() {
    let mut size = 0;
    for text in ["9007199254740993", "18446744073709551615", "-9223372036854775808", "-12345678901234567890.123456789000"] {
        let before = size;
        assert_eq!(query_cell(Some(text.as_bytes().to_vec()), &mut size), text);
        assert_eq!(size - before, text.len() + 16);
    }
    assert_eq!(query_cell(None, &mut size), Value::Null);
    assert_eq!(query_cell(Some(vec![255]), &mut size), json!({"kind":"binary","bytes":"1"}));
}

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
    custom_context: bool,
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
    write_guard::Tickets,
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
                    jobs.lock().unwrap().prune();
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
        self.6.clear(id);
        self.3
            .lock()
            .unwrap()
            .retain(|key, _| id.is_some_and(|v| v != key));
        self.2.lock().unwrap().clear(id);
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
            self.6.remove(&key);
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
        if op == "query/preflight" {
            return self.6.inspect(key, &cfg, body, statements.as_ref().ok_or("缺少语句")?,
                guard.as_ref(), &fingerprint).await;
        }
        if op == "query" {
            self.6.verify(&key, body, statements.as_ref().ok_or("缺少语句")?,
                guard.as_ref(), &fingerprint)?;
        } else if matches!(op, "session" | "cell-edit" | "cell-edits" | "delete" | "update" | "query/delete-row") {
            self.6.remove(&key);
        }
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
        let mut s = if let Some(mut s) = guard.take() {
            if s.fingerprint != fingerprint {
                return Err("连接设置已变更，请重新打开会话".into());
            }
            if let Some(job) = job {
                if let Err(error) = job.begin(&mut s.conn, &cfg).await {
                    *guard = Some(s);
                    return Err(error);
                }
            }
            s
        } else {
            if matches!(op, "session" | "query/delete-row" | "delete" | "update")
                || (op.starts_with("query/results/") && replay.is_none())
                || op.starts_with("cell-")
            {
                return Err("会话或结果已过期".into());
            }
            let open = Session::open(&cfg, fingerprint, manual);
            if let Some(job) = job {
                job.opening(async {
                    let mut session = open.await?;
                    job.begin(&mut session.conn, &cfg).await?;
                    Ok(session)
                }).await?
            } else {
                open.await?
            }
        };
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
            custom_context: false,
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
    ) -> Result<(Vec<Value>, QueryColumns, bool), Error> {
        if job.is_some_and(jobs::Job::stopped) {
            return Err("已停止执行".into());
        }
        let mut rows = vec![];
        let mut columns = QueryColumns::default();
        let mut size = 0;
        let mut truncated = false;
        let sql = jobs::statement(job, &sql);
        let mut stream = (&mut self.conn).fetch_many(&*sql);
        while let Some(item) = stream.try_next().await? {
            if let Either::Right(row) = item {
                if rows.is_empty() {
                    columns = QueryColumns::from_row(&row);
                }
                if size >= 8 * 1024 * 1024 || rows.len() >= 10000 {
                    truncated = true;
                    continue;
                }
                let mut cells = vec![];
                for j in 0..row.len() {
                    let value = row.try_get_unchecked::<Option<Vec<u8>>, _>(j)?;
                    cells.push(query_cell(value, &mut size));
                }
                rows.push(Value::Array(cells))
            }
        }
        drop(stream);

        Ok((rows, columns, truncated))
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
        let manual = stmt["manualWindow"]["limit"].as_u64().is_some_and(|n| n > PAGE_SIZE as u64);
        let paging = stmt["paging"].as_array();
        if body["countOnly"] == true {
            if refresh || (!stmt["manualWindow"].is_object() && paging.is_none()) {
                return Err("该结果不支持统计行数".into());
            }
            let original = stmt["originalSql"].as_str().ok_or("缺少原始查询")?;
            // Newlines keep trailing line comments inside the derived table.
            let sql = format!("SELECT COUNT(*) FROM (\n{original}\n) AS _toolbox_count");
            let (rows, columns, _) = self.read_page(sql, job).await?;
            let total = rows.first().and_then(|row| row[0].as_str())
                .ok_or("无法读取统计结果")?.parse::<u64>()?;
            return Ok(json!({"totalRows":total,"columns":columns.names,"rows":rows,
                "hasNext":false,"truncated":false,"readOnly":true,"pendingTransaction":self.pending}));
        }
        let (rows, columns, count, automatic, truncated) =
            if manual || paging.is_some() {
                let sql = |p: usize| {
                    window_sql(stmt, p).unwrap_or_else(|| {
                        let parts = paging.unwrap();
                        format!("{}{}{}", parts[0].as_str().unwrap(), (p - 1) * PAGE_SIZE, parts[1].as_str().unwrap())
                    })
                };
                let (mut rows, mut columns, mut truncated) = self.read_page(sql(page), job).await?;
                if refresh && page > 1 && rows.is_empty() {
                    let (mut low, mut high) = (1, page);
                    while low + 1 < high {
                        let mid = (low + high) / 2;
                        let (data, meta, cut) = self.read_page(sql(mid), job).await?;
                        if data.is_empty() {
                            high = mid;
                        } else {
                            low = mid;
                            rows = data;
                            columns = meta;
                            truncated = cut;
                        }
                    }
                    page = low;
                    if low == 1 {
                        (rows, columns, truncated) = self.read_page(sql(1), job).await?;
                    }
                }
                let count = rows.len();
                (rows, columns, count, true, truncated)
            } else {
                if !refresh {
                    return Err("该查询不支持自动翻页".into());
                }
                let (rows, columns, truncated) = self
                    .read_page(stmt["sql"].as_str().ok_or("缺少语句")?.to_owned(), job)
                    .await?;
                let count = rows.len();
                page = page.min(count.div_ceil(500).max(1));
                (
                    rows.into_iter().skip((page - 1) * 500).take(500).collect(),
                    columns,
                    count,
                    false,
                    truncated,
                )
            };
        let mut output = json!({"columns":columns.names,"columnTypes":columns.types,"rows":rows,"rowCount":count,"truncated":truncated,"readOnly":true,"pendingTransaction":self.pending});
        if automatic {
            if !manual {
                output["autoLimit"] = json!(PAGE_SIZE);
            }
            output["hasNext"] = json!(has_next(stmt, page, count));
        }
        // A failed probe for the next page leaves the current page visible.
        if refresh || count > 0 {
            self.prepare_result(cfg, i, stmt, &mut output).await;
        }
        if refresh {
            output["exportLayout"] = stmt["exportLayout"].clone();
            output["statement"] = json!(i + 1);
            output["part"] = json!(1);
            output["summary"] = stmt["summary"].clone();
            output["sql"] = stmt["originalSql"].clone();
            output["refreshable"] = json!(true);
            output["countable"] = json!(paging.is_some() || stmt["manualWindow"].is_object());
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
        output["columnTypes"] = stmt["resultColumnTypes"].clone();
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
                if matches!(stmt["command"].as_str(), Some("SET" | "CALL" | "EXECUTE" | "EXECUTABLE_COMMENT"))
                    || stmt["tableChange"]["kind"] == "create"
                {
                    self.custom_context = true;
                }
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
            // A later non-replayable statement invalidates earlier page tokens.
            let window = if stmt["manualWindow"].is_object() && context.is_some() && statements.as_array().unwrap()[i+1..]
                .iter().all(|next| next["replayable"] == true) {
                window_sql(stmt, 1)
            } else {
                None
            };
            let sql = window.as_deref().or_else(|| stmt["sql"].as_str()).ok_or("无效 SQL")?;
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
                            let columns = QueryColumns::from_row(&row);
                            result["columns"] = json!(columns.names);
                            result["columnTypes"] = json!(columns.types);
                        }
                        if bytes >= 8 * 1024 * 1024 || rows.len() >= 10000 {
                            result["truncated"] = json!(true);
                            continue;
                        }
                        let mut cells = vec![];
                        for index in 0..row.len() {
                            let raw = row.try_get_unchecked::<Option<Vec<u8>>, _>(index)?;
                            cells.push(query_cell(raw, &mut bytes));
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
            if stmt["paging"].is_array() || window.is_some() {
                if window.is_none() {
                    result["autoLimit"] = json!(PAGE_SIZE);
                }
                if context.is_some() {
                    result["hasNext"] = json!(has_next(stmt, 1, rows.len()));
                }
            }
            if let Some(context) = context.filter(|_| result["error"].is_null()) {
                result["exportLayout"] = stmt["exportLayout"].clone();
                result["refreshable"] = json!(true);
                result["countable"] = json!(stmt["paging"].is_array() || stmt["manualWindow"].is_object());
                if rows.is_empty() {
                    result["columns"] = json!([]);
                    result["columnTypes"] = json!([]);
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
                self.metadata[i]["resultColumnTypes"] = result["columnTypes"].clone();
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
