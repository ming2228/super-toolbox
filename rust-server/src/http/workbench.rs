use super::mysql::{self, ident, Error};
use futures_util::TryStreamExt;
use serde_json::{json, Value};
use sqlx::{Column, Either, Executor, MySqlConnection, Row};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::Mutex as AsyncMutex;

mod edits;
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
    queries: Vec<Value>,
    conn: MySqlConnection,
    fingerprint: Vec<u8>,
    pending: bool,
    batch: String,
    rows: Vec<Vec<Value>>,
    last: Instant,
}
type Slot = Arc<AsyncMutex<Option<Session>>>;
#[derive(Clone, Default)]
pub struct Workbench(Arc<Mutex<HashMap<(String, String), Slot>>>, Runs);

impl Workbench {
    pub fn new() -> Self {
        let state = Self::default();
        let weak = Arc::downgrade(&state.0);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(30)).await;
                let Some(map) = weak.upgrade() else { break };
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
        self.0
            .lock()
            .unwrap()
            .retain(|(k, _), _| id.is_some_and(|v| v != k));
    }
    pub async fn run(
        &self,
        mut cfg: Value,
        op: &str,
        q: &HashMap<String, String>,
        body: &Value,
    ) -> Result<Value, Error> {
        let statements = cfg.as_object_mut().and_then(|o| o.remove("statements"));
        let sid = body["session"].as_str().or_else(|| {
            q.get("session")
                .or_else(|| q.get("previewSession"))
                .map(String::as_str)
        });
        let Some(sid) = sid else {
            if op == "query"
                || op == "session"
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

        let slot = {
            let mut map = self.0.lock().unwrap();
            if map.len() >= 32 && !map.contains_key(&key) {
                return Err("会话过多".into());
            }
            map.entry(key.clone()).or_default().clone()
        };
        let mut guard = slot.try_lock().map_err(|_| "该会话正在执行操作")?;
        let progress = body["runId"]
            .as_str()
            .filter(|_| op == "query")
            .map(|id| Progress {
                map: self.1.clone(),
                key: (key.0.clone(), key.1.clone(), id.into()),
            });
        if op == "session" && body["action"] == "close" {
            guard.take();
            return Ok(Value::Null);
        }
        let fingerprint = ring::digest::digest(&ring::digest::SHA256, &serde_json::to_vec(&cfg)?)
            .as_ref()
            .to_vec();
        let manual = cfg["settings"]["transaction"] == "manual";
        // A cancelled request drops its connection rather than recycling a half-read stream.
        let mut s = if let Some(s) = guard.take() {
            if s.fingerprint != fingerprint {
                return Err("连接设置已变更，请重新打开会话".into());
            }
            s
        } else {
            if op == "session" || op.starts_with("query/results/") || op.starts_with("cell-") {
                return Err("会话或结果已过期".into());
            }
            let mut conn = mysql::connect(&cfg).await?;
            if cfg["settings"]["readOnly"] == true {
                conn.execute("SET SESSION TRANSACTION READ ONLY").await?;
            }
            if manual {
                conn.execute("SET autocommit=0").await?;
            }
            Session {
                source: uuid::Uuid::new_v4().simple().to_string(),
                edits: Default::default(),
                result_edits: Default::default(),
                queries: vec![],
                conn,
                fingerprint,
                pending: false,
                batch: String::new(),
                rows: vec![],
                last: Instant::now(),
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
                    statements.ok_or("缺少语句")?,
                    manual,
                    progress.as_ref(),
                )
                .await
            }
            "rows" => s.browse(&cfg, q, body).await,
            "cell-edit" | "cell-edits" => {
                s.edit_result(&cfg, body, op == "cell-edit", manual).await
            }
            _ if op.starts_with("cell-text/") => s.result_text(&op[10..]),
            _ if op.starts_with("query/results/") && body.is_object() => {
                s.automatic(&cfg, &op[14..], body).await
            }
            _ if op.starts_with("query/results/") => s.page(&cfg, &op[14..], q).await,
            _ => mysql::run(&mut s.conn, &cfg, op, q, body).await,
        };
        s.last = Instant::now();
        *guard = Some(s);
        result
    }
}
impl Session {
    async fn automatic(&mut self, cfg: &Value, id: &str, body: &Value) -> Result<Value, Error> {
        let refresh = id.ends_with("/refresh");
        if id.trim_end_matches("/refresh") != self.batch {
            return Err("查询结果已过期".into());
        }
        let i = body["index"].as_u64().ok_or("结果不存在")? as usize;
        let stmt = self.queries.get(i).cloned().ok_or("结果不存在")?;
        let paging = stmt["paging"].as_array().ok_or("该查询不支持自动翻页")?;
        let page = body["page"].as_u64().unwrap_or(1).clamp(1, 1000000);
        let sql = format!(
            "{}{}{}",
            paging[0].as_str().unwrap(),
            (page - 1) * 500,
            paging[1].as_str().unwrap()
        );
        let start = Instant::now();
        let mut rows = vec![];
        let mut names = vec![];
        let mut size = 0;
        let mut stream = (&mut self.conn).fetch_many(sql.as_str());
        while let Some(item) = stream.try_next().await? {
            if let Either::Right(row) = item {
                if rows.is_empty() {
                    names = row.columns().iter().map(|c| c.name().to_string()).collect()
                }
                let mut cells = vec![];
                for j in 0..row.len() {
                    let value = row.try_get_unchecked::<Option<Vec<u8>>, _>(j)?;
                    size += value.as_ref().map_or(0, Vec::len) + 16;
                    if size > 8 * 1024 * 1024 || rows.len() >= 500 {
                        return Err("结果过大".into());
                    }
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
        let mut output = json!({"rows":rows,"hasNext":rows.len()==500,"truncated":false,"readOnly":true,"pendingTransaction":self.pending});
        output["columns"] = json!(names);
        self.prepare_result(cfg, i, &stmt, &mut output).await;
        if page == 1 {
            self.rows[i] = rows
        }
        if refresh {
            output["columns"] = json!(names);
            output["statement"] = json!(i + 1);
            output["part"] = json!(1);
            output["summary"] = stmt["summary"].clone();
            output["sql"] = stmt["originalSql"].clone();
            output["autoLimit"] = json!(500);
            output["refreshable"] = json!(true);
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
        let stmt = self.queries[i].clone();
        output["columns"] = stmt["resultColumns"].clone();
        self.prepare_result(cfg, i, &stmt, &mut output).await;
        Ok(output)
    }
    async fn query(
        &mut self,
        cfg: &Value,
        body: &Value,
        statements: Value,
        manual: bool,
        progress: Option<&Progress>,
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
        self.queries.clear();
        self.batch = uuid::Uuid::new_v4().simple().to_string();
        let mut results = vec![];
        let mut bytes = 0;
        for (i, stmt) in statements.as_array().ok_or("缺少语句")?.iter().enumerate() {
            if let Some(run) = progress {
                run.report(stmt, i)
            }
            self.queries.push(stmt.clone());
            let sql = stmt["sql"].as_str().ok_or("无效 SQL")?;
            let mut result = json!({"statement":i+1,"part":1,"summary":stmt["summary"],"sql":sql,"readOnly":true});
            let mut rows = Vec::new();
            let mut stream = (&mut self.conn).fetch_many(sql);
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
                result["hasNext"] = json!(rows.len() >= 500);
                result["refreshable"] = json!(true);
                result["sql"] = stmt["originalSql"].clone();
            }
            if result["error"].is_null() && !rows.is_empty() {
                self.queries[i]["resultColumns"] = result["columns"].clone();
                self.prepare_result(cfg, i, stmt, &mut result).await;
            }
            self.rows.push(rows);
            let error = result["error"].is_string();
            results.push(result);
            if error {
                break;
            }
            match stmt["command"].as_str() {
                Some("COMMIT" | "ROLLBACK") => self.pending = false,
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
