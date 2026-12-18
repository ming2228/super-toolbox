use super::Error;
use redis::{aio::MultiplexedConnection, cmd};
use serde_json::{json, Value};
use std::collections::HashSet;

fn scan_pattern(prefix: &str, filter: &str) -> (String, Option<String>) {
    // Explicit globs operate on the full key, including the folder name.
    if filter.contains(['*', '?', '[']) && filter != "*" {
        return (filter.to_owned(), None);
    }
    if filter.contains('\\') {
        // Preserve Redis escape sequences in plain full-key substring searches.
        return (format!("*{filter}*"), None);
    }
    let mut pattern = String::new();
    for ch in prefix.chars() {
        if matches!(ch, '*' | '?' | '[' | ']' | '\\') {
            pattern.push('\\');
        }
        pattern.push(ch);
    }
    pattern.push('*');
    if filter == "*" || prefix.contains(filter) {
        return (pattern, None);
    }
    // A keyword crossing the prefix boundary cannot be appended to MATCH.
    if prefix
        .chars()
        .next_back()
        .is_some_and(|last| filter.contains(last))
    {
        return (pattern, Some(filter.to_owned()));
    }
    pattern.push_str(filter);
    pattern.push('*');
    (pattern, None)
}

pub(super) async fn scan(
    conn: &mut MultiplexedConnection,
    cfg: &Value,
    body: &Value,
    tree: bool,
) -> Result<Value, Error> {
    let delim = cfg["keyDelimiter"]
        .as_str()
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .unwrap_or(":");
    let mut prefix = String::new();
    if tree {
        for part in body["prefixPath"].as_array().into_iter().flatten() {
            prefix.push_str(part.as_str().ok_or("无效的文件夹路径")?);
            prefix.push_str(delim);
        }
    }
    let filter = body[if tree { "filterPattern" } else { "pattern" }]
        .as_str()
        .unwrap_or("")
        .trim();
    let (pattern, keyword) = scan_pattern(&prefix, filter);
    let limit = body[if tree { "pageSize" } else { "count" }]
        .as_u64()
        .unwrap_or(100)
        .clamp(1, 500) as usize;
    let raw = body["cursor"].as_str().unwrap_or("0");
    let (start, offset) = raw.split_once(':').unwrap_or((raw, "0"));
    let mut cursor = start.parse::<u64>()?;
    let mut skip = offset.parse::<usize>()?;
    let mut keys = vec![];
    let mut nodes = vec![];
    let mut seen = HashSet::new();
    let mut leaves = Vec::new();
    let mut pipeline = redis::pipe();
    'scan: for _ in 0..100 {
        let (next, batch): (u64, Vec<String>) = cmd("SCAN")
            .arg(cursor)
            .arg("MATCH")
            .arg(&pattern)
            .arg("COUNT")
            .arg(if tree { 500 } else { limit.max(100) })
            .query_async(conn)
            .await?;
        if !tree {
            keys.extend(batch);
        } else {
            // COUNT is a hint. Replay a partially consumed batch on the next
            // page rather than losing the tail or caching keys on the server.
            for (index, key) in batch.into_iter().enumerate() {
                let Some(rel) = key.strip_prefix(&prefix) else {
                    continue;
                };
                if rel.is_empty() || keyword.as_ref().is_some_and(|s| !key.contains(s)) {
                    continue;
                }
                let folder = rel.split_once(delim).map(|(name, _)| name);
                if let Some(name) = folder {
                    if name.is_empty() || !seen.insert(name.to_owned()) {
                        continue;
                    }
                }
                if index < skip {
                    continue;
                }
                if nodes.len() == limit {
                    skip = index;
                    break 'scan;
                }
                if let Some(name) = folder {
                    nodes.push(json!({"type":"folder","name":name}));
                } else {
                    pipeline.cmd("TYPE").arg(&key).cmd("TTL").arg(&key);
                    leaves.push(nodes.len());
                    nodes.push(json!({"type":"leaf","key":key}));
                }
            }
        }
        skip = 0;
        cursor = next;
        if cursor == 0 || keys.len() >= limit || nodes.len() == limit {
            break;
        }
    }
    if !leaves.is_empty() {
        let metadata: Vec<(String, i64)> = pipeline.query_async(conn).await?;
        if metadata.len() != leaves.len() {
            return Err("Redis Key 元数据数量不匹配".into());
        }
        for (index, (kind, ttl)) in leaves.into_iter().zip(metadata) {
            nodes[index]["keyType"] = json!(kind);
            nodes[index]["ttl"] = json!(ttl);
        }
    }
    let token = if skip == 0 {
        cursor.to_string()
    } else {
        format!("{cursor}:{skip}")
    };
    Ok(json!({"cursor":token,"keys":keys,"nodes":nodes,"hasMore":token!="0"}))
}

pub(super) async fn memory(conn: &mut MultiplexedConnection, body: &Value) -> Result<Value, Error> {
    let keys = body["keys"]
        .as_array()
        .filter(|ks| ks.len() <= 50)
        .ok_or("最多查询 50 个 Key")?;
    if keys.is_empty() {
        return Ok(json!({"items":[]}));
    }
    let mut pipeline = redis::pipe();
    for key in keys {
        pipeline
            .cmd("MEMORY")
            .arg("USAGE")
            .arg(key.as_str().ok_or("无效 Key")?);
    }
    // Keep individual ACL errors and expired keys nullable, without hiding transport errors.
    let replies = conn.send_packed_commands(&pipeline, 0, keys.len()).await?;
    let items: Vec<_> = keys
        .iter()
        .zip(replies)
        .map(|(key, reply)| {
            let bytes = redis::from_redis_value::<i64>(&reply).ok();
            json!({"key":key,"bytes":bytes})
        })
        .collect();
    Ok(json!({"items":items}))
}

#[cfg(test)]
mod tests {
    use super::scan_pattern;

    #[test]
    fn prefix_and_filter_preserve_full_key_matching() {
        assert_eq!(scan_pattern("", ""), ("*".into(), None));
        assert_eq!(
            scan_pattern("user:info:", "1001"),
            ("user:info:*1001*".into(), None)
        );
        assert_eq!(
            scan_pattern("user:info:", "user"),
            ("user:info:*".into(), None)
        );
        assert_eq!(
            scan_pattern("user:info:", "info:1"),
            ("user:info:*".into(), Some("info:1".into()))
        );
        assert_eq!(
            scan_pattern("user:info:", "user:*:1?"),
            ("user:*:1?".into(), None)
        );
        assert_eq!(
            scan_pattern("x[*]?**", ""),
            (r"x\[\*\]\?\*\**".into(), None)
        );
    }
}
