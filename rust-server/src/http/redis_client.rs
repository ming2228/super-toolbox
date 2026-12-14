use redis::{cmd, ConnectionAddr, ConnectionInfo, RedisConnectionInfo};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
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
            db: cfg["db"].as_i64().unwrap_or(0),
            username: auth("username"),
            password: auth("password"),
            ..Default::default()
        },
    })?;
    let mut conn = client.get_multiplexed_async_connection().await?;
    match action {
        "test" => {
            cmd("PING").query_async::<String>(&mut conn).await?;
            Ok(json!({"ok":true}))
        }
        "overview" => {
            let info: String = cmd("INFO").query_async(&mut conn).await?;
            let config = cmd("CONFIG")
                .arg("GET")
                .arg("databases")
                .query_async::<Vec<String>>(&mut conn)
                .await
                .ok();
            Ok(json!({"info":info,"config":config}))
        }
        "keys/scan" | "keys/scan-tree" => {
            let tree = action.ends_with("tree");
            let delim = cfg["keyDelimiter"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(":");
            let parts: Vec<&str> = body["prefixPath"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            let prefix = if parts.is_empty() {
                String::new()
            } else {
                parts.join(delim) + delim
            };
            let filter = body[if tree { "filterPattern" } else { "pattern" }]
                .as_str()
                .unwrap_or("")
                .trim();
            let pattern = if filter.contains(['*', '?', '[']) {
                filter.to_owned()
            } else {
                format!("*{filter}*")
            };
            let mut cursor = body["cursor"].as_str().unwrap_or("0").parse::<u64>()?;
            let count = body[if tree { "pageSize" } else { "count" }]
                .as_u64()
                .unwrap_or(100)
                .clamp(1, 500) as usize;
            let mut keys = vec![];
            let mut nodes = vec![];
            let mut seen = HashSet::new();
            for _ in 0..100 {
                let (next, batch): (u64, Vec<String>) = cmd("SCAN")
                    .arg(cursor)
                    .arg("MATCH")
                    .arg(&pattern)
                    .arg("COUNT")
                    .arg(count.max(100))
                    .query_async(&mut conn)
                    .await?;
                cursor = next;
                for key in batch {
                    if !tree {
                        keys.push(key);
                        continue;
                    }
                    let Some(rel) = key.strip_prefix(&prefix) else {
                        continue;
                    };
                    if let Some((name, _)) = rel.split_once(delim) {
                        if !name.is_empty() && seen.insert(name.to_owned()) {
                            nodes.push(json!({"type":"folder","name":name}));
                        }
                    } else if !rel.is_empty() {
                        let (kind, ttl): (String, i64) = redis::pipe()
                            .cmd("TYPE")
                            .arg(&key)
                            .cmd("TTL")
                            .arg(&key)
                            .query_async(&mut conn)
                            .await?;
                        nodes.push(json!({"type":"leaf","key":key,"keyType":kind,"ttl":ttl}));
                    }
                }
                if cursor == 0 || keys.len() >= count || nodes.len() >= count {
                    break;
                }
            }
            Ok(json!({"cursor":cursor.to_string(),"keys":keys,"nodes":nodes,"hasMore":cursor!=0}))
        }
        "keys/memory" => {
            let keys = body["keys"]
                .as_array()
                .filter(|ks| ks.len() <= 50)
                .ok_or("最多查询 50 个 Key")?;
            let mut items = vec![];
            for key in keys {
                let bytes = cmd("MEMORY")
                    .arg("USAGE")
                    .arg(key.as_str().ok_or("无效 Key")?)
                    .query_async::<i64>(&mut conn)
                    .await
                    .ok();
                items.push(json!({"key":key,"bytes":bytes}));
            }
            Ok(json!({"items":items}))
        }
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
