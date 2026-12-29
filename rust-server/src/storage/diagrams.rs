// Workspace authorization happens before the primary storage queue. Only local
// mindMap routes use this connection. Internal operations have their own handlers.
use ring::digest;
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{LazyLock, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

const MIND: &str = "mind-map";
const FLOW: &str = "flowchart";
const INVALID: &str = "Invalid input";
const BAD_TREE: &str = "脑图节点结构无效";
const BAD_FLOW: &str = "流程图节点或连线无效";
const BAD_FILE: &str = "JSON 格式、版本或字段无效";
const PAIR_CONFLICT: &str = "两个节点之间最多只能有一条直连，回连请经过另一个节点";
const MISSING: &str = "文档不存在或已删除";
const BAD_REVISION: &str = "缺少有效的脑图版本";
const MAX_SAFE: f64 = 9_007_199_254_740_991.;

struct Error(u16, String);
type Result<T> = std::result::Result<T, Error>;

impl From<&str> for Error {
    fn from(message: &str) -> Self {
        Self(400, message.into())
    }
}
impl From<rusqlite::Error> for Error {
    fn from(_: rusqlite::Error) -> Self {
        Self(500, "图文档操作失败".into())
    }
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

// Match createDiagramIdGenerator: milliseconds, 64 random worker bits, 12 sequence bits.
fn new_id() -> String {
    static WORKER: LazyLock<u128> = LazyLock::new(|| {
        let random = Uuid::new_v4().as_u128();
        ((random >> 96) << 32) | (random & 0xffff_ffff)
    });
    static CLOCK: Mutex<u128> = Mutex::new(0);
    let mut tick = CLOCK.lock().unwrap_or_else(|e| e.into_inner());
    *tick = (*tick + 1).max((now() as u128) << 12);
    (((*tick >> 12) << 76) | (*WORKER << 12) | (*tick & 4095)).to_string()
}

fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace()))
}
fn text(v: &Value, limit: usize) -> Result<&str> {
    let s = trim(v.as_str().ok_or(INVALID)?);
    if s.is_empty() || s.encode_utf16().count() > limit {
        return Err(INVALID.into());
    }
    Ok(s)
}

fn name(v: &Value) -> Result<&str> {
    let s = trim(v.as_str().ok_or(INVALID)?);
    if s.is_empty() {
        return Err("请输入文档名称".into());
    }
    if s.encode_utf16().count() > 80 {
        return Err("文档名称过长".into());
    }
    Ok(s)
}

fn id(v: &Value) -> Result<&str> {
    v.as_str()
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 128)
        .ok_or_else(|| INVALID.into())
}

// Reserve supplied IDs first, so imported nodes, edges and comments can refer
// to the original identifiers even when some entries omit an ID.
fn ids(items: &[Value], portable: bool) -> Result<Vec<String>> {
    if !portable {
        return items
            .iter()
            .map(|v| id(&v["id"]).map(str::to_owned))
            .collect();
    }
    let mut reserved: HashSet<String> = items
        .iter()
        .filter_map(|v| v["id"].as_str().map(str::to_owned))
        .collect();
    items
        .iter()
        .map(|v| {
            if v["id"].as_str().is_none_or(|s| trim(s).is_empty()) {
                loop {
                    let generated = new_id();
                    if reserved.insert(generated.clone()) {
                        return Ok(generated);
                    }
                }
            }
            Ok(id(&v["id"])?.to_owned())
        })
        .collect()
}

fn point(v: &Value) -> Result<Value> {
    let coord = |k: &str| -> Result<Value> {
        let n = v[k].as_f64().filter(|n| n.is_finite()).ok_or(INVALID)?;
        Ok(if n.fract() == 0. && n.abs() <= MAX_SAFE {
            json!(n as i64)
        } else {
            json!(n)
        })
    };
    Ok(json!({"x":coord("x")?,"y":coord("y")?}))
}

fn upgrade_comment(node: &mut Value) {
    let Some(obj) = node.as_object_mut() else {
        return;
    };
    if let Some(Value::String(s)) = obj.shift_remove("comment") {
        let s = trim(&s);
        if !s.is_empty() && !obj.contains_key("comments") {
            obj.insert("comments".into(), json!([{"id":"legacy","text":s}]));
        }
    }
}

fn nodes(input: &Value, flow: bool, portable: bool) -> Result<Vec<Value>> {
    let items = input.as_array().ok_or(INVALID)?;
    if !flow && items.is_empty() {
        return Err("Too small: expected array to have >=1 items".into());
    }
    if items.len() > 400 {
        return Err("Too big: expected array to have <=400 items".into());
    }
    let mut nodes = Vec::with_capacity(items.len());
    for (v, key) in items.iter().zip(ids(items, portable)?) {
        // Field order matters for legacy migration hashes.
        let mut node =
            json!({"id":key,"label":text(&v[if portable {"title"} else {"label"}],120)?});
        if let Some(comments) = v.get("comments") {
            let comments = comments.as_array().ok_or(INVALID)?;
            let mut list = Vec::with_capacity(comments.len());
            let mut seen = HashSet::new();
            for (c, k) in comments.iter().zip(ids(comments, portable)?) {
                if !seen.insert(k.clone()) {
                    return Err("评论 ID 重复".into());
                }
                list.push(json!({"id":k,"text":text(&c["text"],2000)?}));
            }
            node["comments"] = Value::Array(list);
        }
        if flow {
            node["position"] = point(&v["position"])?;
        } else {
            let parent = v.get("parentId").ok_or(INVALID)?;
            if !parent.is_null() {
                id(parent)?;
            }
            node["parentId"] = parent.clone();
            if let Some(side) = v.get("side") {
                if !matches!(side.as_str(), Some("left" | "right")) {
                    return Err(INVALID.into());
                }
                node["side"] = side.clone();
            }
            if let Some(collapsed) = v.get("collapsed") {
                node["collapsed"] = json!(collapsed.as_bool().ok_or(INVALID)?);
            }
            if let Some(offset) = v.get("offset") {
                node["offset"] = point(offset)?;
            }
            if !portable {
                if let Some(comment) = v.get("comment") {
                    let comment = trim(comment.as_str().ok_or(INVALID)?);
                    if comment.encode_utf16().count() > 2000 {
                        return Err(INVALID.into());
                    }
                    node["comment"] = json!(comment);
                    upgrade_comment(&mut node);
                }
            }
        }
        nodes.push(node);
    }
    Ok(nodes)
}

fn tree(input: &Value, portable: bool) -> Result<Value> {
    let nodes = nodes(input, false, portable)?;
    let mut seen = HashSet::new();
    let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut pending = Vec::new();
    for n in &nodes {
        let key = id(&n["id"])?;
        if !seen.insert(key) {
            return Err(BAD_TREE.into());
        }
        if let Some(parent) = n["parentId"].as_str() {
            children.entry(parent).or_default().push(key);
        } else {
            pending.push(key);
        }
    }
    if pending.len() != 1 {
        return Err(BAD_TREE.into());
    }
    while let Some(key) = pending.pop() {
        seen.remove(key);
        if let Some(next) = children.remove(key) {
            pending.extend(next);
        }
    }
    if !seen.is_empty() {
        return Err(BAD_TREE.into());
    }
    Ok(Value::Array(nodes))
}

fn handle<'a>(v: Option<&'a Value>, default: &'a str, portable: bool) -> Result<&'a str> {
    match v {
        None if portable => Ok(default),
        Some(Value::String(s)) if matches!(s.as_str(), "left" | "right" | "top" | "bottom") => {
            Ok(s)
        }
        _ => Err(INVALID.into()),
    }
}

fn connection(edge: &Value) -> [&Value; 4] {
    [
        &edge["source"],
        &edge["target"],
        &edge["sourceHandle"],
        &edge["targetHandle"],
    ]
}

fn graph(v: &Value, portable: bool) -> Result<Value> {
    let nodes = nodes(&v["nodes"], true, portable)?;
    let keys: HashSet<_> = nodes.iter().map(|n| &n["id"]).collect();
    if keys.len() != nodes.len() {
        return Err(BAD_FLOW.into());
    }
    let raw = v["edges"].as_array().ok_or(INVALID)?;
    if raw.len() > 2000 {
        return Err("Too big: expected array to have <=2000 items".into());
    }
    let mut edges = Vec::with_capacity(raw.len());
    for (e, key) in raw.iter().zip(ids(raw, portable)?) {
        let source = id(&e["source"])?;
        let target = id(&e["target"])?;
        if source == target || !keys.contains(&e["source"]) || !keys.contains(&e["target"]) {
            return Err(BAD_FLOW.into());
        }
        edges.push(json!({"source":source,"target":target,
            "sourceHandle":handle(e.get("sourceHandle"),"right",portable)?,
            "targetHandle":handle(e.get("targetHandle"),"left",portable)?,"id":key}));
    }
    let mut seen = HashSet::new();
    let mut links = HashSet::new();
    for e in &edges {
        if !seen.insert(&e["id"]) || !links.insert(connection(e)) {
            return Err(BAD_FLOW.into());
        }
    }
    let mut graph = json!({});
    graph["nodes"] = Value::Array(nodes);
    graph["edges"] = Value::Array(edges);
    Ok(graph)
}

fn pair(edge: &Value) -> Result<(&str, &str)> {
    let a = id(&edge["source"])?;
    let b = id(&edge["target"])?;
    Ok((a.min(b), a.max(b)))
}

fn check_pairs(flow: &Value, previous: Option<(&Connection, &str)>) -> Result<()> {
    let edges = flow["edges"].as_array().ok_or(BAD_FLOW)?;
    let mut counts = HashMap::new();
    for e in edges {
        *counts.entry(pair(e)?).or_insert(0) += 1;
    }
    if counts.values().all(|&n| n == 1) {
        return Ok(());
    }
    // Only historical parallel links require reading the old graph.
    let (db, key) = previous.ok_or(PAIR_CONFLICT)?;
    let previous = document(db, key)?;
    let original: HashMap<_, _> = previous["flow"]["edges"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|e| (&e["id"], connection(e)))
        .collect();
    for e in edges {
        if counts[&pair(e)?] > 1 && original.get(&e["id"]) != Some(&connection(e)) {
            return Err(PAIR_CONFLICT.into());
        }
    }
    Ok(())
}

fn label(kind: &str) -> &'static str {
    if kind == FLOW {
        "流程图"
    } else {
        "脑图"
    }
}

fn summary(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(
        json!({"id":row.get::<_,String>("id")?,"name":row.get::<_,String>("name")?,
        "kind":row.get::<_,String>("kind")?,"revision":row.get::<_,i64>("revision")?,
        "updatedAt":row.get::<_,i64>("updated_at")?}),
    )
}

fn document(db: &Connection, key: &str) -> Result<Value> {
    let (mut doc, raw) = db
        .query_row("SELECT * FROM mind_map WHERE id=?", [key], |row| {
            let doc = summary(row)?;
            let raw = row.get::<_, String>(if doc["kind"] == FLOW {
                "flow_json"
            } else {
                "topics_json"
            })?;
            Ok((doc, raw))
        })
        .optional()?
        .ok_or_else(|| Error(404, MISSING.into()))?;
    let mut content: Value =
        serde_json::from_str(&raw).map_err(|_| Error(500, "图文档操作失败".into()))?;
    if doc["kind"] == FLOW {
        doc["flow"] = content;
    } else {
        for topic in content
            .as_array_mut()
            .ok_or_else(|| Error(500, "图文档操作失败".into()))?
        {
            upgrade_comment(topic);
        }
        doc["topics"] = content;
    }
    Ok(doc)
}

fn next_name(db: &Connection, kind: &str) -> Result<String> {
    let prefix = format!("{}-untitled-", label(kind));
    let next:i64=db.query_row(
        "INSERT INTO diagram_sequence(kind,last_number)
         SELECT ?1, 1 + COALESCE(MAX(CAST(substr(name,length(?2)+1) AS INTEGER)),0)
         FROM mind_map WHERE name GLOB (?2 || '[0-9]*')
           AND name = ?2 || CAST(CAST(substr(name,length(?2)+1) AS INTEGER) AS TEXT)
           AND CAST(substr(name,length(?2)+1) AS INTEGER) < 9007199254740991
         ON CONFLICT(kind) DO UPDATE SET last_number=MAX(diagram_sequence.last_number+1,excluded.last_number)
         RETURNING last_number",params![kind,prefix],|r|r.get(0))?;
    Ok(format!("{prefix}{next}"))
}

fn create(db: &Connection, b: &Value, portable: bool) -> Result<Value> {
    if !b.is_object() {
        return Err(INVALID.into());
    }
    if portable
        && (!matches!(
            b["format"].as_str(),
            Some("node-tools.diagram" | "super-toolbox.diagram")
        ) || b["version"].as_f64() != Some(1.)
            || b.get("name").is_none())
    {
        return Err(BAD_FILE.into());
    }
    let kind = match b.get("kind") {
        None if !portable => MIND,
        Some(k) if k == MIND => MIND,
        Some(k) if k == FLOW => FLOW,
        _ => return Err(INVALID.into()),
    };
    let requested = b.get("name").map(name).transpose()?;
    let mut topics = "[]".to_owned();
    let mut flow = None;
    if kind == FLOW {
        if !portable && b.get("topics").is_some() {
            return Err(INVALID.into());
        }
        let content = if portable {
            graph(b, true)?
        } else if let Some(v) = b.get("flow") {
            graph(v, false)?
        } else {
            json!({"nodes":[{"id":new_id(),"label":"开始","position":{"x":0,"y":0}}],"edges":[]})
        };
        check_pairs(&content, None)?;
        flow = Some(content.to_string());
    } else {
        if !portable && b.get("flow").is_some() {
            return Err(INVALID.into());
        }
        topics = if portable {
            tree(&b["nodes"], true)?
        } else if let Some(v) = b.get("topics") {
            tree(v, false)?
        } else {
            json!([{"id":new_id(),"parentId":null,"label":"中心主题"}])
        }
        .to_string();
    }
    let key = new_id();
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let title = match requested {
        Some(title) => title.to_owned(),
        None => next_name(&tx, kind)?,
    };
    tx.execute("INSERT INTO mind_map(id,name,kind,topics_json,flow_json,revision,updated_at) VALUES(?,?,?,?,?,1,?)",
        params![key,title,kind,topics,flow,now()])?;
    let result = document(&tx, &key)?;
    tx.commit()?;
    Ok(result)
}

// The migration key hashes JSON.stringify output. JS uses fixed-point notation
// for 1e-6 <= |x| < 1e21 and normalizes negative zero.
struct LegacyNumbers;
impl serde_json::ser::Formatter for LegacyNumbers {
    fn write_f64<W: ?Sized + std::io::Write>(&mut self, w: &mut W, n: f64) -> std::io::Result<()> {
        if n == 0. {
            return w.write_all(b"0");
        }
        if (1e-6..1e21).contains(&n.abs()) {
            return write!(w, "{n}");
        }
        let value = format!("{n:e}");
        if n.abs() >= 1e21 {
            write!(w, "{}", value.replace('e', "e+"))
        } else {
            w.write_all(value.as_bytes())
        }
    }
}

fn migrate(db: &Connection, b: &Value) -> Result<Value> {
    use serde::Serialize;
    let topics = tree(&b["topics"], false).map_err(|_| Error::from("原有脑图的节点数据无效"))?;
    let mut raw = Vec::new();
    topics
        .serialize(&mut serde_json::Serializer::with_formatter(
            &mut raw,
            LegacyNumbers,
        ))
        .map_err(|_| Error(500, "图文档操作失败".into()))?;
    let hash = digest::digest(&digest::SHA256, &raw);
    let key = format!(
        "legacy-{}",
        hash.as_ref()
            .iter()
            .map(|n| format!("{n:02x}"))
            .collect::<String>()
    );
    let root = topics
        .as_array()
        .and_then(|a| a.iter().find(|t| t["parentId"].is_null()))
        .ok_or(BAD_TREE)?;
    let title = if root["label"] == "中心主题" {
        "原有脑图".into()
    } else {
        String::from_utf16_lossy(
            &root["label"]
                .as_str()
                .ok_or(BAD_TREE)?
                .encode_utf16()
                .take(80)
                .collect::<Vec<_>>(),
        )
    };
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    tx.execute("INSERT INTO mind_map(id,name,topics_json,revision,updated_at) VALUES(?,?,?,1,?) ON CONFLICT(id) DO NOTHING",
        params![key,title,std::str::from_utf8(&raw).map_err(|_|BAD_TREE)?,now()])?;
    let result = document(&tx, &key)?;
    tx.commit()?;
    Ok(result)
}

fn splice(items: &mut Value, change: &Value, limit: usize) -> Result<()> {
    let list = items.as_array_mut().ok_or(INVALID)?;
    let index = |field: &str| {
        change[field]
            .as_u64()
            .and_then(|v| usize::try_from(v).ok())
            .ok_or(INVALID)
    };
    let start = index("start")?;
    let remove = index("remove")?;
    let insert = change["insert"].as_array().ok_or(INVALID)?;
    if start > list.len()
        || remove > list.len() - start
        || list.len() - remove + insert.len() > limit
    {
        return Err(INVALID.into());
    }
    list.splice(start..start + remove, insert.iter().cloned());
    Ok(())
}

fn edit(db: &Connection, key: &str, patch: &Value, delete: bool, ack: bool) -> Result<Value> {
    let rev = if delete {
        patch["revision"]
            .as_str()
            .and_then(|s| trim(s).parse::<f64>().ok())
            .or_else(|| patch["revision"].as_f64())
    } else {
        patch["revision"].as_f64()
    };
    let rev = rev
        .filter(|n| *n >= 1. && *n <= MAX_SAFE && n.fract() == 0.)
        .ok_or(BAD_REVISION)? as i64;
    let mut title = None;
    let mut topics = None;
    let mut flow = None;
    let mut compact = false;
    let delta = if ack { patch.get("splice") } else { None };
    if !delete {
        let obj = patch.as_object().ok_or(INVALID)?;
        if let Some(k) = obj.keys().find(|k| {
            !matches!(k.as_str(), "revision" | "name" | "topics" | "flow")
                && !(ack && k.as_str() == "splice")
        }) {
            return Err(Error(400, format!("Unrecognized key: {k:?}")));
        }
        title = patch.get("name").map(name).transpose()?;
        topics = patch.get("topics").map(|v| tree(v, false)).transpose()?;
        flow = patch.get("flow").map(|v| graph(v, false)).transpose()?;
        if topics.is_some() && flow.is_some() {
            return Err("每份文档只能保存一种图".into());
        }
        if delta.is_some() && obj.len() != 2 {
            return Err(INVALID.into());
        }
        if delta.is_none() && title.is_none() && topics.is_none() && flow.is_none() {
            return Err("请提交需要保存的内容".into());
        }
        compact = ack
            && (topics.as_ref() == Some(&patch["topics"]) || flow.as_ref() == Some(&patch["flow"]));
    }
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let (kind, current): (String, i64) = tx
        .query_row(
            "SELECT kind,revision FROM mind_map WHERE id=?",
            [key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| Error(404, MISSING.into()))?;
    if (flow.is_some() && kind != FLOW) || (topics.is_some() && kind != MIND) {
        return Err("保存内容与文档类型不匹配".into());
    }
    if current != rev {
        let label = label(&kind);
        return Err(Error(
            409,
            format!("{label}已在其他窗口更新，请重新打开，或将当前编辑另存为新{label}"),
        ));
    }
    let result = if delete {
        tx.execute(
            "DELETE FROM mind_map WHERE id=? AND revision=?",
            params![key, rev],
        )?;
        Value::Null
    } else {
        // Read the base under the same revision lock. Validate the entire result,
        // including historical parallel links, just like a full replacement.
        if let Some(change) = delta {
            let fields = change.as_object().ok_or(INVALID)?;
            let mut doc = document(&tx, key)?;
            if kind == MIND {
                if fields.len() != 1 {
                    return Err(INVALID.into());
                }
                splice(&mut doc["topics"], &change["topics"], 400)?;
                let validated = tree(&doc["topics"], false)?;
                compact = validated == doc["topics"];
                topics = Some(validated);
            } else {
                if fields.is_empty() {
                    return Err(INVALID.into());
                }
                for (field, change) in fields {
                    let limit = match field.as_str() {
                        "nodes" => 400,
                        "edges" => 2000,
                        _ => return Err(INVALID.into()),
                    };
                    splice(&mut doc["flow"][field.as_str()], change, limit)?;
                }
                let validated = graph(&doc["flow"], false)?;
                compact = validated == doc["flow"];
                flow = Some(validated);
            }
        }
        if let Some(graph) = &flow {
            check_pairs(graph, Some((&tx, key)))?;
        }
        tx.execute("UPDATE mind_map SET name=COALESCE(?,name), topics_json=COALESCE(?,topics_json),
            flow_json=COALESCE(?,flow_json), revision=revision+1, updated_at=? WHERE id=? AND revision=?",
            params![title,topics.map(|v|v.to_string()),flow.map(|v|v.to_string()),now(),key,rev])?;
        if compact {
            let mut receipt = tx.query_row(
                "SELECT id,name,kind,revision,updated_at FROM mind_map WHERE id=?",
                [key],
                summary,
            )?;
            receipt["splice"] = json!(true);
            receipt
        } else {
            document(&tx, key)?
        }
    };
    tx.commit()?;
    Ok(result)
}

fn list(db: &Connection) -> Result<Value> {
    let mut stmt = db.prepare(
        "SELECT id,name,kind,revision,updated_at FROM mind_map ORDER BY updated_at DESC,id",
    )?;
    let items = stmt
        .query_map([], summary)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Value::Array(items))
}

pub(super) fn dispatch(
    db: &Connection,
    input: &Value,
) -> Option<std::result::Result<Value, String>> {
    if input.get("op").is_some() {
        return None;
    }
    let raw = input["path"].as_str()?.strip_prefix("mindMap/")?;
    let path = raw.strip_suffix('/').unwrap_or(raw);
    let method = input["method"].as_str()?;
    let body = &input["body"];
    let result = match (method, path) {
        ("GET", "documents") => list(db),
        ("POST", "documents") => create(db, body, false),
        ("POST", "import") => create(db, body, true).map_err(|e| {
            if e.0 == 400
                && !matches!(
                    e.1.as_str(),
                    BAD_TREE | BAD_FLOW | PAIR_CONFLICT | "评论 ID 重复"
                )
            {
                Error::from(BAD_FILE)
            } else {
                e
            }
        }),
        ("POST", "migration") => migrate(db, body),
        ("GET" | "DELETE" | "PUT", _) => {
            let key = path.strip_prefix("documents/")?;
            if key.is_empty() || key.contains('/') {
                return None;
            }
            let key = percent_encoding::percent_decode_str(key)
                .decode_utf8()
                .ok()?;
            match method {
                "GET" => document(db, &key),
                "DELETE" => edit(db, &key, &input["query"], true, false),
                _ => edit(db, &key, body, false, input["query"]["ack"] == "1"),
            }
        }
        _ => return None,
    };
    // Move the document directly into its envelope; a single request can hold
    // several MiB of comments.
    let mut packet = json!({});
    packet["response"] = match result {
        Ok(value) => {
            let mut response = crate::ok(Value::Null).0;
            response["result"] = value;
            response
        }
        Err(Error(code, msg)) => crate::error(code, &msg).0,
    };
    Some(Ok(packet))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE mind_map(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL,
        topics_json TEXT NOT NULL,revision INTEGER NOT NULL,updated_at INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'mind-map',flow_json TEXT);
        CREATE TABLE diagram_sequence(kind TEXT PRIMARY KEY NOT NULL,last_number INTEGER NOT NULL);").unwrap();
        db
    }
    fn api(db: &Connection, method: &str, path: &str, body: Value, expected: i32) -> Value {
        let input =
            json!({"path":format!("mindMap/{path}"),"method":method,"body":body,"query":body});
        let mut packet = dispatch(db, &input).unwrap().unwrap();
        let res = &mut packet["response"];
        assert_eq!(res["code"], expected, "{res}");
        assert_eq!(res["success"], expected == 200);
        res["result"].take()
    }

    #[test]
    fn creation_sequences_revisions_and_workspace_scope() {
        let db = database();
        let other = database();
        let doc = api(&db, "POST", "documents", json!({}), 200);
        assert_eq!(doc["name"], "脑图-untitled-1");
        assert_eq!(doc["topics"][0]["label"], "中心主题");
        let path = format!("documents/{}", doc["id"].as_str().unwrap());
        api(&other, "GET", &path, Value::Null, 404);
        assert!(dispatch(
            &db,
            &json!({"op":"mcp","path":"mindMap/documents","method":"GET"})
        )
        .is_none());
        let flow = api(&db, "POST", "documents", json!({"kind":FLOW}), 200);
        assert_eq!(flow["name"], "流程图-untitled-1");
        assert_eq!(flow["flow"]["nodes"][0]["label"], "开始");
        api(
            &db,
            "PUT",
            &path,
            json!({"revision":1,"flow":{"nodes":[],"edges":[]}}),
            400,
        );
        let updated = api(
            &db,
            "PUT",
            &path,
            json!({"revision":1,"name":" 脑图-untitled-12 "}),
            200,
        );
        assert_eq!(updated["revision"], 2);
        assert_eq!(api(&db, "GET", &path, Value::Null, 200), updated);
        api(&db, "PUT", &path, json!({"name":"bad","revision":1}), 409);
        api(&db, "DELETE", &path, json!({"revision":"1"}), 409);
        let another = api(&db, "POST", "documents", json!({}), 200);
        assert_eq!(another["name"], "脑图-untitled-13");
        api(&db, "DELETE", &path, json!({"revision":"2"}), 200);
        api(&db, "GET", &path, Value::Null, 404);
        let list = api(&db, "GET", "documents/", Value::Null, 200);
        assert_eq!(list.as_array().unwrap().len(), 2);
        assert!(list[0].get("topics").is_none());
    }

    #[test]
    fn migration_is_idempotent_and_matches_previous_hash() {
        let db = database();
        let input = json!({"topics":[{"id":"root","parentId":null,"label":"中心主题","comment":" 备注 ","offset":{"x":0.0,"y":2.5}}]});
        let doc = api(&db, "POST", "migration", input.clone(), 200);
        assert_eq!(doc["name"], "原有脑图");
        // Generated by the legacy route using the same input.
        assert_eq!(
            doc["id"],
            "legacy-e8427277b33855bac9ccd7006acbeb3b5d70c7502fe872d5932a7573a58cb56d"
        );
        assert_eq!(
            doc["topics"][0]["comments"],
            json!([{"id":"legacy","text":"备注"}])
        );
        let path = format!("documents/{}", doc["id"].as_str().unwrap());
        let edited = api(
            &db,
            "PUT",
            &path,
            json!({"revision":1,"name":"edited"}),
            200,
        );
        assert_eq!(api(&db, "POST", "migration", input, 200), edited);
    }

    #[test]
    fn imports_both_formats_and_checks_structure() {
        let db = database();
        let mut keys = HashSet::new();
        for format in ["node-tools.diagram", "super-toolbox.diagram"] {
            let doc = api(
                &db,
                "POST",
                "import",
                json!({"format":format,"version":1,"name":"导入","kind":MIND,
            "nodes":[{"parentId":null,"title":" 主题 ","comments":[{"text":" 备注 "}]}]}),
                200,
            );
            assert_eq!(doc["topics"][0]["label"], "主题");
            let flow = api(
                &db,
                "POST",
                "import",
                json!({"format":format,"version":1,"name":"导入","kind":FLOW,
            "nodes":[{"id":"a","title":"A","position":{"x":0,"y":0}},{"id":"b","title":"B","position":{"x":1,"y":1}}],
            "edges":[{"source":"a","target":"b"}]}),
                200,
            );
            let edge = &flow["flow"]["edges"][0];
            assert_eq!(edge["sourceHandle"], "right");
            assert_eq!(edge["targetHandle"], "left");
            for key in [
                &doc["id"],
                &doc["topics"][0]["id"],
                &doc["topics"][0]["comments"][0]["id"],
                &flow["id"],
                &edge["id"],
            ] {
                assert!(key.as_str().unwrap().parse::<u128>().is_ok());
                assert!(keys.insert(key.clone()));
            }
        }
        api(
            &db,
            "POST",
            "import",
            json!({"format":"other","version":1,"name":"bad","kind":FLOW,"nodes":[],"edges":[]}),
            400,
        );
        api(
            &db,
            "POST",
            "documents",
            json!({"topics":[{"id":"a","parentId":null,"label":"A"},{"id":"b","parentId":"b","label":"B"}]}),
            400,
        );
        api(
            &db,
            "POST",
            "documents",
            json!({"name":"🌍".repeat(41)}),
            400,
        );
        api(
            &db,
            "POST",
            "documents",
            json!({"topics":[{"id":"a","parentId":null,"label":"A","comments":[{"id":"k","text":"1"},{"id":"k","text":"2"}]}]}),
            400,
        );
        assert_eq!(
            api(&db, "GET", "documents", Value::Null, 200)
                .as_array()
                .unwrap()
                .len(),
            4
        );
    }

    #[test]
    fn existing_parallel_links_can_be_saved_but_not_replaced() {
        let db = database();
        let mut flow = json!({"nodes":[{"id":"a","label":"A","position":{"x":0,"y":0}},{"id":"b","label":"B","position":{"x":1,"y":1}}],
        "edges":[{"id":"1","source":"a","target":"b","sourceHandle":"right","targetHandle":"left"},
        {"id":"2","source":"b","target":"a","sourceHandle":"right","targetHandle":"left"}]});
        api(
            &db,
            "POST",
            "documents",
            json!({"kind":FLOW,"flow":flow}),
            400,
        );
        db.execute(
            "INSERT INTO mind_map VALUES('old','旧图','[]',1,0,'flowchart',?)",
            [flow.to_string()],
        )
        .unwrap();
        flow["nodes"][0]["label"] = json!("edited");
        api(
            &db,
            "PUT",
            "documents/old",
            json!({"revision":1,"flow":flow}),
            200,
        );
        flow["edges"][0]["sourceHandle"] = json!("top");
        api(
            &db,
            "PUT",
            "documents/old",
            json!({"revision":2,"flow":flow}),
            400,
        );
        assert_eq!(
            api(&db, "GET", "documents/old", Value::Null, 200)["revision"],
            2
        );
        flow["edges"][0]["target"] = json!("missing");
        api(
            &db,
            "PUT",
            "documents/old",
            json!({"revision":2,"flow":flow}),
            400,
        );
    }

    #[test]
    fn failed_insert_rolls_back_number() {
        let db = database();
        db.execute_batch("CREATE TRIGGER reject_insert BEFORE INSERT ON mind_map BEGIN SELECT RAISE(ABORT,'test'); END;").unwrap();
        api(&db, "POST", "documents", json!({}), 500);
        assert!(db.is_autocommit());
        db.execute_batch("DROP TRIGGER reject_insert").unwrap();
        assert_eq!(
            api(&db, "POST", "documents", json!({}), 200)["name"],
            "脑图-untitled-1"
        );
    }
}
