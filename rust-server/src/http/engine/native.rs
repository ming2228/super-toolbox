//! Requests with no executable steps. Any uncertain transformation is
//! delegated to the full engine before the first network operation.
use super::{network, Files};
use serde_json::{json, Map, Value};

pub(super) struct Request {
    wire: Value,
    assertions: Vec<Assertion>,
    store_cookies: bool,
    output: Value,
}

impl Request {
    pub(super) async fn send(
        mut self,
        client: &reqwest::Client,
        files: &Files,
        restricted: bool,
    ) -> Result<Value, String> {
        let mut result = network::send_value(client, &self.wire, files, restricted)
            .await
            .map_err(|e| e.to_string())?;
        let fields = result.as_object_mut().ok_or("请求数据无效")?;
        let url = fields.remove("cookieUrl");
        let values = fields.remove("setCookies").unwrap_or_default();
        if self.store_cookies && values.as_array().is_some_and(|v| !v.is_empty()) {
            self.output["cookies"] = json!([{"url":url, "values":values}]);
        }
        for key in ["logs", "preRequests", "postRequests"] {
            result[key] = json!([]);
        }
        result["tests"] = Value::Array(self.assertions.iter().map(|a| a.check(&result)).collect());
        self.output["result"] = result;
        Ok(self.output)
    }
}

fn rows(value: &Value) -> Option<&[Value]> {
    match value {
        Value::Null => Some(&[]),
        Value::Array(items) => Some(items),
        _ => None,
    }
}

// The scheduler normally supplies arrays derived from sets.
fn keys(value: &Value) -> Option<Vec<&str>> {
    let mut seen = std::collections::HashSet::new();
    let mut keys = Vec::new();
    for item in rows(value)? {
        let key = item.as_str()?;
        if seen.insert(key) {
            keys.push(key);
        }
    }
    Some(keys)
}

fn no_steps(value: &Value) -> bool {
    ["preOps", "postOps"]
        .iter()
        .all(|&key| rows(&value[key]).is_some_and(|items| items.is_empty()))
        && ["preScript", "postScript"]
            .iter()
            .all(|&key| value[key].is_null() || value[key] == "")
}

fn literal(text: &str) -> bool {
    !text.contains('@')
        && !text.contains("{{")
        && !text
            .trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
            .starts_with(['{', '['])
}

// Mock.js parses object/array bodies even in raw mode. Only compact JSON
// whose keys, order and numbers are also stable under JS serialization.
fn plain_json(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().all(plain_json),
        Value::Object(map) => map.iter().all(|(key, item)| {
            !key.contains(['|', '#', '@'])
                && key != "__proto__"
                && key.parse::<u32>().is_err()
                && plain_json(item)
        }),
        Value::Number(n) => n
            .as_i64()
            .is_some_and(|v| v.unsigned_abs() <= 9_007_199_254_740_991),
        Value::String(text) => !text.contains('@'),
        _ => true,
    }
}

fn body_text(text: &str) -> Option<String> {
    if literal(text) {
        return Some(text.to_owned());
    }
    // Keep expansion of large, dense arrays under the script heap limit.
    if text.contains("{{") || text.len() > 1024 * 1024 {
        return None;
    }
    let parsed: Value = serde_json::from_str(text).ok()?;
    if !(parsed.is_array() || parsed.is_object()) || !plain_json(&parsed) {
        return None;
    }
    let compact = parsed.to_string();
    (!compact.contains("{{")).then_some(compact)
}

fn field(value: &Value) -> Option<&str> {
    let text = if value.is_null() { "" } else { value.as_str()? };
    literal(text).then_some(text)
}

fn headers(q: &Value, saved: bool, vars: &mut Variables) -> Option<Value> {
    let mut output = Map::new();
    let items = q
        .get("headers")
        .filter(|v| !v.is_null())
        .unwrap_or(&q["header"]);
    if !saved && items.is_object() {
        for (name, value) in items.as_object()? {
            if !name.is_empty() {
                literal(name).then_some(())?;
                output.insert(name.clone(), json!(vars.field(value)?));
            }
        }
    } else {
        for item in rows(items)? {
            item.as_object()?;
            if item["enabled"] == false {
                continue;
            }
            let mut key = field(&item["key"])?;
            if saved {
                key.is_ascii().then_some(())?;
                key = key.trim_matches([' ', '\t', '\n', '\r', '\x0b', '\x0c']);
            }
            if !key.is_empty() {
                let name = if saved {
                    key.to_ascii_lowercase()
                } else {
                    key.to_owned()
                };
                output.insert(name, json!(vars.field(&item["value"])?));
            }
        }
    }
    Some(Value::Object(output))
}

// For saved requests the authoritative URL and method always come from
// the authorized record. Leave cases and inherited headers to resolve().
fn resolve(input: &Value, data: &Value) -> Option<Value> {
    input.as_object()?;
    no_steps(input).then_some(())?;
    if input["id"].is_null() || input["id"] == "" {
        return Some(input.clone());
    }
    if !input["caseId"].is_null() && input["caseId"] != "" {
        return None;
    }
    let id = input["id"].as_str()?;
    let req = &data["requests"][id];
    if req["id"] != id || !no_steps(req) {
        return None;
    }
    let collection = req["collectionId"].as_str()?;
    let col = &data["collections"][collection];
    if col["id"] != collection || !no_steps(col) || !rows(&col["headers"])?.is_empty() {
        return None;
    }
    let mut folder = &req["folderId"];
    let mut seen = std::collections::HashSet::new();
    while !folder.is_null() && folder != "" {
        let key = folder.as_str()?;
        let parent = &data["folders"][key];
        if !seen.insert(key)
            || parent["id"] != key
            || !no_steps(parent)
            || !rows(&parent["headers"])?.is_empty()
        {
            return None;
        }
        folder = &parent["parentId"];
    }
    let mut merged = req.clone();
    merged.as_object_mut()?.extend(input.as_object()?.clone());
    for key in ["method", "url", "collectionId"] {
        merged[key] = req[key].clone();
    }
    merged["headers"].as_array()?;
    Some(merged)
}

// The scheduler has already resolved environment/collection precedence and
// assigned this iteration's indexes. Only cache parsed inputs for this job.
struct Variables<'a> {
    raw: &'a Value,
    typed: std::collections::HashSet<&'a str>,
    parsed: Map<String, Value>,
    remaining: usize,
}

fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

fn identifier(key: &str) -> Option<()> {
    (!key.is_empty()
        && !matches!(key, "__proto__" | "prototype" | "constructor")
        && key.chars().all(|c| {
            c.is_ascii_alphanumeric()
                || matches!(c, '_' | '-' | '$')
                || ('\u{4e00}'..='\u{9fff}').contains(&c)
        }))
    .then_some(())
}

impl<'a> Variables<'a> {
    fn new(data: &'a Value) -> Option<Self> {
        Some(Self {
            raw: &data["runtimeVars"],
            typed: keys(&data["jsonKeys"])?.into_iter().collect(),
            parsed: Map::new(),
            remaining: 4 * 1024 * 1024,
        })
    }

    fn root(&mut self, key: &str) -> Option<&Value> {
        identifier(key)?;
        let raw = self.raw.get(key)?;
        let text = raw.as_str()?;
        if !self.typed.contains(key) {
            return Some(raw);
        }
        if !self.parsed.contains_key(key) {
            self.remaining = self.remaining.checked_sub(text.len())?;
            let tree = serde_json::from_str(text).ok()?;
            // Decimal and JS property-order edge cases need the exact parser.
            if !plain_json(&tree) {
                return None;
            }
            self.parsed.insert(key.into(), tree);
        }
        self.parsed.get(key)
    }

    fn read(&mut self, path: &str) -> Option<Value> {
        let path = js_trim(path);
        if self.raw.get(path).is_some() {
            return self.root(path).cloned();
        }
        let end = path.find(['.', '['])?;
        let mut rest = &path[end..];
        let mut parts = Vec::new();
        while !rest.is_empty() {
            if let Some(after) = rest.strip_prefix('[') {
                let (index, tail) = after.split_once(']')?;
                let index = js_trim(index);
                // Numeric index syntax wins even if a variable named "-1" exists.
                if index
                    .strip_prefix('-')
                    .is_some_and(|s| s.bytes().all(|c| c.is_ascii_digit()))
                {
                    return None;
                }
                let index = if index.bytes().all(|c| c.is_ascii_digit()) {
                    index.parse::<usize>().ok()?
                } else {
                    match self.root(index)? {
                        Value::String(s) if s.bytes().all(|c| c.is_ascii_digit()) => {
                            s.parse().ok()?
                        }
                        n => usize::try_from(n.as_u64()?).ok()?,
                    }
                };
                parts.push(Ok(index));
                rest = tail;
            } else {
                let after = rest.strip_prefix('.')?;
                let (key, tail) = after.split_at(after.find(['.', '[']).unwrap_or(after.len()));
                identifier(key)?;
                parts.push(Err(key));
                rest = tail;
            }
        }
        let mut value = self.root(&path[..end])?;
        for (i, part) in parts.iter().enumerate() {
            value = match *part {
                Ok(index) => value.as_array()?.get(index)?,
                Err("length") if value.is_array() && i + 1 == parts.len() => {
                    return Some(json!(value.as_array()?.len()))
                }
                Err(key) => value.as_object()?.get(key)?,
            };
        }
        Some(value.clone())
    }

    fn field(&mut self, v: &Value) -> Option<String> {
        self.render(if v.is_null() { "" } else { v.as_str()? })
    }

    fn render(&mut self, text: &str) -> Option<String> {
        if literal(text) {
            return Some(text.into());
        }
        if text.contains('@')
            || !text.contains("{{")
            || (js_trim(text).starts_with(['{', '[']) && !js_trim(text).starts_with("{{"))
        {
            return None;
        }
        self.expand(text)
    }

    fn expand(&mut self, mut text: &str) -> Option<String> {
        let mut out = String::new();
        while let Some((before, after)) = text.split_once("{{") {
            out.push_str(before);
            let (name, tail) = after.split_once("}}")?;
            let value = as_text(self.read(name)?);
            if value.contains("{{") {
                return None;
            }
            self.remaining = self.remaining.checked_sub(value.len())?;
            out.push_str(&value);
            text = tail;
        }
        out.push_str(text);
        Some(out)
    }

    // Validate the template separately from its values. Mock.js operates
    // before substitution. A quoted slot is text, an unquoted one is typed.
    fn json_body(&mut self, text: &str) -> Option<String> {
        if !text.contains("{{") {
            return if js_trim(text).starts_with(['{', '[']) {
                body_text(text)
            } else {
                None
            };
        }
        if text.len() > 1024 * 1024
            || text.contains(['@', '\\'])
            || text.contains("__LOOP_TEMPLATE_SLOT_")
        {
            return None;
        }
        let mut quoted = false;
        let mut rest = text;
        let mut protected = String::new();
        let mut rendered = String::new();
        while let Some((before, after)) = rest.split_once("{{") {
            quoted ^= before.matches('"').count() % 2 != 0;
            let (name, tail) = after.split_once("}}")?;
            let value = self.read(name)?;
            let encoded = if quoted {
                let escaped = json!(as_text(value)).to_string();
                escaped[1..escaped.len() - 1].to_owned()
            } else {
                value.to_string()
            };
            self.remaining = self.remaining.checked_sub(encoded.len())?;
            protected.push_str(before);
            protected.push_str(if quoted {
                "__LOOP_TEMPLATE_SLOT_"
            } else {
                "\"__LOOP_TEMPLATE_SLOT_\""
            });
            rendered.push_str(before);
            rendered.push_str(&encoded);
            rest = tail;
        }
        protected.push_str(rest);
        rendered.push_str(rest);
        let tree: Value = serde_json::from_str(&protected).ok()?;
        fn static_keys(tree: &Value) -> bool {
            match tree {
                Value::Array(items) => items.iter().all(static_keys),
                Value::Object(map) => map
                    .iter()
                    .all(|(k, v)| !k.contains("__LOOP_TEMPLATE_SLOT_") && static_keys(v)),
                _ => true,
            }
        }
        if !plain_json(&tree) || !static_keys(&tree) {
            return None;
        }
        Some(serde_json::from_str::<Value>(&rendered).ok()?.to_string())
    }
}

fn as_text(value: Value) -> String {
    match value {
        Value::String(s) => s,
        other => other.to_string(),
    }
}

struct Assertion {
    name: String,
    source: Source,
    op: String,
    expected: String,
}

enum Source {
    Number(&'static str, u64),
    Header(String),
    Body,
}

impl Assertion {
    fn parse(item: &Value, vars: &mut Variables) -> Option<Self> {
        let kind = item["type"].as_str()?;
        let op = match item["op"].as_str() {
            Some(s) => s,
            None if kind == "bodyContains" && item["op"].is_null() => "contains",
            _ => return None,
        };
        let (source, name, expected) = match kind {
            "status" | "time" => {
                if !matches!(op, "eq" | "neq" | "gt" | "gte" | "lt" | "lte") {
                    return None;
                }
                let (input, output, unit) = if kind == "status" {
                    ("value", "status", "")
                } else {
                    ("ms", "durationMs", "ms")
                };
                let n = item[input].as_u64()?;
                if n > 9_007_199_254_740_991 {
                    return None;
                }
                (
                    Source::Number(output, n),
                    format!("{kind} {op} {n}{unit}"),
                    String::new(),
                )
            }
            "header" | "bodyContains" => {
                let (source, label) = if kind == "header" {
                    let key = item["name"].as_str()?;
                    key.is_ascii().then_some(())?;
                    (
                        Source::Header(key.to_ascii_lowercase()),
                        format!("header {key}"),
                    )
                } else {
                    (Source::Body, "body".to_owned())
                };
                let raw = if item["value"].is_null() {
                    ""
                } else {
                    item["value"].as_str()?
                };
                let expected = match op {
                    "empty" | "notEmpty" | "exists" | "notExists" => String::new(),
                    "contains" | "notContains" | "eq" | "neq" => vars.expand(raw)?,
                    _ => return None,
                };
                (
                    source,
                    js_trim(&format!("{label} {op} {raw}")).to_owned(),
                    expected,
                )
            }
            _ => return None,
        };
        Some(Self {
            source,
            name,
            op: op.into(),
            expected,
        })
    }

    fn check(&self, result: &Value) -> Value {
        let passed = match &self.source {
            Source::Number(key, expected) => {
                result[*key]
                    .as_u64()
                    .is_some_and(|n| match self.op.as_str() {
                        "eq" => n == *expected,
                        "neq" => n != *expected,
                        "lt" => n < *expected,
                        "lte" => n <= *expected,
                        "gt" => n > *expected,
                        "gte" => n >= *expected,
                        _ => false,
                    })
            }
            source => {
                let value = if let Source::Header(key) = source {
                    result["headers"][key].as_str()
                } else {
                    result["body"].as_str()
                };
                let s = value.unwrap_or_default();
                match self.op.as_str() {
                    "exists" => value.is_some(),
                    "notExists" => value.is_none(),
                    "empty" => js_trim(s).is_empty(),
                    "notEmpty" => !js_trim(s).is_empty(),
                    "contains" => s.contains(&self.expected),
                    "notContains" => !s.contains(&self.expected),
                    "eq" => s == self.expected,
                    "neq" => s != self.expected,
                    _ => false,
                }
            }
        };
        let mut test = json!({"name":self.name, "passed":passed});
        if !passed {
            test["error"] = json!("未通过");
        }
        test
    }
}

// Only ordinary loop steps with deterministic local effects. A case, conditional,
// script, environment write or ambiguous expansion falls back before any I/O.
pub(super) fn prepare(job: &Value) -> Option<Request> {
    let input = &job["input"];
    let ops = rows(&input["preOps"])?;
    if ops.is_empty() {
        return prepare_plain(job);
    }
    if !input["id"].is_null()
        || !job["data"]["runtimeVars"].is_object()
        || !rows(&input["postOps"])?.is_empty()
        || !input["postScript"].as_str().unwrap_or_default().is_empty()
        || ops.len() > 64
        || ops.iter().any(|op| {
            !op["when"].is_null() || !matches!(op["type"].as_str(), Some("setVar" | "setHeader"))
        })
    {
        return None;
    }
    let mut prepared = job.clone();
    prepared["input"]["preOps"] = json!([]);
    prepared["input"]["preScript"] = Value::Null;
    let mut changes = Map::new();
    let mut remaining = 4usize * 1024 * 1024;
    for op in ops {
        let mut vars = Variables::new(&prepared["data"])?;
        vars.remaining = remaining;
        let key = op["key"].as_str()?;
        let raw = op["value"].as_str()?;
        if op["type"] == "setHeader" {
            let name = vars.expand(key)?;
            let name = js_trim(&name);
            if name.is_empty() || !name.is_ascii() || name == "__proto__" {
                return None;
            }
            let text = vars.expand(raw)?;
            remaining = vars.remaining;
            if prepared["input"]["headers"].is_null() {
                prepared["input"]["headers"] = json!([]);
            }
            let headers = prepared["input"]["headers"].as_array_mut()?;
            if headers.iter().any(|h| {
                !h["key"]
                    .as_str()
                    .is_some_and(|s| s.is_ascii() && literal(s))
            }) {
                return None;
            }
            headers.retain(|h| {
                !h["key"]
                    .as_str()
                    .is_some_and(|k| k.eq_ignore_ascii_case(name))
            });
            headers.push(json!({"key":name,"value":text}));
        } else {
            if op["scope"] != "temp" {
                return None;
            }
            let key = js_trim(key);
            identifier(key)?;
            let trimmed = js_trim(raw);
            let value = if let Some(path) = trimmed
                .strip_prefix("{{")
                .and_then(|s| s.strip_suffix("}}"))
            {
                vars.read(path)?
            } else {
                Value::String(vars.expand(raw)?)
            };
            let typed = !value.is_string();
            let text = as_text(value);
            remaining = vars.remaining.checked_sub(text.len())?;
            let data = &mut prepared["data"];
            let temp = data["tempKeys"].as_array_mut()?;
            if !temp.iter().any(|k| k == key) {
                temp.push(json!(key));
            }
            let types = data["jsonKeys"].as_array_mut()?;
            if !typed {
                types.retain(|k| k != key);
            } else if !types.iter().any(|k| k == key) {
                types.push(json!(key));
            }
            data["runtimeVars"][key] = Value::String(text);
            if data["runtimeVars"][key] != job["data"]["runtimeVars"][key] {
                changes.insert(key.to_owned(), data["runtimeVars"][key].clone());
            } else {
                changes.remove(key);
            }
        }
    }
    let mut request = prepare_plain(&prepared)?;
    request.output["runtimeVars"] = Value::Object(changes);
    Some(request)
}

fn prepare_plain(job: &Value) -> Option<Request> {
    let data = &job["data"];
    data["vars"].as_object()?;
    for key in ["blocked", "maskedValues"] {
        if !rows(&data[key])?.is_empty() {
            return None;
        }
    }
    if !data["setupOnly"].is_null() && data["setupOnly"] != false {
        return None;
    }
    let mut q = resolve(&job["input"], data)?;
    let runtime = data["runtimeVars"].is_object();
    if !runtime && !data["runtimeVars"].is_null() {
        return None;
    }
    if !runtime {
        // Eager variable expansion can throw even for an unused template.
        data["defaults"].as_object()?;
        for layer in std::iter::once(&data["defaults"]).chain(data["vars"].as_object()?.values()) {
            if !layer.is_null()
                && layer
                    .as_object()?
                    .values()
                    .any(|v| !v.as_str().is_some_and(|s| !s.contains("{{")))
            {
                return None;
            }
        }
    }
    if !runtime && !rows(&q["assertions"])?.is_empty() {
        return None;
    }
    let mut vars = Variables::new(data)?;
    let assertions = rows(&q["assertions"])?
        .iter()
        .map(|item| Assertion::parse(item, &mut vars))
        .collect::<Option<Vec<_>>>()?;
    let url = vars.field(&q["url"])?;
    if url.contains(['{', '}']) {
        return None;
    }
    let method = if q["method"].is_null() || q["method"] == "" {
        "GET".to_owned()
    } else {
        let method = q["method"].as_str()?;
        method.is_ascii().then(|| method.to_ascii_uppercase())?
    };
    if !q["timeoutMs"].is_null() && q["timeoutMs"].as_u64().is_none() {
        return None;
    }
    let mut query = Vec::new();
    for item in rows(&q["query"])? {
        item.as_object()?;
        if item["enabled"] != false {
            let key = item["key"].as_str()?;
            if !key.is_empty() {
                query.push((vars.render(key)?, vars.field(&item["value"])?));
            }
        }
    }
    if !q["auth"].is_null() {
        for value in q["auth"].as_object_mut()?.values_mut() {
            *value = Value::String(vars.field(value)?);
        }
    }
    let mode = if method == "HEAD" {
        "none"
    } else {
        q.get("bodyMode").map_or(Some("none"), Value::as_str)?
    };
    let mode = mode.to_owned();
    let text = match mode.as_str() {
        "none" => String::new(),
        "raw" | "json" => {
            let text = q.get("bodyText").map_or(Some(""), Value::as_str)?;
            if runtime && mode == "json" {
                vars.json_body(text)?
            } else if text.contains("{{") {
                // Only arrays and objects go through Mock.js compression.
                // Invalid JSON with unquoted slots is ambiguous in raw mode.
                let trimmed = js_trim(text);
                if trimmed.starts_with(['{', '[']) && !trimmed.starts_with("{{") {
                    if text.len() > 1024 * 1024 || text.contains('@') {
                        return None;
                    }
                    let tree = serde_json::from_str::<Value>(text).ok()?;
                    plain_json(&tree).then_some(())?;
                    vars.expand(&tree.to_string())?
                } else {
                    vars.render(text)?
                }
            } else {
                body_text(text)?
            }
        }
        "multipart" | "urlencoded" => {
            if !q["formItems"].is_null() {
                for item in q["formItems"].as_array_mut()? {
                    item["key"].as_str()?;
                    if item["kind"] == "file" {
                        item["id"].as_str()?;
                    } else if item["enabled"] != false && item["key"] != "" {
                        item["value"] = Value::String(vars.field(&item["value"])?);
                    }
                }
            }
            String::new()
        }
        _ => return None,
    };
    let saved = !q["id"].is_null() && q["id"] != "";
    let wire = json!({
        "url":url, "method":method, "headers":headers(&q, saved, &mut vars)?, "query":query,
        "cookies":data["cookies"], "timeoutMs":q["timeoutMs"], "authMode":q["authMode"],
        "auth":q["auth"], "bodyMode":mode, "bodyText":text, "formItems":q["formItems"],
    });
    let mut output = json!({"cookies":[], "envWrites":{}, "collectionWrites":{},
        "tempKeys":keys(&data["tempKeys"])?});
    if runtime {
        output["runtimeVars"] = json!({});
        data["jsonKeys"].as_array()?;
        output["jsonKeys"] = json!(keys(&data["jsonKeys"])?);
    }
    Some(Request {
        wire,
        assertions,
        store_cookies: data["cookies"].is_array(),
        output,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::engine;
    use axum::{routing::post, Router};
    use tokio::sync::oneshot;

    fn job(input: Value) -> Value {
        json!({"input":input, "data":{"vars":{}, "defaults":{}, "cookies":[], "blocked":[]}})
    }

    #[test]
    fn dynamic_or_sensitive_requests_stay_in_full_engine() {
        assert!(body_text(r#"{"x":"{{}}","x":1}"#).is_none());
        for input in [
            json!({"url":"{{base}}/items"}),
            json!({"url":"http://localhost/{id}"}),
            json!({"preScript":"throw Error('stop')"}),
            json!({"postOps":[{"type":"script"}]}),
            json!({"assertions":[{"type":"status"}]}),
            json!({"bodyMode":"json","bodyText":r#"{"list|1-5":[0]}"#}),
            json!({"bodyMode":"raw","bodyText":r#"{"name":"\u0040name"}"#}),
            json!({"auth":{"token":"{{secret}}"}}),
            json!({"query":[{"key":"q","value":"@integer"}]}),
        ] {
            assert!(prepare(&job(input.clone())).is_none(), "{input}");
        }
        for (key, value) in [
            ("maskedValues", json!(["secret"])),
            ("blocked", json!(["http://localhost"])),
            ("defaults", json!({"unused":"{{missing}}"})),
            ("setupOnly", json!(true)),
        ] {
            let mut input = job(json!({"url":"http://localhost/"}));
            input["data"][key] = value;
            assert!(prepare(&input).is_none(), "{key}");
        }
    }

    #[test]
    fn saved_request_uses_record_and_checks_ancestors() {
        let mut input = job(json!({"id":"r","url":"http://wrong/","method":"POST"}));
        input["data"]["requests"] = json!({"r":{
            "id":"r", "folderId":"f","collectionId":"c","url":"http://right/","method":"HEAD",
            "headers":[{"key":" X-A ","value":"a"},{"key":"x-a","value":"b"}],
            "bodyMode":"raw","bodyText":"{{ignored}}"
        }});
        input["data"]["collections"] = json!({"c":{"id":"c","headers":[]}});
        input["data"]["folders"] = json!({"f":{"id":"f","headers":[]}});
        let wire = prepare(&input).unwrap().wire;
        assert_eq!(wire["method"], "HEAD");
        assert_eq!(wire["url"], "http://right/");
        assert_eq!(wire["bodyMode"], "none");
        assert_eq!(wire["headers"], json!({"x-a":"b"}));
        input["data"]["folders"]["f"]["preOps"] = json!([{"type":"script"}]);
        assert!(prepare(&input).is_none());
    }

    #[test]
    fn ambiguous_loop_templates_and_steps_fall_back_before_send() {
        let mut input = job(json!({"url":"http://localhost/", "bodyMode":"json"}));
        input["data"]["runtimeVars"] =
            json!({"rows":"[1,2]","-1":"0","i":"2","big":"9007199254740993","nested":"{{i}}"});
        input["data"]["jsonKeys"] = json!(["rows", "i", "big"]);
        for text in [
            "{{rows[i]}}",
            "{{rows[-1]}}",
            "{{missing}}",
            "{{rows.constructor}}",
            "{{big}}",
            r#"{"{{i}}":1}"#,
            r#"{"k":"@name","n":{{i}}}"#,
        ] {
            input["input"]["bodyText"] = json!(text);
            assert!(prepare(&input).is_none(), "{text}");
        }
        input["input"]["bodyText"] = json!("{{rows[1]}}");
        assert_eq!(prepare(&input).unwrap().wire["bodyText"], "2");
        input["input"]["assertions"] = json!([{"type":"script","code":"throw Error('oops')"}]);
        assert!(prepare(&input).is_none());
        input["input"]["assertions"] = json!([]);
        input["input"]["url"] = json!("http://localhost/{{nested}}");
        assert!(prepare(&input).is_none());
    }

    #[tokio::test]
    async fn compare_with_script_engine_on_loopback() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let router = Router::new().route(
            "/",
            post(|body: String| async {
                (
                    [
                        ("set-cookie", "id=next"),
                        ("date", "Mon, 01 Jan 2024 00:00:00 GMT"),
                    ],
                    body,
                )
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::new();
        for (mode, templated) in ["json", "urlencoded", "raw", "none"]
            .into_iter()
            .flat_map(|mode| [(mode, false), (mode, true)])
        {
            let mut input = job(json!({
                "url":url,"method":"post","authMode":"bearer","auth":{"token":"test"},
                "headers":[{"key":"X-Enabled","value":"yes"},{"key":"X-Skip","enabled":false}],
                "query":[{"key":"q","value":"a b"},{"key":"q","value":"c"}],
                "bodyMode":mode,"bodyText":r#"{ "ok": true, "n": 42 }"#,
                "formItems":[{"key":"a","value":"a b"},{"key":"b","enabled":false}]
            }));
            input["data"]["cookies"] = json!([{"domain":"127.0.0.1","name":"id","value":"old"}]);
            input["data"]["runtimeVars"] =
                json!({"n":"42","i":"1","rows":r#"[{"v":"0"},{"v":"a b"}]"#,"title":"a\"b"});
            input["data"]["jsonKeys"] = json!(["n", "i", "rows"]);
            input["data"]["tempKeys"] = json!(["temp"]);
            if templated {
                input["input"]["url"] = json!(format!("{url}?idx={{{{i}}}}"));
                input["input"]["preOps"] = json!([
                    {"type":"setVar","scope":"temp","key":"item","value":"{{rows[i].v}}"},
                    {"type":"setVar","scope":"temp","key":"size","value":"{{rows.length}}"},
                    {"type":"setHeader","key":"x-enabled","value":"item-{{item}}"}
                ]);
                input["input"]["query"][0]["value"] = json!("{{item}}");
                input["input"]["headers"][0]["value"] = json!("count-{{rows.length}}");
                input["input"]["formItems"][0]["value"] = json!("{{rows[1].v}}");
                input["input"]["bodyText"] = json!(
                    r#"{ "n":{{n}}, "str":"{{n}}", "item":{{rows[i]}}, "title":"{{title}}" }"#
                );
                input["input"]["assertions"] = json!([
                    {"type":"status","op":"eq","value":200},
                    {"type":"status","op":"gte","value":400},
                    {"type":"time","op":"lt","ms":30000},
                    {"type":"header","name":"Set-Cookie","op":"contains","value":"id="},
                    {"type":"header","name":"Missing","op":"notExists"},
                    {"type":"bodyContains","value":"{{n}}"}
                ]);
                if mode == "raw" {
                    input["input"]["bodyText"] = json!(r#"  "{{n}}"  "#);
                }
            }
            let native = prepare(&input).unwrap();
            let mut actual = native.send(&client, &Files::new(), false).await.unwrap();
            let (_keep, rx) = oneshot::channel();
            let mut expected =
                engine::execute_script(input.to_string(), Files::new(), client.clone(), rx, false)
                    .await
                    .unwrap();
            for value in [&mut expected, &mut actual] {
                value["result"]["durationMs"] = json!(0);
            }
            assert_eq!(actual, expected, "{mode} templated={templated}");
            assert_eq!(actual["cookies"][0]["values"][0], "id=next");
            assert_eq!(
                actual["result"]["actualRequest"]["headers"]["authorization"],
                "[REDACTED]"
            );
        }
        server.abort();
    }

    #[tokio::test]
    async fn native_dispatch_obeys_cancellation_and_mcp_limits() {
        let input = job(json!({"url":"http://127.0.0.1/%6dcp","mcp":true}));
        assert!(prepare(&input).is_some());
        let (tx, rx) = oneshot::channel();
        tx.send(()).unwrap();
        let send =
            |rx| engine::execute(input.to_string(), Files::new(), reqwest::Client::new(), rx);
        assert_eq!(send(rx).await.unwrap_err(), "请求已终止");
        let (_keep, rx) = oneshot::channel();
        assert_eq!(send(rx).await.unwrap_err(), "MCP 无权访问管理接口");
    }
}
