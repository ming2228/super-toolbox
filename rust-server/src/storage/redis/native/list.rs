use super::{
    super::{eval_rejected, Error},
    Client, Failure, Outcome, Value,
};
use redis::{aio::MultiplexedConnection, cmd};

pub(super) fn remove(
    client: &Client,
    key: &str,
    index: u64,
    expected: Option<&str>,
) -> Outcome<Value> {
    let mut conn = client.conn.clone();
    let deleted = client.timer.timed(async {
        let mut eval = cmd("EVAL");
        eval.arg(include_str!("delete_list.lua"))
            .arg(1)
            .arg(key)
            .arg(index);
        if let Some(item) = expected {
            eval.arg(item);
        }
        match eval.query_async::<i64>(&mut conn).await {
            Err(e) if eval_rejected(&e) => watched_remove(&mut conn, key, index, expected).await,
            result => Ok(result?),
        }
    })?;
    if deleted != 1 {
        // The HTTP compatibility route maps a stale row to errorMsg (500).
        return Err(Failure(500, "列表已变更，请刷新后重试".into()));
    }
    Ok(Value::Null)
}

fn removal(rows: &[Vec<u8>], index: usize, expected: Option<&str>) -> Option<(i32, String, bool)> {
    let item = std::str::from_utf8(rows.get(index)?).ok()?;
    if expected.is_some_and(|value| value != item) {
        return None;
    }
    if !rows[..index].contains(&rows[index]) {
        return Some((1, item.to_owned(), false));
    }
    if !rows[index + 1..].contains(&rows[index]) {
        return Some((-1, item.to_owned(), false));
    }
    let used: std::collections::HashSet<_> = rows.iter().map(Vec::as_slice).collect();
    for n in 0..=rows.len() {
        let marker = format!("\0super-toolbox:{n}");
        if !used.contains(marker.as_bytes()) {
            return Some((1, marker, true));
        }
    }
    None
}

// This request has a dedicated connection. On any error dropping it discards
// a pending transaction; never send writes before MULTI succeeds.
async fn watched_remove(
    conn: &mut MultiplexedConnection,
    key: &str,
    index: u64,
    expected: Option<&str>,
) -> Result<i64, Error> {
    cmd("WATCH").arg(key).query_async::<()>(conn).await?;
    let rows: Vec<Vec<u8>> = cmd("LRANGE")
        .arg(key)
        .arg(0)
        .arg(-1)
        .query_async(conn)
        .await?;
    let Some((direction, target, mark)) = removal(&rows, index.try_into()?, expected) else {
        cmd("UNWATCH").query_async::<()>(conn).await?;
        return Ok(0);
    };
    if cmd("MULTI").query_async::<String>(conn).await? != "OK" {
        return Err("无法启动 Redis 事务".into());
    }
    let mut pipeline = redis::pipe();
    if mark {
        pipeline.cmd("LSET").arg(key).arg(index).arg(&target);
    }
    pipeline
        .cmd("LREM")
        .arg(key)
        .arg(direction)
        .arg(target)
        .cmd("EXEC");
    let replies: Vec<redis::Value> = pipeline.query_async(conn).await?;
    match replies.last() {
        Some(redis::Value::Nil) => Ok(0),
        Some(redis::Value::Array(values)) => Ok(redis::from_redis_value(
            values.last().ok_or("Redis 事务响应无效")?,
        )?),
        _ => Err("Redis 事务响应无效".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn duplicate_positions_and_stale_values() {
        let rows = vec![
            vec![255],
            b"A".to_vec(),
            b"\0super-toolbox:0".to_vec(),
            b"A".to_vec(),
            b"A".to_vec(),
        ];
        assert_eq!(removal(&rows, 0, None), None);
        assert_eq!(removal(&rows, 1, Some("B")), None);
        assert_eq!(removal(&rows, 1, None), Some((1, "A".into(), false)));
        assert_eq!(
            removal(&rows, 3, Some("A")),
            Some((1, "\0super-toolbox:1".into(), true))
        );
        assert_eq!(removal(&rows, 4, None), Some((-1, "A".into(), false)));
    }
}
