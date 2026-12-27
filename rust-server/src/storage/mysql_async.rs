//! The storage VM must stay available for status, stop and key revocation.
use super::{mysql, query_mysql, Db, Error};
use serde_json::{json, Value};
use sqlx::{Executor, MySqlConnection};
use std::{collections::HashMap, time::Duration};
use tokio::{sync::oneshot, time::timeout};

type Outcome = Result<(MySqlConnection, Value), String>;

pub(super) struct Pending {
    stop: Option<oneshot::Sender<()>>,
    result: oneshot::Receiver<Outcome>,
}

pub(super) fn dispatch(
    db: &mut HashMap<String, Db>,
    op: &str,
    input: Value,
) -> Result<Value, Error> {
    let id = input["id"].as_str().ok_or("无效连接")?.to_owned();
    let conn = match op {
        "mysqlOpen" => {
            if db.len() >= 32 || db.contains_key(&id) {
                return Err("无法分配数据库连接".into());
            }
            None
        }
        "mysqlQuery" => match db.remove(&id) {
            Some(Db::Mysql(conn)) => Some(conn),
            _ => return Err("数据库连接已释放".into()),
        },
        "mysqlStop" | "mysqlPoll" => {
            let Some(Db::Pending(pending)) = db.get_mut(&id) else {
                return Err("数据库连接已释放".into());
            };
            if op == "mysqlStop" {
                if let Some(tx) = pending.stop.take() {
                    let _ = tx.send(());
                }
                return Ok(Value::Null);
            }
            let outcome = match pending.result.try_recv() {
                Ok(outcome) => outcome,
                Err(oneshot::error::TryRecvError::Empty) => return Ok(Value::Null),
                Err(_) => Err("查询任务中断".into()),
            };
            db.remove(&id);
            let (conn, value) = outcome?;
            db.insert(id, Db::Mysql(conn));
            return Ok(json!({"value":value}));
        }
        _ => return Err("无效数据库操作".into()),
    };
    let (stop, rx) = oneshot::channel();
    let (tx, result) = oneshot::channel();
    db.insert(
        id,
        Db::Pending(Pending {
            stop: Some(stop),
            result,
        }),
    );
    tokio::spawn(async move {
        let _ = tx.send(run(conn, input, rx).await);
    });
    Ok(Value::Null)
}

async fn run(
    conn: Option<MySqlConnection>,
    input: Value,
    mut stop: oneshot::Receiver<()>,
) -> Outcome {
    let cfg = &input["cfg"];
    let Some(mut conn) = conn else {
        let open = async {
            let mut conn = mysql::connect(cfg).await?;
            if let Some(db) = cfg["database"].as_str().filter(|s| !s.is_empty()) {
                conn.execute(format!("USE {}", mysql::ident(db)?).as_str())
                    .await?;
            }
            Ok::<_, mysql::Error>((conn, Value::Null))
        };
        return tokio::select! {
            biased;
            _ = &mut stop => Err("建连已停止".into()),
            result = timeout(Duration::from_secs(30),open) =>
                result.map_err(|_|"数据库连接超时")?.map_err(|e|e.to_string()),
        };
    };
    let sql = input["sql"].as_str().ok_or("无效语句")?;
    let params = input["params"].as_array().ok_or("无效参数")?;
    let (thread, server) = tokio::select! {
        biased;
        _ = &mut stop => return Err("查询已停止".into()),
        result = timeout(Duration::from_secs(10),mysql::identity(&mut conn)) =>
            result.map_err(|_|"确认 MySQL 会话超时")?.map_err(|e|e.to_string())?,
    };
    tokio::select! {
        biased;
        _ = &mut stop => {},
        result = query_mysql(&mut conn,sql,params,input["cacheBytes"].as_u64()) =>
            return result.map(|value|(conn,value)).map_err(|e|e.to_string()),
    }
    // Keep the original socket alive until the control command finishes. Never
    // target a caller-supplied thread, a reconfigured endpoint or another server.
    let kill = async {
        let mut control = mysql::connect(cfg).await?;
        let (own, instance) = mysql::identity(&mut control).await?;
        if instance != server || own == thread {
            return Err::<(), mysql::Error>("控制连接与查询不在同一 MySQL 实例".into());
        }
        control
            .execute(format!("KILL QUERY {thread}").as_str())
            .await?;
        Ok(())
    };
    timeout(Duration::from_secs(8), kill)
        .await
        .map_err(|_| "停止查询超时，未确认服务器已停止")?
        .map_err(|e| format!("停止查询失败，未确认服务器已停止：{e}"))?;
    Err("查询已停止".into())
}
