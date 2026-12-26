//! A console run belongs to a workspace and a single editor session. The
//! HTTP request that submitted it does not own the MySQL connection.
use super::super::query_watch::Watch;
use super::{mysql, AsyncMutex, Duration, Error, MySqlConnection, Slot, Workbench};
use crate::guardian::Registration;
use serde_json::{json, Value};
use sqlx::Executor;
use std::{
    borrow::Cow,
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock, Weak,
    },
};

type Key = (String, String, String);
pub(super) type Registry = Arc<Mutex<HashMap<Key, Arc<Job>>>>;
type Outcome = Result<Value, String>;
#[derive(serde::Serialize, serde::Deserialize)]
struct Target {
    cfg: Value,
    thread: u64,
    server: String,
    marker: String,
}

#[derive(Default)]
pub(super) struct Job {
    watch: Watch,
    retained: bool,
    stop: AtomicBool,
    finished: AtomicBool,
    closed: AtomicBool,
    marker: String,
    target: AsyncMutex<Option<(Target, Registration)>>,
    slot: OnceLock<Weak<AsyncMutex<Option<super::Session>>>>,
    result: OnceLock<Outcome>,
    worker: OnceLock<tokio::task::AbortHandle>,
}

// Only tag the wire SQL. History, replay tokens and result labels use the original.
pub(super) fn statement<'a>(job: Option<&Job>, sql: &'a str) -> Cow<'a, str> {
    match job {
        Some(job) => Cow::Owned(format!("{} {sql}", job.marker)),
        None => Cow::Borrowed(sql),
    }
}

pub(crate) async fn kill_orphan(target: Value) {
    let Ok(target) = serde_json::from_value::<Target>(target) else {
        return;
    };
    if target.marker.is_empty() {
        return;
    }
    // A lost socket may leave the statement running. The same account can see
    // its own statements without PROCESS. Fail closed if a proxy strips tags.
    let kill = async {
        let mut control = mysql::connect(&target.cfg).await?;
        let (own, server) = identity(&mut control).await?;
        if own == target.thread || server != target.server {
            return Ok::<(), Error>(());
        }
        for attempt in 0..3 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(75)).await;
            }
            // Compare on the server so no other session's SQL leaves MySQL.
            let matching = sqlx::query(
                "SELECT 1 FROM information_schema.PROCESSLIST WHERE ID = ? \
                 AND CAST(LEFT(INFO, ?) AS BINARY) = CAST(? AS BINARY)",
            )
            .bind(target.thread)
            .bind(target.marker.len() as u64)
            .bind(&target.marker)
            .fetch_optional(&mut control)
            .await?;
            if matching.is_some() {
                control
                    .execute(format!("KILL QUERY {}", target.thread).as_str())
                    .await?;
                break;
            }
        }
        Ok(())
    };
    let _ = tokio::time::timeout(Duration::from_secs(8), kill).await;
}

async fn identity(conn: &mut MySqlConnection) -> Result<(u64, String), Error> {
    let text = sqlx::query(
        "SELECT CONCAT(CONNECTION_ID(), ':', @@server_id, ':', @@hostname, ':', @@port)",
    )
    .try_map(mysql::first_text)
    .fetch_one(conn)
    .await?;
    let (id, server) = text.split_once(':').ok_or("无法确认 MySQL 会话")?;
    Ok((id.parse()?, server.to_owned()))
}

impl Job {
    fn new() -> Self {
        Self {
            marker: format!("/*nt-{}*/", uuid::Uuid::new_v4().simple()),
            ..Self::default()
        }
    }

    pub(super) fn stopped(&self) -> bool {
        self.stop.load(Ordering::Acquire) || self.closed.load(Ordering::Acquire)
    }

    pub(super) fn bind(&self, slot: &Slot) -> Result<(), Error> {
        self.slot
            .set(Arc::downgrade(slot))
            .map_err(|_| "任务会话重复")?;
        if self.closed.load(Ordering::Acquire) {
            return Err("会话已关闭".into());
        }
        Ok(())
    }

    pub(super) async fn begin(&self, conn: &mut MySqlConnection, cfg: &Value) -> Result<(), Error> {
        let (thread, server) = identity(conn).await?;
        let mut target = self.target.lock().await;
        if self.stopped() {
            return Err("已停止执行".into());
        }
        let run = Target {
            cfg: json!({
                "host": cfg["host"], "port": cfg["port"], "user": cfg["user"],
                "password": cfg["password"], "transport": cfg["transport"],
                "sshSecret": cfg["sshSecret"],
            }),
            thread,
            server,
            marker: self.marker.clone(),
        };
        let registration = Registration::mysql_async(serde_json::to_value(&run)?)
            .await
            .map_err(|_| "无法向守护进程登记查询，已取消执行")?;
        *target = Some((run, registration));
        Ok(())
    }

    // The session slot stays locked until any in-flight KILL has finished.
    // A delayed cancellation can therefore never hit the next statement on it.
    pub(super) async fn end(&self) {
        let mut target = self.target.lock().await;
        self.finished.store(true, Ordering::Release);
        target.take();
    }

    async fn interrupt(&self) -> Result<(), Error> {
        let target = self.target.lock().await;
        if self.finished.load(Ordering::Acquire)
            || self.result.get().is_some()
            || self.stop.swap(true, Ordering::AcqRel)
        {
            return Ok(());
        }
        let Some((target, _)) = target.as_ref() else {
            return Ok(());
        };
        let kill = async {
            let mut control = mysql::connect(&target.cfg).await?;
            let (_, server) = identity(&mut control).await?;
            if server != target.server {
                return Err::<(), Error>("控制连接与查询不在同一 MySQL 实例".into());
            }
            // Never accept a connection ID from the client.
            control
                .execute(format!("KILL QUERY {}", target.thread).as_str())
                .await?;
            Ok(())
        };
        let result = tokio::time::timeout(Duration::from_secs(8), kill)
            .await
            .unwrap_or_else(|_| Err("停止查询超时".into()));
        if result.is_err() {
            self.stop.store(false, Ordering::Release)
        }
        result
    }
}

fn key(id: &str, body: &Value) -> Result<Key, Error> {
    let token = |field: &str| {
        body[field]
            .as_str()
            .filter(|v| v.len() == 32 && v.bytes().all(|b| b.is_ascii_hexdigit()))
            .map(str::to_owned)
            .ok_or("无效的查询任务标识")
    };
    Ok((id.to_owned(), token("session")?, token("runId")?))
}

impl Workbench {
    pub async fn run(
        &self,
        cfg: Value,
        op: &str,
        q: &HashMap<String, String>,
        body: &Value,
    ) -> Result<Value, Error> {
        let managed =
            body["managed"] == true && (op == "query" || op.starts_with("query/results/"));
        if op != "query/control" && !managed {
            return self.execute(cfg, op, q, body, None).await;
        }
        let key = key(cfg["id"].as_str().ok_or("缺少连接")?, body)?;
        if op == "query/control" {
            return self.control(key, body).await;
        }
        let retained = body["retainOnDisconnect"] == true;
        let job = Arc::new(Job {
            retained,
            ..Job::new()
        });
        {
            let mut runs = self.5.lock().unwrap();
            if runs.contains_key(&key) {
                return Ok(json!({"state":"running","retained":runs[&key].retained}));
            }
            if runs.len() >= 32 {
                return Err("查询任务过多，请先关闭其他查询".into());
            }
            if runs.keys().any(|k| k.0 == key.0 && k.1 == key.1) {
                return Err("当前会话仍有未接收的查询".into());
            }
            runs.insert(key.clone(), job.clone());
        }
        let (work, run, op, q, body) = (
            self.clone(),
            job.clone(),
            op.to_owned(),
            q.clone(),
            body.clone(),
        );
        let worker = tokio::spawn(async move {
            let outcome = work
                .execute(cfg, &op, &q, &body, Some(&run))
                .await
                .map_err(|e| e.to_string());
            let _ = run.result.set(outcome);
        });
        let _ = job.worker.set(worker.abort_handle());
        if retained {
            return Ok(json!({"state":"running","retained":true}));
        }
        let work = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(500)).await;
                if !work
                    .5
                    .lock()
                    .unwrap()
                    .get(&key)
                    .is_some_and(|v| Arc::ptr_eq(v, &job))
                {
                    break;
                }
                if job.watch.expired() {
                    work.detach(&key, &job, true);
                    break;
                }
            }
        });
        Ok(json!({"state":"running"}))
    }

    fn detach(&self, key: &Key, job: &Arc<Job>, close: bool) {
        let mut runs = self.5.lock().unwrap();
        if !runs.get(key).is_some_and(|j| Arc::ptr_eq(j, job)) {
            return;
        }
        runs.remove(key);
        job.watch.retire();
        if !close {
            return;
        }
        job.closed.store(true, Ordering::Release);
        let session = (key.0.clone(), key.1.clone());
        let mut sessions = self.0.lock().unwrap();
        if let Some(slot) = job.slot.get().and_then(Weak::upgrade) {
            if sessions
                .get(&session)
                .is_some_and(|s| Arc::ptr_eq(&slot, s))
            {
                sessions.remove(&session);
            }
        }
        let job = job.clone();
        tokio::spawn(async move {
            // If the auxiliary login fails or the server is unreachable,
            // discard the orphan socket rather than retain a session forever.
            let _ = job.interrupt().await;
            if let Some(worker) = job.worker.get() {
                worker.abort()
            }
        });
    }

    pub(super) fn cancel_jobs(&self, id: Option<&str>, sid: Option<&str>) {
        let jobs: Vec<_> = self
            .5
            .lock()
            .unwrap()
            .iter()
            .filter(|(k, _)| id.is_none_or(|v| v == k.0) && sid.is_none_or(|v| v == k.1))
            .map(|(k, j)| (k.clone(), j.clone()))
            .collect();
        for (key, job) in jobs {
            self.detach(&key, &job, true)
        }
    }

    async fn control(&self, key: Key, body: &Value) -> Result<Value, Error> {
        let action = body["action"].as_str().ok_or("缺少操作")?;
        let job = self.5.lock().unwrap().get(&key).cloned();
        let Some(job) = job else {
            return match action {
                "status" => Ok(json!({"state":"missing"})),
                "ack" | "close" => Ok(Value::Null),
                _ => Err("查询已结束或不存在".into()),
            };
        };
        match action {
            "ack" if job.result.get().is_some() => self.detach(&key, &job, false),
            "close" => self.detach(&key, &job, true),
            "stop" => {
                // Keep cancellation alive if the HTTP caller goes away.
                tokio::spawn(async move { job.interrupt().await }).await??;
            }
            "status" => {
                let mut state = match job.result.get() {
                    Some(Ok(result)) => json!({"state":"done","result":result}),
                    Some(Err(error)) => json!({"state":"error","error":error}),
                    None => {
                        let mut v = json!({"state":if job.stopped(){"stopping"}else{"running"}});
                        if let Some((start, progress)) = self.1.lock().unwrap().get(&key) {
                            v["progress"] = progress.clone();
                            v["progress"]["elapsedMs"] = json!(start.elapsed().as_millis());
                        }
                        if job.retained {
                            v["retained"] = json!(true)
                        } else if body["attach"] == true {
                            v["ticket"] = json!(job.watch.issue())
                        } else if job.watch.stale() {
                            v["reconnect"] = json!(true)
                        }
                        v
                    }
                };
                state["stopped"] = json!(job.stopped());
                return Ok(state);
            }
            _ => return Err("无效的任务操作".into()),
        }
        Ok(Value::Null)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_managed_statements_share_a_marker_within_one_run() {
        let sql = "/* hint */ SELECT '原文';";
        let first = Job::new();
        let next = Job::new();
        assert_eq!(statement(None, sql), sql);
        assert_eq!(
            statement(Some(&first), sql),
            format!("{} {sql}", first.marker)
        );
        assert!(statement(Some(&first), "SELECT 2").starts_with(&first.marker));
        assert!(!statement(Some(&next), sql).starts_with(&first.marker));
    }
}
