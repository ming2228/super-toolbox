use redis::{aio::MultiplexedConnection, cmd, ConnectionAddr, ConnectionInfo, RedisConnectionInfo};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    time::{Duration, Instant},
};

type Error = Box<dyn std::error::Error + Send + Sync>;
#[derive(Default)]
pub struct Clients {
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
impl Clients {
    pub fn clear(&self) {
        self.connections.borrow_mut().clear();
        self.started.take();
    }
    pub fn run(&self, id: u32, name: &str, raw: &str) -> Result<Value, String> {
        let elapsed = self
            .started
            .borrow_mut()
            .get_or_insert_with(Instant::now)
            .elapsed();
        let left = Duration::from_secs(15)
            .checked_sub(elapsed)
            .ok_or("Redis 操作超时")?;
        tokio::runtime::Handle::current().block_on(async {
            tokio::time::timeout(
                left.min(Duration::from_secs(5)),
                self.command(id, name, raw),
            )
            .await
            .map_err(|_| "Redis 命令超时".to_string())?
            .map_err(|e| e.to_string())
        })
    }
    async fn command(&self, id: u32, name: &str, raw: &str) -> Result<Value, Error> {
        if name == "connect" {
            let cfg: Value = serde_json::from_str(raw)?;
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
