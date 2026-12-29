use super::{selection::Plan, *};
use ring::digest::{Context, SHA256};
use rusqlite::{params, Connection};

const BATCH: usize = 500;
const EXPIRY: i64 = 600_000;
const LIMIT: usize = 32;
fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

// The JS and native paths use one serialized worker and SQLite connection.
// Only count leases registered on that connection: a restart drops all cursors.
fn register(db: &Connection, id: &str, now: i64) -> Outcome<()> {
    db.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS redis_worker_tasks(task_id TEXT PRIMARY KEY)",
    )?;
    db.execute(
        "DELETE FROM loop_data.redis_delete_run WHERE expires<=?",
        [now],
    )?;
    db.execute("DELETE FROM temp.redis_worker_tasks WHERE task_id NOT IN (SELECT task_id FROM loop_data.redis_delete_run)",[])?;
    let active: usize = db.query_row("SELECT count(*) FROM temp.redis_worker_tasks", [], |r| {
        r.get(0)
    })?;
    if active >= LIMIT {
        return Err(Failure(400, "删除任务过多，请先结束已有任务".into()));
    }
    db.execute(
        "INSERT INTO loop_data.redis_delete_run(task_id,expires) VALUES(?,?)",
        params![id, now + EXPIRY],
    )?;
    db.execute("INSERT INTO temp.redis_worker_tasks VALUES(?)", [id])?;
    Ok(())
}

fn identity(cfg: &Value, db: Option<u64>) -> (Value, &str) {
    let delimiter = cfg["keyDelimiter"]
        .as_str()
        .map(trim_key)
        .filter(|s| !s.is_empty())
        .unwrap_or(":");
    (
        json!([
            cfg["host"],
            cfg["port"],
            cfg["tls"],
            cfg["username"],
            db.or_else(|| cfg["db"].as_u64()),
            delimiter
        ]),
        delimiter,
    )
}

pub(in crate::storage::redis) struct Task {
    scope: String,
    target: Value,
    plan: Plan,
    expires: i64,
    cursor: String,
    offset: usize,
    scanned: usize,
    deleted: u64,
    skipped: usize,
}

fn reserve(db: &Connection, id: &str, chunk: &[&str]) -> Outcome<Vec<String>> {
    let mut names = HashMap::with_capacity(chunk.len());
    let mut hashes = Vec::with_capacity(chunk.len());
    for &name in chunk {
        let mut hash = Context::new(&SHA256);
        hash.update(id.as_bytes());
        hash.update(b":");
        hash.update(name.as_bytes());
        use std::fmt::Write;
        let mut digest = String::with_capacity(64);
        for byte in hash.finish().as_ref() {
            write!(&mut digest, "{byte:02x}").unwrap();
        }
        if names.insert(digest.clone(), name).is_none() {
            hashes.push(digest);
        }
    }
    // Reserve before the write. Never retry ambiguous outcomes, including
    // when SCAN returns the same key after a concurrent reinsertion.
    let mut stmt = db.prepare_cached(
        "INSERT OR IGNORE INTO loop_data.redis_delete_seen(task_id,key_hash)
        SELECT ?,value FROM json_each(?) RETURNING key_hash",
    )?;
    let rows = stmt.query_map(params![id, json!(hashes).to_string()], |row| {
        row.get::<_, String>(0)
    })?;
    rows.map(|row| {
        names
            .get(&row?)
            .map(|s| s.to_string())
            .ok_or_else(|| Failure(500, "删除记录无效".into()))
    })
    .collect()
}

impl Task {
    fn step(&mut self, db: &Connection, id: &str, client: &Client) -> Outcome<bool> {
        let page;
        let keys = if let Some(pattern) = &self.plan.pattern {
            let mut conn = client.conn.clone();
            let (next, batch): (String, Vec<Vec<u8>>) = client.timer.timed(async {
                Ok(redis::cmd("SCAN")
                    .arg(&self.cursor)
                    .arg("MATCH")
                    .arg(pattern)
                    .arg("COUNT")
                    .arg(BATCH)
                    .query_async(&mut conn)
                    .await?)
            })?;
            page = super::super::scan_keys(batch).map_err(|e| e.to_string())?;
            self.cursor = next;
            &page[..]
        } else {
            let start = self.offset;
            self.offset = (start + BATCH).min(self.plan.explicit.len());
            &self.plan.explicit[start..self.offset]
        };
        self.scanned += keys.len();
        let candidates: Vec<_> = keys
            .iter()
            .filter(|k| self.plan.selected(k))
            .map(String::as_str)
            .collect();
        for chunk in candidates.chunks(BATCH) {
            let names = reserve(db, id, chunk)?;
            self.skipped += chunk.len() - names.len();
            if !names.is_empty() {
                self.deleted += client
                    .run("unlink", names)?
                    .as_u64()
                    .ok_or("无效的删除结果".to_owned())?;
            }
        }
        Ok(self.cursor == "0" && self.offset >= self.plan.explicit.len())
    }
    fn progress(&self, id: &str, done: bool, stopped: bool, error: Option<String>) -> Value {
        let mut result = json!({"taskId":id,"done":done,"stopped":stopped,"scanned":self.scanned,"deleted":self.deleted,"skipped":self.skipped});
        if let Some(error) = error {
            result["error"] = Value::String(error);
        }
        result
    }
}

// Decode each segment once, just like the compatibility router. An encoded
// slash must never turn an unknown endpoint into a valid destructive route.
pub(super) fn route(path: &str) -> Option<(std::borrow::Cow<'_, str>, bool)> {
    let mut parts = path
        .strip_suffix('/')
        .unwrap_or(path)
        .split('/')
        .map(|s| percent_encoding::percent_decode_str(s).decode_utf8().ok());
    if parts.next()?? != "redis" || parts.next()?? != "connections" {
        return None;
    }
    let id = parts.next()??;
    if parts.next()?? != "keys" {
        return None;
    }
    let folder = match parts.next()??.as_ref() {
        "delete-task" => false,
        "delete-folder" => true,
        _ => return None,
    };
    parts.next().is_none().then_some((id, folder))
}

pub(super) fn execute(
    worker: &Worker,
    material: &str,
    scope: &str,
    target: Target,
    body: &Value,
    folder: bool,
) -> Outcome<Value> {
    let db = &worker.host.db;
    let mut tasks = worker.host.clients.tasks.borrow_mut();
    let time = now();
    tasks.retain(|_, t| t.expires > time);
    let load = || credentials(db, &Crypto::default(), material, target.id);
    let action = body["action"].as_str().unwrap_or_default();
    let (id, mut task) = if folder || action == "start" {
        let cfg = load()?;
        let (identity, delimiter) = identity(&cfg, target.db);
        let input;
        let selection = if folder {
            let mut selection = json!({"folders":[{"path":body["prefixPath"],"selected":true}]});
            if let Some(filter) = body.get("filterPattern") {
                selection["filterPattern"] = filter.clone();
            }
            input = selection;
            &input
        } else {
            body
        };
        let plan = Plan::new(selection, delimiter)?;
        let id = uuid::Uuid::new_v4().to_string();
        register(db, &id, time)?;
        let task = Task {
            scope: scope.into(),
            target: identity,
            plan,
            expires: time + EXPIRY,
            cursor: "0".into(),
            offset: 0,
            scanned: 0,
            deleted: 0,
            skipped: 0,
        };
        if !folder {
            let result = task.progress(&id, false, false, None);
            tasks.insert(id, task);
            return Ok(result);
        }
        (id, task)
    } else {
        let id = body["taskId"].as_str().unwrap_or_default();
        let task = tasks.get(id).filter(|t| t.scope == scope).ok_or_else(|| {
            Failure(
                400,
                "删除任务已结束、已过期或不属于当前数据库或调用方".into(),
            )
        })?;
        match action {
            "progress" => return Ok(task.progress(id, false, false, None)),
            "stop" | "step" => (),
            _ => return Err(Failure(400, "无效的删除操作".into())),
        }
        (id.to_owned(), tasks.remove(id).unwrap())
    };
    let stop = !folder && action == "stop";
    let result = (|| -> Outcome<bool> {
        if stop {
            return Ok(true);
        }
        let cfg = load()?;
        if identity(&cfg, target.db).0 != task.target {
            return Err("连接或分隔符已变化，已停止删除".to_owned().into());
        }
        task.expires = time + EXPIRY;
        if db.execute(
            "UPDATE loop_data.redis_delete_run SET expires=? WHERE task_id=? AND expires>?",
            params![task.expires, id, time],
        )? == 0
        {
            return Err("删除任务已过期，已停止删除".to_owned().into());
        }
        let timer = Clients::default();
        let client = Client::open(&timer, &cfg, target.db)?;
        loop {
            let done = task.step(db, &id, &client)?;
            if done || !folder {
                return Ok(done);
            }
        }
    })();
    if matches!(result, Ok(false)) {
        let progress = task.progress(&id, false, false, None);
        tasks.insert(id, task);
        return Ok(progress);
    }
    db.execute(
        "DELETE FROM loop_data.redis_delete_run WHERE task_id=?",
        [&id],
    )?;
    if folder {
        result?;
        return Ok(json!({"deleted":task.deleted}));
    }
    Ok(task.progress(
        &id,
        true,
        stop || result.is_err(),
        result.err().map(|e| e.1),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn task_route_decodes_without_converting_escaped_slashes() {
        assert_eq!(
            route("redis/connections/12%3A%3Adb%3A2/%6beys/delete-task/"),
            Some(("12::db:2".into(), false))
        );
        assert!(route("redis/connections/12/keys%2Fdelete-task").is_none());
        assert!(route("redis/connections/12/keys/delete-task//").is_none());
    }

    #[test]
    fn leases_and_reservations_are_task_and_worker_scoped() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON; ATTACH DATABASE ':memory:' AS loop_data;")
            .unwrap();
        db.execute_batch(include_str!("../../loop_data.sql"))
            .unwrap();
        for i in 0..LIMIT {
            register(&db, &i.to_string(), 100).unwrap();
        }
        assert_eq!(register(&db, "overflow", 200).unwrap_err().0, 400);
        assert_eq!(reserve(&db, "0", &["a", "a", "b"]).unwrap(), ["a", "b"]);
        assert!(reserve(&db, "0", &["a"]).unwrap().is_empty());
        assert_eq!(reserve(&db, "1", &["a"]).unwrap(), ["a"]);
        db.execute("DROP TABLE temp.redis_worker_tasks", [])
            .unwrap();
        register(&db, "new", 300).unwrap();
        register(&db, "later", 100 + EXPIRY).unwrap();
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM loop_data.redis_delete_seen",
                [],
                |r| r.get::<_, usize>(0)
            )
            .unwrap(),
            0
        );
    }
}
