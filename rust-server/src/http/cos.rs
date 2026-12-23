use super::{images, HttpState};
use axum::{
    extract::{FromRequest, Multipart, Request},
    response::{IntoResponse, Response},
    Json,
};
use reqwest::{Client, Method};
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::{
    collections::{BTreeMap, HashSet},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;
type Res<T> = Result<T, String>;
fn s<'a>(body: &'a Value, k: &str) -> &'a str {
    body[k].as_str().unwrap_or("")
}
fn encode(v: &str) -> String {
    const SET: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'~');
    percent_encoding::utf8_percent_encode(v, SET).to_string()
}
fn mac(key: &str, data: &str) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, key.as_bytes());
    hmac::sign(&key, data.as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn label(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 63
        && v.bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}
struct Cos {
    client: Client,
    auth: Value,
    host: String,
}
type Params = BTreeMap<String, String>;
fn query(p: &Params) -> String {
    p.iter()
        .map(|(k, v)| format!("{k}={}", encode(v)))
        .collect::<Vec<_>>()
        .join("&")
}
fn path(key: &str) -> Res<String> {
    if key.len() > 1024
        || key.split('/').any(|p| matches!(p, "." | ".."))
        || key.contains(char::from(0))
    {
        return Err("对象名无效".into());
    }
    Ok(format!(
        "/{}",
        key.split('/').map(encode).collect::<Vec<_>>().join("/")
    ))
}
#[derive(Deserialize, Serialize, Default)]
#[serde(default, rename_all = "PascalCase")]
struct Owner {
    id: String,
    display_name: String,
}
#[derive(Deserialize, Serialize, Default)]
#[serde(default, rename_all = "PascalCase")]
struct Object {
    key: String,
    last_modified: String,
    #[serde(rename = "ETag")]
    etag: String,
    size: String,
    storage_class: String,
    owner: Owner,
}
#[derive(Deserialize, Serialize, Default)]
#[serde(default, rename_all = "PascalCase")]
struct Prefix {
    prefix: String,
}
#[derive(Deserialize, Serialize, Default)]
#[serde(default, rename_all = "PascalCase")]
struct Page {
    name: String,
    prefix: String,
    marker: String,
    max_keys: String,
    delimiter: String,
    is_truncated: String,
    next_marker: String,
    contents: Vec<Object>,
    common_prefixes: Vec<Prefix>,
}
#[derive(Deserialize, Serialize, Default)]
#[serde(default, rename_all = "PascalCase")]
struct Bucket {
    name: String,
    location: String,
    creation_date: String,
    bucket_type: String,
}
#[derive(Deserialize, Default)]
struct Buckets {
    #[serde(default, rename = "Bucket")]
    items: Vec<Bucket>,
}
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "PascalCase")]
struct Service {
    buckets: Buckets,
    owner: Owner,
}
#[derive(Deserialize, Serialize, Default)]
#[serde(default, rename_all = "PascalCase")]
struct Domain {
    status: String,
    name: String,
    #[serde(rename = "Type")]
    kind: String,
    forced_replacement: String,
}
#[derive(Deserialize)]
struct Domains {
    #[serde(default, rename = "DomainRule")]
    items: Vec<Domain>,
}
fn xml<T: serde::de::DeserializeOwned>(data: &str) -> Res<T> {
    quick_xml::de::from_str(data).map_err(|_| "COS 返回数据解析失败".into())
}
impl Cos {
    fn new(auth: Value, b: &Value, service: bool) -> Res<Self> {
        let region = s(b, "Region");
        let bucket = s(b, "Bucket");
        let host = if service && region.is_empty() {
            "service.cos.myqcloud.com".into()
        } else {
            if !label(region) {
                return Err("Region 无效".into());
            }
            if service {
                format!("cos.{region}.myqcloud.com")
            } else {
                if !label(bucket) {
                    return Err("Bucket 无效".into());
                }
                format!("{bucket}.cos.{region}.myqcloud.com")
            }
        };
        if !s(&auth, "secretId")
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
        {
            return Err("SecretId 无效".into());
        }
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(120))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self { client, auth, host })
    }
    fn sign(&self, method: &Method, key: &str, params: &Params, host: &str, time: &str) -> String {
        let text = format!(
            "{}\n/{key}\n{}\nhost={host}\n",
            method.as_str().to_ascii_lowercase(),
            query(params)
        );
        let hash = format!("{:x}", Sha1::digest(text.as_bytes()));
        let signature = mac(
            &mac(s(&self.auth, "secretKey"), time),
            &format!("sha1\n{time}\n{hash}\n"),
        );
        let id = s(&self.auth, "secretId");
        let keys = params.keys().cloned().collect::<Vec<_>>().join(";");
        format!("q-sign-algorithm=sha1&q-ak={id}&q-sign-time={time}&q-key-time={time}&q-header-list=host&q-url-param-list={keys}&q-signature={signature}")
    }
    fn url(&self, b: &Value, key: &str) -> Res<String> {
        let host = match s(b, "Domain") {
            "" if b["UseAccelerate"] == true => {
                format!("{}.cos.accelerate.myqcloud.com", s(b, "Bucket"))
            }
            "" => self.host.clone(),
            d if d.split('.').all(label) => d.to_owned(),
            _ => return Err("域名无效".into()),
        };
        let mut url = format!("https://{host}{}", path(key)?);
        if b["Sign"] != false {
            let ttl = b["Expires"].as_u64().unwrap_or(900).clamp(1, 315360000);
            url.push('?');
            url += &self.sign(&Method::GET, key, &Params::new(), &host, &interval(ttl));
        }
        Ok(url)
    }
    async fn send(
        &self,
        method: Method,
        key: &str,
        params: Params,
        headers: Params,
        data: Vec<u8>,
    ) -> Res<(u16, String)> {
        let mut url = format!("https://{}{}", self.host, path(key)?);
        if !params.is_empty() {
            url.push('?');
            url += &query(&params)
        }
        let sign = self.sign(&method, key, &params, &self.host, &interval(900));
        let put = method == Method::PUT;
        let mut req = self
            .client
            .request(method, url)
            .header("authorization", sign);
        // COS rejects PUT without a length, including empty directory markers.
        if put {
            req = req.header(reqwest::header::CONTENT_LENGTH, data.len());
        }
        for (k, v) in headers {
            req = req.header(k, v)
        }
        let mut resp = req
            .body(data)
            .send()
            .await
            .map_err(|e| e.without_url().to_string())?;
        let status = resp.status().as_u16();
        let mut buf = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| e.without_url().to_string())?
        {
            if buf.len() + chunk.len() > 8 * 1024 * 1024 {
                return Err("COS 响应过大".into());
            }
            buf.extend_from_slice(&chunk)
        }
        Ok((status, String::from_utf8_lossy(&buf).into_owned()))
    }
    async fn list(&self, b: &Value) -> Res<Page> {
        let mut params = Params::new();
        for (name, key) in [
            ("Prefix", "prefix"),
            ("Marker", "marker"),
            ("Delimiter", "delimiter"),
        ] {
            if !s(b, name).is_empty() {
                params.insert(key.into(), s(b, name).into());
            }
        }
        let max = b["MaxKeys"].as_u64().unwrap_or(100).clamp(1, 1000) as usize;
        params.insert("max-keys".into(), max.to_string());
        let filter = s(b, "SearchKeyword");
        let mut result = Page::default();
        let mut seen = HashSet::new();
        loop {
            let (status, data) = self
                .send(Method::GET, "", params.clone(), Params::new(), vec![])
                .await?;
            check(status)?;
            let mut page: Page = xml(&data)?;
            page.contents.retain(|o| {
                o.key
                    .strip_prefix(s(b, "Prefix"))
                    .unwrap_or(&o.key)
                    .contains(filter)
            });
            page.common_prefixes.retain(|p| p.prefix.contains(filter));
            result.contents.append(&mut page.contents);
            result.common_prefixes.append(&mut page.common_prefixes);
            std::mem::swap(&mut result.contents, &mut page.contents);
            std::mem::swap(&mut result.common_prefixes, &mut page.common_prefixes);
            if page.is_truncated != "true"
                || page.contents.len() + page.common_prefixes.len() >= max
            {
                return Ok(page);
            }
            if page.next_marker.is_empty() || !seen.insert(page.next_marker.clone()) {
                return Err("COS 分页异常".into());
            }
            params.insert("marker".into(), page.next_marker.clone());
            result = page;
        }
    }
}
fn check(status: u16) -> Res<()> {
    if (200..300).contains(&status) {
        Ok(())
    } else {
        Err(format!("COS 请求失败 HTTP {status}"))
    }
}
fn interval(ttl: u64) -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    format!("{};{}", now.saturating_sub(1), now + ttl)
}
struct File {
    field: String,
    name: String,
    mime: String,
    bytes: Vec<u8>,
}
async fn form(req: Request) -> Res<(Value, Vec<File>)> {
    let mut form = Multipart::from_request(req, &())
        .await
        .map_err(|e| e.to_string())?;
    let mut fields = json!({});
    let mut files = vec![];
    while let Some(part) = form.next_field().await.map_err(|e| e.to_string())? {
        let field = part.name().unwrap_or("").to_owned();
        if let Some(name) = part.file_name() {
            let name = name
                .rsplit(['/', char::from(92)])
                .next()
                .unwrap()
                .to_owned();
            let mime = part
                .content_type()
                .unwrap_or("application/octet-stream")
                .to_owned();
            files.push(File {
                field,
                name,
                mime,
                bytes: part.bytes().await.map_err(|e| e.to_string())?.to_vec(),
            });
        } else {
            if fields.get(&field).is_some() {
                return Err("字段重复".into());
            }
            fields[field] = json!(part.text().await.map_err(|e| e.to_string())?);
        }
    }
    if files.is_empty() {
        return Err("请选择文件".into());
    }
    Ok((fields, files))
}
async fn internal(state: &HttpState, op: &str, b: &Value) -> Res<Value> {
    internal_shared(state, op, b, vec![]).await
}
async fn internal_shared(state: &HttpState, op: &str, b: &Value, shares: Vec<Value>) -> Res<Value> {
    let mut p = state
        .store
        .call(json!({"op":op,"body":b,"shares":shares}))
        .await?;
    if p["response"]["success"] != true {
        return Err(s(&p["response"], "message").into());
    }
    Ok(p["response"]["result"].take())
}
pub(super) async fn handle(
    state: &HttpState,
    action: &str,
    req: Request,
    access: super::shares::Access,
) -> Res<Response> {
    let (mut b, mut files) = if matches!(action, "upload" | "previewConvert" | "staticSite/upload")
    {
        form(req).await?
    } else {
        (
            Json::<Value>::from_request(req, &())
                .await
                .map_err(|e| e.to_string())?
                .0,
            vec![],
        )
    };
    if action == "staticSite/upload" {
        b = internal(
            state,
            "site",
            &serde_json::from_str(s(&b, "manifest")).map_err(|_| "无效清单")?,
        )
        .await?;
    }
    if matches!(action, "upload" | "previewConvert") {
        let cfg = internal(
            state,
            "convert",
            &serde_json::from_str(s(&b, "convert")).unwrap_or_default(),
        )
        .await?;
        let fmt = s(&cfg, "format");
        for f in &mut files {
            let ext = f.name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
            if fmt == "none"
                || !(f.mime.starts_with("image/")
                    || matches!(
                        ext.as_str(),
                        "png" | "jpg" | "jpeg" | "gif" | "tif" | "tiff" | "bmp" | "webp"
                    ))
            {
                if action == "previewConvert" {
                    return Err("请选择图片和转换格式".into());
                }
                continue;
            }
            let cfg = cfg.clone();
            let bytes = std::mem::take(&mut f.bytes);
            f.bytes = tokio::task::spawn_blocking(move || images::convert(&bytes, &cfg))
                .await
                .map_err(|e| e.to_string())??;
            f.mime = format!("image/{fmt}");
            if action == "previewConvert" {
                return Ok((
                    [("content-type", f.mime.clone())],
                    std::mem::take(&mut f.bytes),
                )
                    .into_response());
            }
            f.name = format!(
                "{}.{}",
                f.name.rsplit_once('.').map(|v| v.0).unwrap_or(&f.name),
                if fmt == "jpeg" { "jpg" } else { fmt }
            );
        }
    }
    let cos = Cos::new(
        internal_shared(
            state,
            "cos",
            &b,
            access
                .resolve(&format!("tencentCos/{action}"), "POST", &b)
                .await?,
        )
        .await?,
        &b,
        action == "getService",
    )?;
    let key = s(&b, "Key");
    let output = match action {
        "url" if !key.is_empty() => json!({"Url":cos.url(&b,key)?}),
        "list" => json!(cos.list(&b).await?),
        "getService" => {
            let (status, data) = cos
                .send(Method::GET, "", Params::new(), Params::new(), vec![])
                .await?;
            check(status)?;
            let service: Service = xml(&data)?;
            json!({"Buckets":service.buckets.items,"Owner":service.owner})
        }
        "getBucketDomain" => {
            let mut rules = vec![];
            if let Some(list) = cos.auth["customDomain"][s(&b, "Bucket")].as_array() {
                for d in list {
                    rules.push(json!({"Status":"ENABLED","Name":d["name"],"Type":d["type"]}))
                }
            }
            match cos
                .send(
                    Method::GET,
                    "",
                    Params::from([("domain".into(), String::new())]),
                    Params::new(),
                    vec![],
                )
                .await
            {
                Ok((200, data)) => {
                    let parsed: Domains = xml(&data)?;
                    rules.extend(parsed.items.into_iter().map(|v| json!(v)))
                }
                _ if !rules.is_empty() => {}
                Ok((status, _)) => check(status)?,
                Err(e) => return Err(e),
            }
            json!({"DomainRule":rules})
        }
        "createFolder" | "delete" if !key.is_empty() => {
            let mut key = key.to_string();
            let mut headers = Params::new();
            let method = if action == "createFolder" {
                if !key.ends_with('/') {
                    key.push('/')
                }
                headers.insert("x-cos-forbid-overwrite".into(), "true".into());
                Method::PUT
            } else {
                Method::DELETE
            };
            let (status, _) = cos
                .send(method, &key, Params::new(), headers, vec![])
                .await?;
            check(status)?;
            json!({"statusCode":status})
        }
        "upload" => return upload(&cos, &b, files).await,
        "staticSite/upload" => site(&cos, &b, files).await?,
        _ => return Err("请求参数无效".into()),
    };
    Ok(crate::ok(output).into_response())
}
async fn upload(cos: &Cos, b: &Value, files: Vec<File>) -> Res<Response> {
    let mut staged = vec![];
    let mut seen = HashSet::new();
    let random = b["randomName"] != "false";
    let overwrite = !random && b["overwrite"] == "true";
    let conflict = |key: &str, name: &str| {
        Json(json!({"success":false,"code":409,"message":"目标目录中已存在同名文件","result":{"conflict":{"key":key,"name":name}}})).into_response()
    };
    for f in files {
        let mut key = s(b, "Prefix").to_owned();
        if random {
            key += s(b, "renamePrefix");
            key += &uuid::Uuid::new_v4().simple().to_string();
            if let Some((_, ext)) = f.name.rsplit_once('.') {
                key.push('.');
                key += ext
            }
        } else {
            key += &f.name
        }
        path(&key)?;
        if key.is_empty() || !seen.insert(key.clone()) {
            return Err("文件名为空或重复".into());
        }
        if !overwrite {
            match cos
                .send(Method::HEAD, &key, Params::new(), Params::new(), vec![])
                .await?
                .0
            {
                404 => {}
                200 => return Ok(conflict(&key, &f.name)),
                status => check(status)?,
            }
        }
        staged.push((key, f))
    }
    let mut output = vec![];
    for (key, f) in staged {
        let mut headers = Params::from([("content-type".into(), f.mime)]);
        if !overwrite {
            headers.insert("x-cos-forbid-overwrite".into(), "true".into());
        }
        let (status, _) = cos
            .send(Method::PUT, &key, Params::new(), headers, f.bytes)
            .await?;
        if status == 409 {
            return Ok(conflict(&key, &f.name));
        }
        check(status)?;
        let location = format!("{}{}", cos.host, path(&key)?);
        let url = if let Ok(mut cfg @ Value::Object(_)) = serde_json::from_str(s(b, "urlConfig")) {
            cfg["Bucket"] = b["Bucket"].clone();
            cos.url(&cfg, &key)?
        } else {
            format!("https://{location}")
        };
        output.push(json!({"options":{"Key":key,"Bucket":b["Bucket"],"Region":b["Region"],"OriginalName":f.name},"data":{"Location":location,"url":url,"statusCode":status}}));
    }
    Ok(crate::ok(json!({"files":output})).into_response())
}
async fn site(cos: &Cos, b: &Value, files: Vec<File>) -> Res<Value> {
    static LOCK: Mutex<()> = Mutex::const_new(());
    let _guard = LOCK.try_lock().map_err(|_| "有网站正在上传")?;
    let entries = b["files"].as_array().ok_or("缺少清单")?;
    let prefix = s(b, "Prefix");
    if files.len() != entries.len() {
        return Err("文件缺失".into());
    }
    let mut seen = HashSet::new();
    let mut staged = vec![];
    for f in files {
        let idx = f
            .field
            .strip_prefix("file-")
            .and_then(|n| n.parse::<usize>().ok())
            .ok_or("文件名无效")?;
        let e = entries.get(idx).ok_or("清单不匹配")?;
        let name = s(e, "path");
        let key = format!("{prefix}{name}");
        if !seen.insert(key.clone()) || e["size"] != f.bytes.len() {
            return Err("文件重复或大小不符".into());
        }
        let mut headers: Params =
            serde_json::from_value(e["headers"].clone()).map_err(|_| "标头无效")?;
        headers.entry("Content-Type".into()).or_insert(f.mime);
        staged.push((key, name, headers, f.bytes));
    }
    let mut obsolete = HashSet::new();
    if b["cleanup"] == true {
        let mut marker = String::new();
        let mut markers = HashSet::new();
        loop {
            let page = cos
                .list(&json!({"Prefix":prefix,"Marker":marker,"MaxKeys":1000}))
                .await?;
            for entry in page.contents {
                if !entry.key.starts_with(prefix) {
                    return Err("旧文件列表越界".into());
                }
                if entry.key != prefix && !seen.contains(&entry.key) {
                    obsolete.insert(entry.key);
                }
            }
            if page.is_truncated != "true" {
                break;
            }
            marker = page.next_marker;
            if marker.is_empty() || !markers.insert(marker.clone()) {
                return Err("分页错误".into());
            }
        }
    }
    staged.sort_by_key(|(_, name, _, _)| {
        matches!(
            name.to_ascii_lowercase().rsplit('.').next(),
            Some("htm" | "html")
        )
    });
    let mut output = vec![];
    let mut errors = vec![];
    let mut deleted = 0;
    let mut success = true;
    for (key, name, headers, data) in staged {
        let result = cos
            .send(Method::PUT, &key, Params::new(), headers, data)
            .await
            .and_then(|(code, _)| check(code));
        let mut item = json!({"path":name,"key":key,"status":"success"});
        if let Err(message) = result {
            success = false;
            item["status"] = json!("error");
            item["message"] = json!(message)
        }
        output.push(item)
    }
    if success {
        for key in obsolete {
            match cos
                .send(Method::DELETE, &key, Params::new(), Params::new(), vec![])
                .await
                .and_then(|(code, _)| check(code))
            {
                Ok(()) => deleted += 1,
                Err(message) => errors.push(json!({"key":key,"message":message})),
            }
        }
    }
    Ok(
        json!({"uploadSuccess":success,"files":output,"deletedCount":deleted,"cleanupErrors":errors,"cleanupSkipped":!success||b["cleanup"]!=true}),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sdk_fixture() {
        let client = Cos::new(
            json!({"secretId":"testid","secretKey":"testkey"}),
            &json!({"Bucket":"demo-1250000000","Region":"ap-shanghai"}),
            false,
        )
        .unwrap();
        let sign = client.sign(
            &Method::GET,
            "中文 a.txt",
            &Params::new(),
            &client.host,
            "100;200",
        );
        assert!(sign.ends_with("05bee6728777cc6810704822b49744840741f0fe"));
        assert!(path("../bad").is_err());
        let p:Page=xml("<ListBucketResult><Contents><Key>1&amp;2</Key></Contents><Contents><Key>中文</Key></Contents><CommonPrefixes><Prefix>dir/</Prefix></CommonPrefixes></ListBucketResult>").unwrap();
        assert_eq!(p.contents[0].key, "1&2");
        assert_eq!(p.common_prefixes[0].prefix, "dir/");
    }
}
