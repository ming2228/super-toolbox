use redis::{aio::MultiplexedConnection, cmd, ConnectionAddr, ConnectionInfo, RedisConnectionInfo};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    time::{Duration, Instant},
};

mod native;
pub(super) fn primary(input: &Value) -> bool {
    input["area"] == "redis"
        || input["op"] == "overview"
        || input["path"].as_str().is_some_and(|p| {
            p.starts_with("redis/")
                || matches!(p, "vault/redis-selected-dbs" | "vault/redis-key-filter")
        })
}
pub(super) fn dispatch(worker: &mut super::Worker, input: &Value) -> Result<Value, String> {
    match native::execute(worker, input) {
        Some(packet) => Ok(packet),
        None => worker.call(input),
    }
}

type Error = Box<dyn std::error::Error + Send + Sync>;
#[derive(Default)]
pub struct Clients {
    tasks: RefCell<std::collections::HashMap<String, native::deletion::Task>>,
    connections: RefCell<Vec<MultiplexedConnection>>,
    started: RefCell<Option<Instant>>,
}
fn value(v: redis::Value) -> Result<Value, Error> {
    use redis::Value::*;
    Ok(match v {
        Nil => Value::Null,
        Int(n) => json!(n),
        Okay => json!("OK"),
        SimpleString(s) => json!(s),
        BulkString(s) => json!(String::from_utf8_lossy(&s)),
        Array(a) => Value::Array(a.into_iter().map(value).collect::<Result<_, _>>()?),
        _ => return Err("Redis 响应格式不支持".into()),
    })
}

// A timeout or ACL error must never trigger a second delete: the key might
// already have been removed and recreated by another client.
fn unknown_unlink(error: &redis::RedisError) -> bool {
    if error.code() != Some("ERR") {
        return false;
    }
    let Some(reason) = error.detail().and_then(|s| s.split(',').next()) else {
        return false;
    };
    matches!(
        reason.trim().to_ascii_lowercase().as_str(),
        "unknown command 'unlink'" | "unknown command \"unlink\"" | "unknown command `unlink`"
    )
}

// Preserve list indices. Invalid bytes cannot equal any UTF-8 LREM target or marker.
fn list_for_delete(rows: Vec<Vec<u8>>) -> Value {
    Value::Array(
        rows.into_iter()
            .map(|bytes| String::from_utf8(bytes).map_or(Value::Null, Value::String))
            .collect(),
    )
}

fn scan_keys(batch: Vec<Vec<u8>>) -> Result<Vec<String>, Error> {
    batch
        .into_iter()
        .map(|key| {
            String::from_utf8(key)
                .map_err(|_| "扫描到非 UTF-8 的 Key，已停止操作，避免误删同名文本 Key".into())
        })
        .collect()
}

// SET XX alone can overwrite a collection recreated between TYPE and SET.
const UPDATE_STRING: &str = r#"
local kind = redis.call("TYPE", KEYS[1]).ok
if kind == "none" then return false end
if kind ~= "string" then return redis.error_reply("ERR Key 类型已变更，请刷新后重试") end
local result = redis.pcall("SET", KEYS[1], ARGV[1], unpack(ARGV, 2))
if ARGV[3] ~= "KEEPTTL" or type(result) ~= "table" or result.err ~= "ERR syntax error" then
    return result
end
-- Redis before 6.0 rejects KEEPTTL.
local ttl = redis.call("PTTL", KEYS[1])
if ttl == -2 then return false end
if ttl == -1 then return redis.call("SET", KEYS[1], ARGV[1], "XX") end
return redis.call("SET", KEYS[1], ARGV[1], "XX", "PX", math.max(1, ttl))
"#;

fn eval_rejected(error: &redis::RedisError) -> bool {
    let detail = error.detail().unwrap_or_default().to_ascii_lowercase();
    let detail = detail.replace(['`', '"'], "'");
    match error.code() {
        Some("ERR") => detail.split(',').next() == Some("unknown command 'eval'"),
        Some("NOPERM") => {
            detail.contains("run the 'eval' command")
                || detail.contains("execute the 'eval' command")
        }
        _ => false,
    }
}

async fn watched_update(
    conn: &mut MultiplexedConnection,
    key: &str,
    bytes: &[u8],
    options: &[String],
    legacy: bool,
) -> Result<redis::Value, Error> {
    cmd("WATCH").arg(key).query_async::<()>(conn).await?;
    let kind = cmd("TYPE").arg(key).query_async::<String>(conn).await?;
    if kind != "string" {
        cmd("UNWATCH").query_async::<()>(conn).await?;
        if kind == "none" {
            return Ok(redis::Value::Nil);
        }
        return Err("Key 类型已变更，请刷新后重试".into());
    }
    let mut set = cmd("SET");
    set.arg(key).arg(bytes);
    if legacy {
        let ttl = cmd("PTTL").arg(key).query_async::<i64>(conn).await?;
        set.arg("XX");
        if ttl >= 0 {
            set.arg("PX").arg(ttl.max(1));
        }
    } else {
        set.arg(options);
    }
    // Issue MULTI separately. If ACL denies it, no write must reach Redis.
    cmd("MULTI").query_async::<()>(conn).await?;
    let queued = set.query_async::<String>(conn).await;
    if !matches!(queued.as_deref(), Ok("QUEUED")) {
        cmd("DISCARD").query_async::<()>(conn).await?;
        queued?;
        return Err("Redis 写入未进入事务".into());
    }
    match cmd("EXEC").query_async::<redis::Value>(conn).await? {
        redis::Value::Nil => Err("Key 已变更，请刷新后重试".into()),
        redis::Value::Array(mut replies) if replies.len() == 1 => Ok(replies.remove(0)),
        _ => Err("Redis 事务响应无效".into()),
    }
}

fn unsupported_keep_ttl(options: &[String], error: &redis::RedisError) -> bool {
    options == ["XX", "KEEPTTL"]
        && error.code() == Some("ERR")
        && error.detail() == Some("syntax error")
}

fn decode_hex(text: &str) -> Result<Vec<u8>, Error> {
    if text.len() % 2 != 0 || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Hex 数据必须由完整的十六进制字节组成".into());
    }
    Ok((0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16))
        .collect::<Result<Vec<_>, _>>()?)
}

impl Clients {
    pub fn clear(&self) {
        self.connections.borrow_mut().clear();
        self.started.take();
    }
    pub fn run(&self, id: u32, name: &str, raw: &str) -> Result<Value, String> {
        self.timed(self.command(id, name, raw))
    }

    fn timed<T>(
        &self,
        command: impl std::future::Future<Output = Result<T, Error>>,
    ) -> Result<T, String> {
        let elapsed = self
            .started
            .borrow_mut()
            .get_or_insert_with(Instant::now)
            .elapsed();
        let left = Duration::from_secs(15)
            .checked_sub(elapsed)
            .ok_or("Redis 操作超时")?;
        tokio::runtime::Handle::current().block_on(async {
            tokio::time::timeout(left.min(Duration::from_secs(5)), command)
                .await
                .map_err(|_| "Redis 命令超时".to_string())?
                .map_err(|e| e.to_string())
        })
    }
    async fn connect(cfg: &Value) -> Result<MultiplexedConnection, Error> {
        let host = cfg["host"].as_str().ok_or("主机无效")?.to_string();
        let port = u16::try_from(cfg["port"].as_u64().ok_or("端口无效")?)?;
        let client = redis::Client::open(ConnectionInfo {
            addr: if cfg["tls"] == true {
                ConnectionAddr::TcpTls {
                    host,
                    port,
                    insecure: false,
                    tls_params: None,
                }
            } else {
                ConnectionAddr::Tcp(host, port)
            },
            redis: RedisConnectionInfo {
                db: cfg["db"].as_i64().unwrap_or_default(),
                username: cfg["username"].as_str().map(str::to_owned),
                password: cfg["password"].as_str().map(str::to_owned),
                ..Default::default()
            },
        })?;
        let connection = client.get_multiplexed_async_connection().await?;
        Ok(connection)
    }
    async fn command(&self, id: u32, name: &str, raw: &str) -> Result<Value, Error> {
        if name == "connect" {
            let cfg: Value = serde_json::from_str(raw)?;
            let connection = Self::connect(&cfg).await?;
            let mut list = self.connections.borrow_mut();
            list.push(connection);
            return Ok(json!(list.len()));
        }
        let mut conn = self
            .connections
            .borrow()
            .get(id as usize - 1)
            .ok_or("无效的 Redis 连接")?
            .clone();
        if name == "pipeline" {
            let mut pipeline = redis::pipe();
            for args in serde_json::from_str::<Vec<Vec<String>>>(raw)? {
                let (first, rest) = args.split_first().ok_or("命令为空")?;
                pipeline.cmd(first).arg(rest);
            }
            return value(pipeline.query_async(&mut conn).await?);
        }
        let args: Vec<String> = serde_json::from_str(raw)?;
        Self::execute(conn, name, args).await
    }

    async fn execute(
        mut conn: MultiplexedConnection,
        name: &str,
        args: Vec<String>,
    ) -> Result<Value, Error> {
        if matches!(name, "set" | "setHex") {
            let [key, input, options @ ..] = args.as_slice() else {
                return Err("缺少 Key 或写入数据".into());
            };
            let decoded;
            let bytes = if name == "setHex" {
                decoded = decode_hex(input)?;
                decoded.as_slice()
            } else {
                input.as_bytes()
            };
            if options.first().is_some_and(|option| option == "XX") {
                let result = cmd("EVAL")
                    .arg(UPDATE_STRING)
                    .arg(1)
                    .arg(key)
                    .arg(bytes)
                    .arg(options)
                    .query_async::<redis::Value>(&mut conn)
                    .await;
                match result {
                    Err(error) if eval_rejected(&error) => {}
                    result => return value(result?),
                }
                let watched = watched_update(&mut conn, key, bytes, options, false).await;
                let legacy = watched
                    .as_ref()
                    .err()
                    .and_then(|err| err.downcast_ref::<redis::RedisError>())
                    .is_some_and(|e| unsupported_keep_ttl(options, e));
                if legacy {
                    return value(watched_update(&mut conn, key, bytes, options, true).await?);
                }
                return value(watched?);
            }
            return value(
                cmd("SET")
                    .arg(key)
                    .arg(bytes)
                    .arg(options)
                    .query_async(&mut conn)
                    .await?,
            );
        }
        if name == "lrangeForDelete" {
            let rows = cmd("LRANGE").arg(args).query_async(&mut conn).await?;
            return Ok(list_for_delete(rows));
        }
        // Any scanned key may be reused in a later exact-key mutation.
        if matches!(name, "scan" | "scanForDelete") {
            let (cursor, batch): (String, Vec<Vec<u8>>) =
                cmd("SCAN").arg(args).query_async(&mut conn).await?;
            return Ok(json!([cursor, scan_keys(batch)?]));
        }
        if name == "unlink" {
            let deleted = match cmd("UNLINK").arg(&args).query_async::<u64>(&mut conn).await {
                Err(error) if unknown_unlink(&error) => {
                    cmd("DEL").arg(args).query_async::<u64>(&mut conn).await?
                }
                result => result?,
            };
            return Ok(json!(deleted));
        }
        let result = cmd(name)
            .arg(args)
            .query_async::<redis::Value>(&mut conn)
            .await?;
        if name == "get" {
            if let redis::Value::BulkString(bytes) = result {
                return Ok(match String::from_utf8(bytes) {
                    Ok(text) => json!({"valid":true,"text":text}),
                    Err(e) => {
                        json!({"valid":false,"text":e.as_bytes().iter().map(|b|format!("{b:02x}")).collect::<String>()})
                    }
                });
            }
        }
        value(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unlink_fallback_requires_explicit_unknown_command() {
        let error = |detail: &str| {
            redis::RedisError::from((redis::ErrorKind::ResponseError, "Redis", detail.to_owned()))
        };
        assert!(unknown_unlink(&error("unknown command 'UNLINK'")));
        assert!(unknown_unlink(&error(
            "unknown command 'unlink', with args beginning with: 'item'"
        )));
        assert!(!unknown_unlink(&error(
            "unknown command 'OTHER', with args beginning with: 'UNLINK'"
        )));
        assert!(!unknown_unlink(&error(
            "NOPERM command 'UNLINK' is not allowed"
        )));
        assert!(!unknown_unlink(&error("UNLINK timeout")));
    }

    #[test]
    fn watch_fallback_only_for_rejected_eval() {
        let rejected = |raw: &[u8]| {
            eval_rejected(
                &redis::parse_redis_value(raw)
                    .and_then(redis::Value::extract_error)
                    .unwrap_err(),
            )
        };
        assert!(rejected(
            b"-ERR unknown command 'EVAL', with args beginning with:\r\n"
        ));
        assert!(rejected(
            b"-NOPERM this user has no permissions to run the 'eval' command\r\n"
        ));
        assert!(!rejected(
            b"-NOPERM this user has no permissions to run the 'set' command\r\n"
        ));
        assert!(!rejected(b"-ERR Error running script\r\n"));
        assert!(!rejected(
            b"-ERR unknown command 'OTHER', with args beginning with: 'EVAL'\r\n"
        ));
    }

    #[test]
    fn legacy_update_only_retries_rejected_keep_ttl_syntax() {
        let syntax = redis::parse_redis_value(b"-ERR syntax error\r\n")
            .and_then(redis::Value::extract_error)
            .unwrap_err();
        let options = ["XX".into(), "KEEPTTL".into()];
        assert!(unsupported_keep_ttl(&options, &syntax));
        assert!(!unsupported_keep_ttl(&["NX".into()], &syntax));
        let denied = redis::parse_redis_value(b"-NOPERM permission denied\r\n")
            .and_then(redis::Value::extract_error)
            .unwrap_err();
        assert!(!unsupported_keep_ttl(&options, &denied));
        let timeout = redis::RedisError::from(std::io::Error::from(std::io::ErrorKind::TimedOut));
        assert!(!unsupported_keep_ttl(&options, &timeout));
    }

    #[test]
    fn hex_writes_use_original_bytes() {
        assert_eq!(decode_hex("FF0080ab").unwrap(), [255, 0, 128, 171]);
        assert!(decode_hex("").unwrap().is_empty());
        for bad in ["a", "fg", "+1", "你好"] {
            assert!(decode_hex(bad).is_err());
        }
    }

    #[test]
    fn list_delete_distinguishes_replacement_text_from_invalid_bytes() {
        let rows = vec![vec![0xff], "\u{fffd}".as_bytes().to_vec(), vec![]];
        assert_eq!(list_for_delete(rows), json!([null, "\u{fffd}", ""]));
    }

    #[test]
    fn scan_rejects_lossy_key_names() {
        let text = "键:\u{fffd}".as_bytes().to_vec();
        assert_eq!(scan_keys(vec![text.clone()]).unwrap(), ["键:\u{fffd}"]);
        let mut invalid = "键:".as_bytes().to_vec();
        invalid.push(0xff);
        assert_eq!(String::from_utf8_lossy(&invalid), "键:\u{fffd}");
        assert!(scan_keys(vec![text, invalid]).is_err());
    }
}

// HTTP reads normally use http::redis_client directly. Cover the JS fallback
// (including encoded segments and trailing slashes) as well as MCP tools.
pub(super) fn handles(input: &Value) -> bool {
    if input["op"] == "mcp" {
        return input["body"]["method"] == "tools/call"
            && input["body"]["params"]["name"]
                .as_str()
                .is_some_and(|name| name.starts_with("redis_"));
    }
    let Some(path) = input["path"].as_str() else {
        return false;
    };
    let mut parts = path
        .split('/')
        .map(|s| percent_encoding::percent_decode_str(s).decode_utf8_lossy());
    if parts.next().as_deref() != Some("redis") {
        return false;
    }
    match parts.next().as_deref() {
        Some("batch") => true,
        Some("connections") => {
            let id = parts.next();
            id.as_deref() == Some("test")
                || matches!(parts.next().as_deref(), Some("keys" | "overview" | "test"))
        }
        _ => false,
    }
}

// One lazy queue per workspace keeps delete-task cursors and mutation order
// together. Never retry submission, even when a worker exits without a reply.
pub(super) struct Worker {
    dir: std::path::PathBuf,
    key: super::Key,
    slot: std::sync::Arc<tokio::sync::Mutex<Option<(super::Queue, Instant)>>>,
}

impl Worker {
    pub(super) fn new(dir: std::path::PathBuf, key: super::Key) -> Self {
        Self {
            dir,
            key,
            slot: Default::default(),
        }
    }

    pub(super) async fn submit(&self, input: Value) -> Result<Value, String> {
        // A live folder deletion spans requests. Other operations have no
        // session state and can release the extra VM after two idle minutes.
        let task = input["path"].as_str().is_some_and(|p| {
            percent_encoding::percent_decode_str(p)
                .decode_utf8_lossy()
                .trim_end_matches('/')
                .ends_with("/delete-task")
        }) || input["body"]["params"]["name"]
            .as_str()
            .is_some_and(|name| name.starts_with("redis_delete_"));
        let keep = Duration::from_secs(if task { 11 * 60 } else { 120 });
        let mut slot = self.slot.lock().await;
        if slot.as_ref().is_none_or(|(q, _)| q.0.is_closed()) {
            let dir = self.dir.clone();
            let key = self.key.clone();
            let queue = tokio::task::spawn_blocking(move || {
                super::Queue::start(dir, false, Some(key), super::WorkerKind::Redis)
            })
            .await
            .map_err(|_| "Redis 线程启动失败")??;
            *slot = Some((queue, Instant::now()));
            let weak = std::sync::Arc::downgrade(&self.slot);
            tokio::spawn(async move {
                let idle = Duration::from_secs(60);
                loop {
                    tokio::time::sleep(idle).await;
                    let Some(slot) = weak.upgrade() else { break };
                    let mut slot = slot.lock().await;
                    if slot.as_ref().is_none_or(|(q, until)| {
                        q.0.strong_count() == 1 && Instant::now() >= *until
                    }) {
                        *slot = None;
                        break;
                    }
                }
            });
        }
        let (queue, until) = slot.as_mut().unwrap();
        *until = (*until).max(Instant::now() + keep);
        let queue = queue.clone();
        drop(slot);
        let result = queue.request(input, None, None, Some(queue.clone())).await;
        if let Some((_, until)) = self.slot.lock().await.as_mut() {
            *until = (*until).max(Instant::now() + keep);
        }
        result.map(|reply| reply.packet)
    }
}
