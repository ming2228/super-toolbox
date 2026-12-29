// Use the registry generated from the same schemas as the compatibility
// dispatcher. This path never authorizes a tool from the public catalog alone.
use super::*;
use std::sync::LazyLock;
static REGISTRY: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(concat!(env!("OUT_DIR"), "/catalog.json")))
        .expect("embedded MCP catalog")
});
const LEGACY: [&str; 3] = ["2025-11-25", "2025-06-18", "2025-03-26"];
const CURRENT: &str = "2026-07-28";
fn list(scopes: &[String]) -> Option<Value> {
    let mut tools = Vec::new();
    let order = REGISTRY["keys"].as_array()?;
    for table in REGISTRY["tables"].as_array()? {
        let mut mask = 0usize;
        for (i, key) in table["scopes"].as_array()?.iter().enumerate() {
            if scopes.iter().any(|s| key == s) {
                mask |= 1 << i
            }
        }
        for index in table["entries"][mask].as_array()? {
            tools.push(&REGISTRY["pool"][index.as_u64()? as usize]);
        }
    }
    tools.sort_by_key(|v| order.iter().position(|n| *n == v["name"]));
    Some(json!({"tools":tools}))
}

fn effective(saved: Vec<String>, allowed: &Value) -> Option<Vec<String>> {
    let allowed = allowed.as_array()?;
    let mut out = Vec::new();
    for key in saved {
        if matches!(
            key.as_str(),
            "project" | "project.query" | "project.debug" | "project.full"
        ) {
            if let Some(scope) = ["project.full", "project.query"]
                .into_iter()
                .find(|s| allowed.iter().any(|v| v == s))
            {
                out.push(scope.into())
            }
        } else if allowed.iter().any(|v| v == &key) {
            out.push(key)
        }
    }
    Some(out)
}

fn tool(host: &Host, params: &Value, scopes: &[String]) -> Option<Value> {
    let name = params["name"].as_str()?;
    let args = &params["arguments"];
    if !scopes.iter().any(|s| s == "strings") {
        return None;
    }
    let value = match name {
        "string_generate_id" => match args["type"].as_str()? {
            "uuid" => json!({"id":uuid::Uuid::new_v4().to_string()}),
            "snowflake" => json!({"id":next_id().ok()?}),
            _ => return None,
        },
        "string_base64" => {
            let text = args["input"].as_str()?;
            if text.encode_utf16().count() > 64000 {
                return None;
            }
            let op = match args["operation"].as_str()? {
                "encode" => "encode64",
                "decode" => "decode64",
                _ => return None,
            };
            let text = host.keys.call(op, text.to_owned(), String::new()).ok()?;
            json!({"text":text})
        }
        _ => return None,
    };
    let text = value.to_string();
    if text.encode_utf16().count() > 96000 {
        return None;
    }
    Some(json!({"structuredContent":value,"content":[{"type":"text","text":text}]}))
}

pub(super) fn rpc(host: &Host, req: &Value) -> Option<Value> {
    let b = &req["body"];
    if b["jsonrpc"] != "2.0" || req["gitReady"] == true {
        return None;
    }
    let method = b["method"].as_str()?;
    let h = &req["mcpHeaders"];
    let params = &b["params"];
    let meta = &params["_meta"];
    let version = meta.get("io.modelcontextprotocol/protocolVersion");
    let caps = meta.get("io.modelcontextprotocol/clientCapabilities");
    let modern = version.is_some()
        || caps.is_some()
        || method == "server/discover"
        || h.get("version")
            .is_some_and(|v| !LEGACY.contains(&v.as_str().unwrap_or("")));
    if h["invalid"] == true
        || h.get("method").is_some_and(|v| v != method)
        || h.get("name")
            .is_some_and(|v| method != "tools/call" || *v != params["name"])
    {
        return None;
    }
    if modern
        && (h["method"] != method
            || h["version"] != CURRENT
            || version?.as_str()? != CURRENT
            || !caps?.is_object()
            || method == "tools/call" && !h["name"].is_string())
    {
        return None;
    }
    if b.get("id").is_some_and(|id| {
        !id.is_string()
            && !id
                .as_i64()
                .is_some_and(|n| n.unsigned_abs() <= 9007199254740991)
    }) {
        return None;
    }
    let auth = req["authorization"].as_str()?;
    if !auth.get(..7)?.eq_ignore_ascii_case("Bearer ") {
        return None;
    }
    let token = &auth[7..];
    if token.len() != 49
        || !token.starts_with("ntmcp_")
        || !token[6..]
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return None;
    }
    let hash = host.keys.call("hash", token.into(), String::new()).ok()?;
    let (id, raw): (String, String) = host
        .db
        .query_row(
            "SELECT id,permissions FROM mcp_key WHERE enabled=1 AND token_hash=?",
            [hash],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .ok()?;
    let scopes = effective(serde_json::from_str(&raw).ok()?, &req["allowedPermissions"])?;
    if b.get("id").is_none() {
        return Some(success(Value::Null));
    }
    let mut reply = json!({"jsonrpc":"2.0","id":b["id"]});
    if modern {
        reply["modernServerInfo"] = REGISTRY["serverInfo"].clone()
    }
    reply["result"] = match method {
        "initialize" if !modern => {
            let v = params["protocolVersion"]
                .as_str()
                .filter(|v| LEGACY.contains(v))
                .unwrap_or(LEGACY[0]);
            json!({"protocolVersion":v,"capabilities":{"tools":{}},"serverInfo":REGISTRY["serverInfo"]})
        }
        "ping" => json!({}),
        "server/discover" => {
            json!({"supportedVersions":[CURRENT,LEGACY[0],LEGACY[1],LEGACY[2]],"capabilities":{"tools":{}}})
        }
        "tools/list" => list(&scopes)?,
        "tools/call"
            if params["name"] == "json_script_run" && scopes.iter().any(|s| s == "json.script") =>
        {
            let mut args = params["arguments"].clone();
            let code = args["code"].as_str()?;
            let source = args["source"].as_str()?;
            if args.as_object()?.len() != 3
                || !matches!(
                    args["language"].as_str()?,
                    "javascript" | "typescript" | "lua" | "python" | "php" | "ruby"
                )
                || code.is_empty()
                || source.is_empty()
                || code.encode_utf16().count() > 65536
                || source.encode_utf16().count() > 1024 * 1024
            {
                return None;
            }
            args["name"] = json!("json_script_run");
            args["owner"] = json!(json!([id, "json", true]).to_string());
            reply["dataRequest"] = args;
            return Some(success(reply));
        }
        "tools/call"
            if params["name"] == "json_script_read"
                && scopes.iter().any(|s| s == "json.script") =>
        {
            let args = &params["arguments"];
            let file = args["fileId"].as_str()?;
            let offset = args["offset"].as_u64()?;
            if args.as_object()?.len() != 2
                || offset > 9007199254740991
                || file.len() != 32
                || !file
                    .bytes()
                    .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
            {
                return None;
            }
            reply["dataRequest"] = json!({"name":"json_script_read","fileId":file,"offset":offset,"owner":json!([id,"json",true]).to_string()});
            return Some(success(reply));
        }
        "tools/call" => tool(host, params, &scopes)?,
        _ => return None,
    };
    Some(success(reply))
}

pub(super) fn settings(host: &Host, input: &Value) -> Option<Result<Value, String>> {
    let method = input["method"].as_str()?;
    let path = input["path"].as_str()?.strip_prefix("mcpSettings/keys")?;
    if !matches!(method, "POST" | "DELETE" | "PATCH")
        || input["headers"]["cookie"]
            .as_str()
            .is_some_and(|s| s.contains("super_toolbox_vault_session="))
    {
        return None;
    }
    let headers = &input["headers"];
    if !matches!(
        headers["sec-fetch-site"].as_str().unwrap_or(""),
        "" | "none" | "same-origin"
    ) || headers["x-super-toolbox-mcp-settings"] != "1"
    {
        return None;
    }
    let db = &host.db;
    if !db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM app_config WHERE id='user_key_enabled' AND content='1')",
            [],
            |r| r.get::<_, bool>(0),
        )
        .ok()?
    {
        return None;
    }
    let b = &input["body"];
    let scopes = || -> Option<Vec<String>> {
        let mut result = vec![];
        let a = b["permissions"].as_array()?;
        let allowed = input["allowedPermissions"].as_array()?;
        if a.is_empty() || a.len() > 15 {
            return None;
        }
        for k in a {
            let s = k.as_str()?.to_owned();
            if !allowed.contains(k)
                || !matches!(
                    s.as_str(),
                    "strings"
                        | "json.script"
                        | "redis.read"
                        | "redis.write"
                        | "redis.delete"
                        | "logs.read"
                        | "http.read"
                        | "http.execute"
                        | "database.read"
                        | "database.insert"
                        | "database.update"
                        | "database.delete"
                        | "database.drop"
                        | "project"
                        | "git"
                )
            {
                return None;
            }
            if !result.contains(&s) {
                result.push(s)
            }
        }
        Some(result)
    };
    if method == "POST" && path.is_empty() {
        let name = trim(b["name"].as_str()?);
        if name.is_empty() || name.encode_utf16().count() > 80 {
            return None;
        }
        let permissions = scopes()?;
        let id = uuid::Uuid::new_v4().to_string();
        let token = format!(
            "ntmcp_{}",
            host.keys
                .call("random", String::new(), String::new())
                .ok()?
        );
        let hint = format!("ntmcp_…{}", &token[token.len() - 6..]);
        let hash = host.keys.call("hash", token.clone(), String::new()).ok()?;
        let row=db.query_row("INSERT INTO mcp_key(id,name,hint,token_hash,enabled,permissions,created_at) VALUES(?,?,?,?,1,?,unixepoch()) RETURNING created_at",params![id,name,hint,hash,json!(permissions).to_string()],|r|r.get::<_,i64>(0));
        return Some(row.map(|ts|success(json!({"key":{"id":id,"name":name,"hint":hint,"enabled":true,"permissions":permissions,"createdAt":ts},"token":token}))).map_err(|e|e.to_string()));
    }
    let id = path.strip_prefix('/')?;
    uuid::Uuid::parse_str(id).ok()?;
    let result = match method {
        "DELETE" => db.execute("DELETE FROM mcp_key WHERE id=?", [id]),
        "PATCH" if b.get("enabled").is_none() => db.execute(
            "UPDATE mcp_key SET permissions=? WHERE id=?",
            params![json!(scopes()?).to_string(), id],
        ),
        "PATCH" if b["enabled"] == false && b.get("permissions").is_none() => {
            db.execute("UPDATE mcp_key SET enabled=0 WHERE id=?", [id])
        }
        _ => return None,
    };
    Some(
        result
            .map(|n| {
                if n == 0 {
                    error(404, "MCP 密钥不存在")
                } else {
                    success(Value::Null)
                }
            })
            .map_err(|e| e.to_string()),
    )
}
