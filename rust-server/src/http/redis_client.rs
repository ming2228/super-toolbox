use redis::{cmd, ConnectionAddr, ConnectionInfo, RedisConnectionInfo};
use serde_json::{json, Value};
use std::collections::HashMap;
mod keys;
mod pool;
pub(super) use pool::{clear, clear_account};
type Error = Box<dyn std::error::Error + Send + Sync>;
pub async fn run(
    cfg: Value,
    action: &str,
    q: &HashMap<String, String>,
    body: &Value,
) -> Result<Value, Error> {
    let host = cfg["host"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or("缺少主机")?
        .to_owned();
    let port = u16::try_from(cfg["port"].as_u64().ok_or("无效端口")?)?;
    let auth = |k: &str| cfg[k].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    let info = ConnectionInfo {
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
            db: cfg["db"].as_i64().unwrap_or(0),
            username: auth("username"),
            password: auth("password"),
            ..Default::default()
        },
    };
    let (conn, lease) = pool::acquire(&cfg, info.clone(), action).await?;
    let result = read(conn, &cfg, action, q, body).await;
    if let Err(error) = &result {
        if lease.on_error(error) && action != "test" {
            // Only this dispatcher's read-only operations may be retried.
            let (conn, retry) = pool::acquire(&cfg, info, action).await?;
            return read(conn, &cfg, action, q, body)
                .await
                .inspect_err(|error| {
                    retry.on_error(error);
                });
        }
    }
    result
}

// Managed instances can restrict INFO independently of data access.
fn overview_info(reply: &redis::Value) -> Result<Option<String>, Error> {
    match reply {
        redis::Value::ServerError(err) => {
            let disabled = err.code() == "ERR"
                && err.details().is_some_and(|detail| {
                    let message = detail.to_ascii_lowercase();
                    message.starts_with("unknown command")
                        || message.starts_with("unsupported command")
                });
            if err.code() == "NOPERM" || disabled {
                return Ok(None);
            }
            Err(redis::RedisError::from(err.clone()).into())
        }
        redis::Value::BulkString(bytes) => Ok(Some(String::from_utf8_lossy(bytes).into_owned())),
        _ => Ok(Some(redis::from_redis_value(reply)?)),
    }
}

async fn read(
    mut conn: redis::aio::MultiplexedConnection,
    cfg: &Value,
    action: &str,
    q: &HashMap<String, String>,
    body: &Value,
) -> Result<Value, Error> {
    match action {
        "test" => {
            cmd("PING").query_async::<String>(&mut conn).await?;
            Ok(json!({"ok":true}))
        }
        "overview" => {
            let mut pipeline = redis::pipe();
            pipeline
                .cmd("INFO")
                .cmd("CONFIG")
                .arg("GET")
                .arg("databases");
            let replies = conn.send_packed_commands(&pipeline, 0, 2).await?;
            let [info, config] = replies.as_slice() else {
                return Err("Redis 概览响应不完整".into());
            };
            let info = overview_info(info)?;
            // CONFIG may be disabled on managed Redis servers.
            let config = redis::from_redis_value::<Vec<String>>(config).ok();
            Ok(json!({"info":info,"config":config}))
        }
        "keys/scan" | "keys/scan-tree" => {
            keys::scan(&mut conn, cfg, body, action == "keys/scan-tree").await
        }
        "keys/memory" => keys::memory(&mut conn, body).await,
        "keys/detail" | "keys/ttl" => {
            let key = q.get("key").ok_or("缺少 Key")?;
            let (kind, ttl): (String, i64) = redis::pipe()
                .cmd("TYPE")
                .arg(key)
                .cmd("TTL")
                .arg(key)
                .query_async(&mut conn)
                .await?;
            if action == "keys/ttl" {
                return Ok(json!({"key":key,"ttl":ttl,"exists":kind!="none"}));
            }
            let mut encoding = "utf8";
            let value = match kind.as_str() {
                "string" => {
                    let bytes: Vec<u8> = cmd("GET").arg(key).query_async(&mut conn).await?;
                    match String::from_utf8(bytes) {
                        Ok(v) => json!(v),
                        Err(e) => {
                            encoding = "binary";
                            json!(e
                                .as_bytes()
                                .iter()
                                .map(|b| format!("{b:02x}"))
                                .collect::<String>())
                        }
                    }
                }
                "hash" => json!(
                    cmd("HGETALL")
                        .arg(key)
                        .query_async::<HashMap<String, String>>(&mut conn)
                        .await?
                ),
                "list" => json!(
                    cmd("LRANGE")
                        .arg(key)
                        .arg(0)
                        .arg(-1)
                        .query_async::<Vec<String>>(&mut conn)
                        .await?
                ),
                "set" => json!(
                    cmd("SMEMBERS")
                        .arg(key)
                        .query_async::<Vec<String>>(&mut conn)
                        .await?
                ),
                "zset" => Value::Array(
                    cmd("ZRANGE")
                        .arg(key)
                        .arg(0)
                        .arg(-1)
                        .arg("WITHSCORES")
                        .query_async::<Vec<(String, f64)>>(&mut conn)
                        .await?
                        .into_iter()
                        .map(|(member, score)| json!({"member":member,"score":score}))
                        .collect(),
                ),
                _ => return Err("Key 不存在或类型不支持".into()),
            };
            Ok(json!({"key":key,"type":kind,"ttl":ttl,"value":value,"encoding":encoding}))
        }
        _ => Err("未支持的 Redis 操作".into()),
    }
}

#[cfg(test)]
mod overview_tests {
    use super::overview_info;
    use redis::parse_redis_value;

    #[test]
    fn restricted_info_is_optional_but_auth_and_service_errors_propagate() {
        for reply in [
            "-NOPERM cannot run info",
            "-ERR unknown command 'INFO'",
            "-ERR unsupported command INFO",
        ] {
            let value = parse_redis_value(format!("{reply}\r\n").as_bytes()).unwrap();
            assert_eq!(overview_info(&value).unwrap(), None);
        }
        for reply in [
            "-NOAUTH Authentication required",
            "-LOADING please wait",
            "-ERR other error",
        ] {
            let value = parse_redis_value(format!("{reply}\r\n").as_bytes()).unwrap();
            assert!(overview_info(&value).is_err());
        }
    }

    #[test]
    fn non_utf8_metadata_preserves_keyspace_lines() {
        let value =
            redis::Value::BulkString(b"meta:\xff\r\n# Keyspace\r\ndb0:keys=1,expires=0".to_vec());
        assert!(overview_info(&value)
            .unwrap()
            .unwrap()
            .contains("db0:keys=1"));
    }
}
