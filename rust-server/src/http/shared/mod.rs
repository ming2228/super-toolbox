mod archive;
mod inbox;
pub(super) mod lan;
mod media;
use axum::{
    extract::{ConnectInfo, FromRequest, Multipart, Request},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Instant, SystemTime},
};
use tempfile::NamedTempFile;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use uuid::Uuid;

type Res<T> = Result<T, String>;
type Fields = HashMap<String, String>;
fn err(e: impl ToString) -> String {
    e.to_string()
}
fn ok(v: Value) -> Response {
    crate::ok(v).into_response()
}
fn s<'a>(b: &'a Value, k: &str) -> &'a str {
    b[k].as_str().unwrap_or("").trim()
}
fn iso(t: SystemTime) -> String {
    OffsetDateTime::from(t).format(&Rfc3339).unwrap_or_default()
}
fn id() -> String {
    Uuid::new_v4().to_string()
}
#[derive(Clone)]
pub(super) struct State {
    pub(super) dir: PathBuf,
    bound: Arc<Mutex<Vec<std::net::SocketAddr>>>,
    changed: Arc<tokio::sync::Notify>,
    gate: Arc<Mutex<()>>,
    tickets: Arc<Mutex<inbox::Tickets>>,
    chunks: Arc<Mutex<HashMap<String, inbox::Chunk>>>,
    archives: Arc<Mutex<HashMap<String, archive::Job>>>,
}
impl State {
    pub(super) fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            bound: Default::default(),
            changed: Default::default(),
            gate: Default::default(),
            tickets: Default::default(),
            chunks: Default::default(),
            archives: Default::default(),
        }
    }
    pub(super) fn mcp_enabled(&self) -> bool {
        crate::mcp_enabled(&self.dir).unwrap_or(false)
    }
    fn load(&self) -> Res<Value> {
        let mut config: Value = match fs::read(self.dir.join("configs.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(err)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({"version":1}),
            Err(e) => return Err(err(e)),
        };
        if !config.is_object()
            || !(config["localFiles"].is_object() || config["localFiles"].is_null())
        {
            return Err("共享配置格式无效".into());
        }
        if config["localFiles"]["projects"].is_null() {
            config["localFiles"]["projects"] = json!([])
        }
        if !config["localFiles"]["projects"].is_array() {
            return Err("共享项目格式无效".into());
        }
        Ok(config)
    }
    fn update(&self, change: impl FnOnce(&mut Value) -> Res<Value>) -> Res<Value> {
        let _lock = self.gate.lock().map_err(err)?;
        let mut c = self.load()?;
        let result = change(&mut c["localFiles"])?;
        let mut tmp = NamedTempFile::new_in(&self.dir).map_err(err)?;
        serde_json::to_writer_pretty(&mut tmp, &c).map_err(err)?;
        tmp.flush().map_err(err)?;
        tmp.persist(self.dir.join("configs.json")).map_err(err)?;
        self.changed.notify_one();
        Ok(result)
    }
    fn projects(&self) -> Res<Vec<Value>> {
        let mut projects = self.load()?["localFiles"]["projects"]
            .as_array()
            .unwrap()
            .clone();
        for p in &mut projects {
            if !p.is_object() {
                return Err("项目配置无效".into());
            }
            if p.get("enabled").is_none() {
                p["enabled"] = json!(true)
            }
            if p["folders"].as_array().is_none_or(Vec::is_empty) && !s(p, "rootPath").is_empty() {
                let root = p["rootPath"].take();
                let name = Path::new(root.as_str().unwrap())
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("root");
                p["folders"] = json!([{"id":p["id"],"name":name,"rootPath":root,"alias":"root"}])
            }
        }
        Ok(projects)
    }
    fn project(&self, name: &str) -> Res<Value> {
        self.projects()?
            .into_iter()
            .find(|p| p["enabled"] == true && (p["route"] == name || p["id"] == name))
            .ok_or_else(|| "项目不存在或未启用".into())
    }
}
fn route(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 64
        && v.as_bytes()[0].is_ascii_alphanumeric()
        && v.as_bytes()[v.len() - 1].is_ascii_alphanumeric()
        && v.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        && !matches!(
            v.to_lowercase().as_str(),
            "projects"
                | "fs"
                | "inbox"
                | "zip-jobs"
                | "meta"
                | "tree"
                | "tree-children"
                | "download"
                | "remux"
        )
}
fn projects(state: &State, path: &[&str], b: &Value, post: bool) -> Res<Response> {
    if !post {
        return Ok(ok(json!(state.projects()?)));
    }
    let result=state.update(|cfg|{
 let list=cfg["projects"].as_array_mut().unwrap();
 let mut project=if path.len()==1{json!({"id":id(),"createdAt":iso(SystemTime::now()),"enabled":false})}
 else{
 let i=list.iter().position(|p|p["id"]==path[1]).ok_or("项目不存在")?;
 let mut p=list.remove(i);
 match path.get(2){
 Some(&"delete")=>return Ok(json!({"ok":true})),
 Some(&"enabled")=>{p["enabled"]=json!(b["enabled"].as_bool().ok_or("开关无效")?);p["updatedAt"]=json!(iso(SystemTime::now()));list.insert(i,p.clone());return Ok(p)},
 Some(&"update")=>p,
 _=>return Err("操作无效".into())
 }
 };
 let name=s(b,"name");let key=s(b,"route");
 if name.is_empty()||name.chars().count()>64||!route(key)||list.iter().any(|v|s(v,"route").eq_ignore_ascii_case(key)||v["name"]==name){return Err("项目名称或路由无效或重复".into())}
 let mut folders=vec![];
 for f in b["folders"].as_array().ok_or("请添加文件夹")?{
 let alias=s(f,"alias");let root=Path::new(s(f,"rootPath"));
 if !route(alias)||s(f,"name").is_empty()||folders.iter().any(|d|s(d,"alias").eq_ignore_ascii_case(alias))||!root.is_absolute()||!root.is_dir(){return Err("文件夹、名称或别名无效".into())}
 let fid=f["id"].as_str().map(str::to_owned).unwrap_or_else(id);
 folders.push(json!({"id":fid,"name":s(f,"name"),"alias":alias,"rootPath":root.canonicalize().map_err(err)?}))
 }
 if folders.is_empty(){return Err("请添加文件夹".into())}
 project["name"]=json!(name);project["route"]=json!(key);project["folders"]=json!(folders);project["updatedAt"]=json!(iso(SystemTime::now()));
 list.push(project.clone());Ok(project)
 })?;
    Ok(ok(result))
}
fn component(name: &str) -> Res<()> {
    if name.is_empty()
        || matches!(name, "." | ".." | ".inbox-chunks")
        || name.contains(['/', char::from(92), ':'])
        || name.chars().any(char::is_control)
    {
        return Err("路径不合法".into());
    }
    Ok(())
}
fn child(root: &Path, name: &str) -> Res<PathBuf> {
    component(name)?;
    let path = root.join(name);
    let meta = path.symlink_metadata().map_err(err)?;
    if meta.is_symlink()
        || !(meta.is_file() || meta.is_dir())
        || !path.canonicalize().map_err(err)?.starts_with(root)
    {
        return Err("拒绝访问链接或特殊文件".into());
    }
    Ok(path)
}
fn resolve(project: &Value, rel: &str) -> Res<PathBuf> {
    let mut parts = rel.trim_matches('/').split('/');
    let alias = parts.next().unwrap_or("");
    let folder = project["folders"]
        .as_array()
        .and_then(|list| list.iter().find(|f| f["alias"] == alias))
        .ok_or("共享目录不存在")?;
    let root = Path::new(s(folder, "rootPath"));
    if !root.is_absolute() || root.is_symlink() {
        return Err("目录无效".into());
    }
    let mut path = root.canonicalize().map_err(err)?;
    for part in parts {
        path = child(&path, part)?
    }
    Ok(path)
}
fn entry(path: &Path, name: &str) -> Res<Value> {
    let st = path.metadata().map_err(err)?;
    let ext = path
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or("")
        .to_lowercase();
    Ok(
        json!({"name":name,"type":if st.is_dir(){"dir"}else{"file"},"size":if st.is_dir(){0}else{st.len()},"mtime":iso(st.modified().map_err(err)?),
 "isVideo":st.is_file()&&matches!(ext.as_str(),"mp4"|"mkv"|"flv"|"webm"|"mov"|"avi"|"m4v"|"ts"|"wmv"|"mpeg"),
 "isImage":st.is_file()&&matches!(ext.as_str(),"jpg"|"jpeg"|"gif"|"png"|"avif"|"webp"|"bmp"|"svg")}),
    )
}
fn entries(dir: &Path) -> Res<Vec<Value>> {
    let mut result = vec![];
    for e in fs::read_dir(dir).map_err(err)?.flatten() {
        let Some(name) = e.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if let Ok(path) = child(dir, &name) {
            if let Ok(item) = entry(&path, &name) {
                result.push(item)
            }
        }
        if result.len() > 10000 {
            return Err("目录条目过多".into());
        }
    }
    result.sort_by(|a, b| (s(a, "type"), s(a, "name")).cmp(&(s(b, "type"), s(b, "name"))));
    Ok(result)
}
fn tree(dir: &Path, key: &str, deep: bool, depth: usize, total: &mut usize) -> Res<Value> {
    if depth > 20 || *total >= 10000 {
        return Err("目录过大".into());
    }
    *total += 1;
    let mut node = entry(dir, dir.file_name().and_then(|v| v.to_str()).unwrap_or(""))?;
    node["key"] = json!(key);
    node["title"] = node["name"].take();
    if dir.is_dir() {
        node["hasChildren"] = json!(true);
        if deep || depth == 0 {
            let mut children = vec![];
            for e in entries(dir)? {
                let name = s(&e, "name");
                children.push(tree(
                    &child(dir, name)?,
                    &format!("{key}/{name}"),
                    deep,
                    depth + 1,
                    total,
                )?)
            }
            node["children"] = json!(children)
        }
    }
    Ok(node)
}
async fn serve(path: PathBuf, req: Request, download: bool) -> Res<Response> {
    if !path.is_file() {
        return Err("文件不存在".into());
    }
    let mut resp = tower_http::services::ServeFile::new(&path)
        .try_call(req)
        .await
        .map_err(err)?
        .into_response();
    let headers = resp.headers_mut();
    headers.insert(
        "content-security-policy",
        "sandbox; default-src 'none'".parse().unwrap(),
    );
    headers.insert("x-content-type-options", "nosniff".parse().unwrap());
    if download {
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("download");
        headers.insert(
            "content-disposition",
            format!(
                "attachment; filename*=UTF-8''{}",
                percent_encoding::utf8_percent_encode(name, percent_encoding::NON_ALPHANUMERIC)
            )
            .parse()
            .map_err(err)?,
        );
    }
    Ok(resp)
}
async fn body(req: Request) -> Res<Value> {
    if req
        .headers()
        .get("content-length")
        .is_some_and(|v| v == "0")
    {
        return Ok(json!({}));
    }
    Ok(Json::<Value>::from_request(req, &()).await.map_err(err)?.0)
}
pub(super) async fn handle(
    state: State,
    admin: bool,
    query: Fields,
    req: Request,
) -> Res<Response> {
    let raw = percent_encoding::percent_decode_str(
        req.uri()
            .path()
            .strip_prefix("/localFiles/")
            .ok_or("无效共享地址")?,
    )
    .decode_utf8()
    .map_err(err)?
    .into_owned();
    let path: Vec<_> = raw.trim_matches('/').split('/').collect();
    let post = req.method() == "POST";
    if !post && req.method() != "GET" && req.method() != "HEAD" {
        return Err("方法无效".into());
    }
    if !admin {
        let private = req
            .extensions()
            .get::<ConnectInfo<std::net::SocketAddr>>()
            .is_some_and(|peer| matches!(peer.0.ip(),std::net::IpAddr::V4(ip)if ip.is_private()));
        let same = req.headers().get("origin").is_none_or(|v| {
            req.headers()
                .get("host")
                .and_then(|x| x.to_str().ok())
                .is_some_and(|h| v == format!("http://{h}").as_str())
        });
        if !private
            || !same
            || req
                .headers()
                .get("sec-fetch-site")
                .is_some_and(|v| v != "same-origin" && v != "none")
            || matches!(path[0], "projects" | "fs")
        {
            return Ok(crate::error(403, "仅限本机或同源局域网访问").into_response());
        }
    }
    match path[0] {
        "projects" => {
            return projects(
                &state,
                &path,
                &if post { body(req).await? } else { Value::Null },
                post,
            )
        }
        "fs" if raw == "fs/browse" => {
            let p = query
                .get("path")
                .map(String::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("/");
            let dir = Path::new(p).canonicalize().map_err(err)?;
            let list: Vec<_> = entries(&dir)?
                .into_iter()
                .filter(|e| e["type"] == "dir")
                .map(|e| json!({"path":dir.join(s(&e,"name")),"name":e["name"]}))
                .collect();
            return Ok(ok(json!({"entries":list,"path":dir,"parent":dir.parent()})));
        }
        "fs" => {
            let addresses = lan::addresses();
            return Ok(ok(json!({"addresses":addresses})));
        }
        "meta" => return media::handle(state, &path, query, req, post).await,
        "inbox" => return inbox::handle(state, &path, req, post, admin).await,
        "zip-jobs" => return archive::handle(state, &path, req, post, admin).await,
        _ => {}
    }
    if post {
        return Err("方法无效".into());
    }
    let special = matches!(path[0], "download" | "remux" | "tree" | "tree-children");
    let index = usize::from(special);
    let p = state.project(path.get(index).ok_or("缺少项目")?)?;
    let rel = path[index + 1..].join("/");
    if rel.is_empty() {
        if special {
            return Err("请选择共享文件夹".into());
        }
        let mut items = vec![];
        for folder in p["folders"].as_array().ok_or("项目无目录")? {
            let alias = s(folder, "alias");
            if let Ok(mut e) = resolve(&p, alias).and_then(|d| entry(&d, alias)) {
                e["displayName"] = folder["name"].clone();
                items.push(e)
            }
        }
        return Ok(ok(json!({"project":p["route"],"path":"","entries":items})));
    }
    let dir = resolve(&p, &rel)?;
    if matches!(path[0], "tree" | "tree-children") {
        let mut count = 0;
        let deep = query.get("deep").is_some_and(|d| d == "full");
        let node = tree(&dir, &rel, deep, 0, &mut count)?;
        return Ok(ok(if path[0] == "tree" {
            json!({"tree":node,"lazy":!deep,"totalNodes":count})
        } else {
            json!({"children":node["children"],"totalNodes":count})
        }));
    }
    if dir.is_dir() {
        return Ok(ok(
            json!({"project":p["route"],"path":rel,"entries":entries(&dir)?}),
        ));
    }
    if path[0] == "remux" {
        return media::remux(dir, query).await;
    }
    if !special
        && req
            .headers()
            .get("accept")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.contains("application/json"))
    {
        let mut e = entry(&dir, path.last().unwrap())?;
        e["project"] = p["route"].clone();
        e["path"] = json!(rel);
        return Ok(ok(e));
    }
    serve(dir, req, special).await
}
