// Desktop-only capability: the client supplies opaque source and job IDs,
// never a host path. A search owns its work even while CEF stops polling.
mod index;
pub(crate) mod picker;
mod scan;
mod task;

use crate::{accounts::Service, service_connections::Connections};
use axum::{
    extract::{FromRequest, Request},
    Json,
};
use index::Log;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use task::Job;
use uuid::Uuid;
type Result<T> = std::result::Result<T, String>;
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn hash(bytes: &[u8]) -> String {
    hex(ring::digest::digest(&ring::digest::SHA256, bytes).as_ref())
}
fn num(v: &Value) -> Result<usize> {
    v.as_u64()
        .and_then(|n| n.try_into().ok())
        .ok_or("无效的日志参数".into())
}

pub(crate) struct Logs {
    data: PathBuf,
    current: Mutex<Option<Arc<Source>>>,
    picker: tokio::sync::Mutex<()>,
    scans: Arc<tokio::sync::Semaphore>,
}
struct Source {
    id: String,
    owner: String,
    root: PathBuf,
    directory: bool,
    files: Vec<Log>,
    cache: PathBuf,
    closed: AtomicBool,
    job: Mutex<Option<Arc<Job>>>,
    search: Mutex<Option<task::Search>>,
}
impl Source {
    fn open(root: PathBuf, directory: bool, owner: String, cache: PathBuf) -> Result<Self> {
        let files = picker::list(&root, directory)?
            .into_iter()
            .map(|(name, path)| Log::new(name, path))
            .collect::<Result<Vec<_>>>()?;
        if files.is_empty() {
            return Err("没有可读取的日志文件".into());
        }
        Ok(Self {
            id: Uuid::new_v4().to_string(),
            root,
            directory,
            owner,
            cache,
            files,
            closed: AtomicBool::new(false),
            job: Mutex::default(),
            search: Mutex::default(),
        })
    }
    fn describe(&self) -> Value {
        let entries = self
            .files
            .iter()
            .map(|f| json!({"path":f.name,"file":{"size":f.size}}))
            .collect::<Vec<_>>();
        json!({"native":self.id,"mode":if self.directory{"directory"}else{"file"},"label":self.root.file_name().unwrap_or_default().to_string_lossy(),"entries":entries})
    }
    fn stop(&self) {
        self.closed.store(true, Ordering::Release);
        if let Ok(job) = self.job.lock() {
            if let Some(j) = job.as_ref() {
                j.cancel.store(true, Ordering::Release);
            }
        }
    }
    fn preview(&self, b: &Value) -> Result<Value> {
        let file = self.files.get(num(&b["fileId"])?).ok_or("文件不存在")?;
        match b["method"].as_str() {
            Some("total") => Ok(json!(file.index(&self.root, &self.closed)?.lines)),
            Some("block") => file.page(&self.root, num(&b["block"])?, None, &self.closed),
            Some("segment") => {
                let number = num(&b["number"])?;
                file.page(
                    &self.root,
                    number.div_ceil(500),
                    Some((number, num(&b["segment"])?)),
                    &self.closed,
                )
            }
            _ => Err("无效操作".into()),
        }
    }
}
impl Logs {
    pub fn new(data: &Path) -> Self {
        Self {
            data: data.join("log-cache"),
            current: Mutex::default(),
            picker: Default::default(),
            scans: Arc::new(tokio::sync::Semaphore::new(1)),
        }
    }

    pub async fn handle(&self, req: Request, connections: &Connections) -> Result<Value> {
        if req.method() != "POST" {
            return Err("无效操作".into());
        }
        let headers = req.headers();
        let token = headers
            .get("x-super-toolbox-account")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let scope = if let Some(service) = headers.get("x-super-toolbox-service") {
            let user = connections
                .remote_identity(headers, Some("log-analyzer"))
                .await?;
            format!("{}/{}", service.to_str().map_err(err)?, user)
        } else {
            let accounts = req.extensions().get::<Service>().ok_or("账号不可用")?;
            let id = accounts.read().await.desktop_log_user(token)?;
            format!("local/{id}")
        };
        let owner = hash(format!("{scope}/{token}").as_bytes());
        let Json(b) = Json::<Value>::from_request(req, &()).await.map_err(err)?;
        let method = b["method"].as_str().ok_or("缺少操作")?;
        if method == "open" {
            let _guard = self.picker.try_lock().map_err(|_| "请先完成文件选择")?;
            let directory = b["directory"].as_bool().ok_or("请选择日志类型")?;
            let data = self.data.join(hash(scope.as_bytes()));
            #[cfg(test)]
            let fixture = self.data.with_file_name("log-ui-fixture");
            let picked = tokio::task::spawn_blocking(move || {
                #[cfg(test)]
                let choice = fixture.canonicalize().ok();
                #[cfg(not(test))]
                let choice = picker::pick(directory)?;
                let Some(root) = choice else {
                    return Ok::<_, String>(None);
                };
                let cache = data.join(hash(root.as_os_str().as_encoded_bytes()));
                Source::open(root, directory, owner, cache).map(Some)
            })
            .await
            .map_err(err)??;
            let Some(source) = picked else {
                return Ok(Value::Null);
            };
            let info = source.describe();
            if let Some(old) = self.current.lock().map_err(err)?.replace(Arc::new(source)) {
                old.stop();
            }
            return Ok(info);
        }
        let source = self
            .current
            .lock()
            .map_err(err)?
            .as_ref()
            .filter(|s| s.owner == owner && b["source"] == s.id)
            .cloned()
            .ok_or("日志已关闭，请重新选择文件")?;
        match method {
            "close" => {
                let mut slot = self.current.lock().map_err(err)?;
                if slot.as_ref().is_some_and(|s| Arc::ptr_eq(s, &source)) {
                    source.stop();
                    slot.take();
                }
                Ok(Value::Null)
            }
            "clear" => {
                let _guard = self.picker.try_lock().map_err(|_| "文件选择中")?;
                let _permit = self.scans.acquire().await.map_err(err)?;
                let old = source.clone();
                let (updated, removed) = tokio::task::spawn_blocking(move || {
                    let mut next = Source::open(
                        old.root.clone(),
                        old.directory,
                        old.owner.clone(),
                        old.cache.clone(),
                    )?;
                    next.id = old.id.clone();
                    let removed = old.clear_cache()?;
                    Ok::<_, String>((next, removed))
                })
                .await
                .map_err(err)??;
                let mut slot = self.current.lock().map_err(err)?;
                if !slot.as_ref().is_some_and(|s| Arc::ptr_eq(s, &source)) {
                    return Err("日志已关闭".into());
                }
                source.stop();
                let info = updated.describe();
                slot.replace(Arc::new(updated));
                Ok(json!({"source":info,"removed":removed}))
            }
            "search" | "locate" => source.start(b, self.scans.clone()),
            "status" | "cancel" => source.status(&b),
            "rows" => tokio::task::spawn_blocking(move || source.rows(&b))
                .await
                .map_err(err)?,
            _ => tokio::task::spawn_blocking(move || source.preview(&b))
                .await
                .map_err(err)?,
        }
    }
}

#[cfg(test)]
mod tests;
