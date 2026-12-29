use reqwest::{
    header::{HeaderMap, HeaderName, HeaderValue, CONTENT_TYPE},
    multipart::{Form, Part},
    Client, Method, Url,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
pub type Files = HashMap<String, (String, String, axum::body::Bytes)>;
type Failure = Box<dyn std::error::Error + Send + Sync>;

pub async fn send(
    client: &Client,
    raw: &str,
    files: &Files,
    restricted: bool,
) -> Result<Value, Failure> {
    let q: Value = serde_json::from_str(raw)?;
    send_value(client, &q, files, restricted).await
}
pub(super) async fn send_value(
    client: &Client,
    q: &Value,
    files: &Files,
    restricted: bool,
) -> Result<Value, Failure> {
    let s = |key: &str| q[key].as_str().unwrap_or_default();
    let mut url = Url::parse(s("url"))?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("仅支持不含凭据的 HTTP/HTTPS 地址".into());
    }
    if restricted {
        let path = percent_encoding::percent_decode_str(url.path())
            .decode_utf8()?
            .to_ascii_lowercase();
        if path.split(['/', '\\']).any(|p| {
            matches!(
                p,
                "mysqlconn"
                    | "databasemanager"
                    | "dbmigrate"
                    | "datashare"
                    | "httpclient"
                    | "vault"
                    | "mcpsettings"
                    | "redis"
                    | "git"
                    | "localfiles"
                    | "batchdownload"
                    | "imagetools"
                    | "quicksql"
                    | "jsoneditor"
                    | "mindmap"
                    | "documentviewer"
                    | "mcp"
                    | "iconfont"
                    | "tencentcos"
            )
        }) {
            return Err("MCP 无权访问管理接口".into());
        }
    }
    let query: Vec<(String, String)> = serde_json::from_value(q["query"].clone())?;
    if !query.is_empty() {
        url.query_pairs_mut().extend_pairs(query);
    }
    let method = Method::from_bytes(s("method").as_bytes())?;
    if !matches!(
        method,
        Method::GET
            | Method::POST
            | Method::PUT
            | Method::PATCH
            | Method::DELETE
            | Method::OPTIONS
            | Method::HEAD
    ) {
        return Err("不支持的 HTTP 方法".into());
    }
    let mut headers = HeaderMap::new();
    if let Some(map) = q["headers"].as_object() {
        for (k, v) in map {
            let key = HeaderName::from_bytes(k.as_bytes())?;
            if matches!(
                key.as_str(),
                "host"
                    | "content-length"
                    | "transfer-encoding"
                    | "x-super-toolbox-desktop"
                    | "x-node-tools-desktop"
            ) {
                continue;
            }
            headers.insert(key, HeaderValue::from_str(v.as_str().unwrap_or(""))?);
        }
    }
    if let Some(rows) = q["cookies"].as_array() {
        let mut pairs = Vec::new();
        for row in rows {
            let path = row["path"].as_str().unwrap_or("/");
            if row["domain"].as_str() != url.host_str()
                || !(url.path() == path
                    || url
                        .path()
                        .starts_with(&format!("{}/", path.trim_end_matches('/'))))
            {
                continue;
            }
            if let (Some(name), Some(value)) = (row["name"].as_str(), row["value"].as_str()) {
                pairs.push(format!("{name}={value}"));
            }
        }
        if !pairs.is_empty() {
            if let Some(existing) = headers.get("cookie") {
                pairs.insert(0, existing.to_str()?.to_owned());
            }
            let mut value = HeaderValue::from_str(&pairs.join("; "))?;
            value.set_sensitive(true);
            headers.insert("cookie", value);
        }
    }
    let timeout = Duration::from_millis(q["timeoutMs"].as_u64().unwrap_or(30000).clamp(1, 120000));
    let mut builder = client.request(method.clone(), url.clone()).timeout(timeout);
    let auth = |k: &str| q["auth"][k].as_str().unwrap_or("");
    if matches!(s("authMode"), "bearer" | "basic" | "custom") {
        headers.remove("authorization");
    }
    builder = match s("authMode") {
        "bearer" => builder.bearer_auth(auth("token")),
        "basic" => builder.basic_auth(auth("username"), Some(auth("password"))),
        "custom" => {
            let scheme = auth("scheme").trim();
            if HeaderName::from_bytes(scheme.as_bytes()).is_err()
                || matches!(auth("token").trim(), "" | "[REDACTED]")
            {
                return Err("自定义认证参数无效".into());
            }
            builder.header("authorization", format!("{} {}", scheme, auth("token")))
        }
        "none" | "" => builder,
        _ => return Err("不支持的认证方式".into()),
    };
    let mut preview = String::new();
    if method != Method::HEAD {
        match s("bodyMode") {
            "json" | "raw" => {
                if s("bodyMode") == "json" {
                    headers
                        .entry(CONTENT_TYPE)
                        .or_insert(HeaderValue::from_static("application/json"));
                }
                preview = s("bodyText").into();
                builder = builder.body(preview.clone());
            }
            "urlencoded" | "multipart" => {
                let mut pairs = Vec::new();
                let mut form = Form::new();
                for row in q["formItems"].as_array().into_iter().flatten() {
                    let key = row["key"].as_str().unwrap_or("");
                    if key.is_empty() || row["enabled"] == false {
                        continue;
                    }
                    let value = row["value"].as_str().unwrap_or("");
                    if s("bodyMode") == "urlencoded" {
                        pairs.push((key, value))
                    } else if row["kind"] == "file" {
                        let (name, mime, bytes) = files
                            .get(row["id"].as_str().unwrap_or(""))
                            .ok_or("缺少上传文件")?;
                        form = form.part(
                            key.to_owned(),
                            Part::stream_with_length(bytes.clone(), bytes.len() as u64)
                                .file_name(name.clone())
                                .mime_str(mime)?,
                        );
                    } else {
                        form = form.text(key.to_owned(), value.to_owned())
                    }
                }
                headers.remove(CONTENT_TYPE);
                if s("bodyMode") == "multipart" {
                    builder = builder.multipart(form);
                    preview = "[multipart]".into();
                } else {
                    builder = builder.form(&pairs);
                }
            }
            "none" | "" => (),
            _ => return Err("不支持的请求体".into()),
        }
    }
    let req = builder.headers(headers).build()?;
    if s("bodyMode") == "urlencoded" {
        preview =
            String::from_utf8_lossy(req.body().and_then(|b| b.as_bytes()).unwrap_or_default())
                .into_owned();
    }
    let mut sent = header_map(req.headers());
    for key in ["authorization", "cookie", "proxy-authorization"] {
        if !sent[key].is_null() {
            sent[key] = json!("[REDACTED]");
        }
    }
    let start = Instant::now();
    let mut res = client.execute(req).await?;
    const LIMIT: usize = 4 * 1024 * 1024;
    let mut bytes =
        Vec::with_capacity(res.content_length().unwrap_or_default().min(256 * 1024) as usize);
    let mut truncated = false;
    while let Some(chunk) = res.chunk().await? {
        let take = chunk.len().min(LIMIT - bytes.len());
        bytes.extend_from_slice(&chunk[..take]);
        if take < chunk.len() {
            truncated = true;
            break;
        }
    }
    let body = String::from_utf8(bytes)
        .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
    let mut result = json!({"status":res.status().as_u16(),"headers":header_map(res.headers()),"durationMs":start.elapsed().as_millis(),
        "cookieUrl":res.url().as_str(),"setCookies":res.headers().get_all("set-cookie").iter().filter_map(|v|v.to_str().ok()).collect::<Vec<_>>(),
        "truncated":truncated,
        "actualRequest":{"method":method.as_str(),"url":url.as_str(),"headers":sent}});
    result["body"] = Value::String(body);
    result["actualRequest"]["body"] = Value::String(preview);
    Ok(result)
}
fn header_map(headers: &HeaderMap) -> Value {
    Value::Object(
        headers
            .iter()
            .map(|(k, v)| (k.as_str().to_owned(), json!(v.to_str().unwrap_or_default())))
            .collect(),
    )
}
