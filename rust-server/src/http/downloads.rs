use super::HttpState;
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    fs,
    io::AsyncWriteExt,
    sync::{watch, Semaphore},
};
use uuid::Uuid;

type View = Arc<Mutex<Value>>;
struct Job {
    view: View,
    cancel: watch::Sender<bool>,
}
#[derive(Clone)]
pub(super) struct Downloads {
    queue: Arc<Semaphore>,
    jobs: Arc<Mutex<VecDeque<Job>>>,
}
impl Default for Downloads {
    fn default() -> Self {
        Self {
            queue: Arc::new(Semaphore::new(1)),
            jobs: Default::default(),
        }
    }
}
fn log(view: &mut Value, level: &str, message: &str) {
    view["logCount"] = json!(view["logCount"].as_u64().unwrap_or(0) + 1);
    let logs = view["logs"].as_array_mut().unwrap();
    if logs.len() >= 500 {
        logs.remove(0);
    }
    logs.push(json!({"time":SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis(),"level":level,"message":message}));
}
// Polling omits pending and finished files. Terminal snapshots retain all error details.
fn progress(data: &Value, after: u64) -> Value {
    if !matches!(data["status"].as_str(), Some("queued" | "running")) {
        return data.clone();
    }
    let mut snapshot = Value::Object(
        data.as_object().unwrap().iter()
            .filter(|(key, _)| key != &"files" && key != &"logs")
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
    );
    let files = data["files"].as_array().unwrap();
    snapshot["files"] = Value::Array(files.iter()
        .filter(|file| file["status"] == "running").cloned().collect());
    let logs = data["logs"].as_array().unwrap();
    let count = data["logCount"].as_u64().unwrap_or(0);
    let start = logs.len().saturating_sub(count.saturating_sub(after) as usize);
    snapshot["logs"] = Value::Array(logs[start..].to_vec());
    snapshot
}

pub(super) fn output_directory(
    body: &Value,
    exports: &crate::AppDownloads,
) -> Result<PathBuf, String> {
    let dir = match body.get("outputDirectory") {
        None => exports.directory()?,
        Some(Value::String(value)) if value.trim().is_empty() => exports.directory()?,
        Some(Value::String(value)) => PathBuf::from(value.trim()),
        _ => return Err("请选择输出目录的绝对路径".into()),
    };
    if !dir.exists() && exports.directory().as_ref().ok() == Some(&dir) {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    if !dir.is_absolute() || !dir.is_dir() {
        return Err("请选择输出目录的绝对路径".into());
    }
    dir.canonicalize().map_err(|e| e.to_string())
}

pub(super) async fn handle(
    state: &HttpState,
    path: &str,
    method: &str,
    body: Value,
) -> Result<Value, String> {
    let manager = &state.downloads;
    let parts: Vec<_> = path.split('/').collect();
    let result = match (method, parts.as_slice()) {
        ("POST", ["jobs"]) => {
            let concurrency = body
                .get("concurrency")
                .map_or(Some(5), Value::as_u64)
                .filter(|n| (1..=10).contains(n))
                .ok_or("并发数量必须为 1 到 10")? as usize;
            let dir = output_directory(&body, &state.exports)?;
            let input = body["input"]
                .as_str()
                .filter(|s| s.len() <= 2 * 1024 * 1024)
                .ok_or("请输入不超过 2 MiB 的链接或 JSON 文本")?;
            let packet = state.store.call(json!({"op":"urls","body":input})).await?;
            let urls = packet["response"]["result"]
                .as_array()
                .filter(|a| !a.is_empty() && a.len() <= 5000)
                .ok_or("每批需要 1 至 5000 个有效链接")?;
            let files=urls.iter().map(|url|json!({"id":Uuid::new_v4().to_string(),"url":url,"status":"pending","bytes":0})).collect::<Vec<_>>();
            let mut data = json!({"id":Uuid::new_v4().to_string(),"status":"queued","outputDirectory":dir,"concurrency":concurrency,"files":files,"logs":[],"total":files.len(),"processed":0,"succeeded":0,"failed":0,"cancelRequested":false});
            log(&mut data, "info", &format!("已提取 {} 个链接", files.len()));
            let view = Arc::new(Mutex::new(data.clone()));
            let (cancel, rx) = watch::channel(false);
            let mut jobs = manager.jobs.lock().unwrap();
            if jobs.len() >= 20 {
                let index = jobs
                    .iter()
                    .position(|j| j.cancel.is_closed())
                    .ok_or("任务数量已达上限")?;
                jobs.remove(index);
            }
            jobs.push_back(Job {
                view: view.clone(),
                cancel,
            });
            let queue = manager.queue.clone();
            let exports = state.exports.clone();
            tokio::spawn(async move {
                let Ok(_permit) = queue.acquire().await else {
                    return;
                };
                if *rx.borrow() {
                    return;
                }
                view.lock().unwrap()["status"] = json!("running");
                let client = reqwest::Client::new();
                let mut workers = tokio::task::JoinSet::new();
                for (index, item) in files.into_iter().enumerate() {
                    if workers.len() >= concurrency {
                        workers.join_next().await;
                    }
                    if *rx.borrow() {
                        break;
                    }
                    let (view, dir, client, mut rx) =
                        (view.clone(), dir.clone(), client.clone(), rx.clone());
                    let exports = exports.clone();
                    workers.spawn(async move {
                        view.lock().unwrap()["files"][index]["status"] = json!("running");
                        let url = item["url"].as_str().unwrap();
                        let result = download(client, url, &dir, &view, index, &mut rx).await;
                        let record_error = if let Ok(name) = &result {
                            let path = dir.join(name);
                            tokio::task::spawn_blocking(move || exports.record(&path, "batch"))
                                .await
                                .map_err(|e| e.to_string())
                                .and_then(|v| v)
                                .err()
                        } else {
                            None
                        };
                        let mut data = view.lock().unwrap();
                        let data = &mut *data;
                        let field = match result {
                            Ok(name) => {
                                data["files"][index]["status"] = json!("completed");
                                data["files"][index]["outputName"] = json!(name);
                                log(data, "success", &format!("已保存 {name}"));
                                if let Some(error) = record_error {
                                    data["recordError"] = json!(error);
                                    log(data, "error", &format!("写入下载记录失败：{error}"));
                                }
                                "succeeded"
                            }
                            Err(_) if *rx.borrow() => {
                                data["files"][index]["status"] = json!("cancelled");
                                return;
                            }
                            Err(e) => {
                                let msg = e.to_string();
                                data["files"][index]["status"] = json!("failed");
                                data["files"][index]["error"] = json!(msg);
                                log(data, "error", &msg);
                                "failed"
                            }
                        };
                        for key in [field, "processed"] {
                            data[key] = json!(data[key].as_u64().unwrap() + 1);
                        }
                    });
                }
                while workers.join_next().await.is_some() {}
                let mut data = view.lock().unwrap();
                data["status"] = json!(if *rx.borrow() {
                    "cancelled"
                } else {
                    "completed"
                });
            });
            data
        }
        ("GET", ["jobs", _, "progress", _]) | ("GET", ["jobs", _]) | ("POST", ["jobs", _, "cancel"]) => {
            let jobs = manager.jobs.lock().unwrap();
            let Some(job) = jobs
                .iter()
                .find(|j| j.view.lock().unwrap()["id"] == parts[1])
            else {
                return Ok(json!({"response":crate::error(404, "下载任务不存在或已过期").0}));
            };
            let mut data = job.view.lock().unwrap();
            if method == "POST"
                && !matches!(data["status"].as_str(), Some("completed" | "cancelled"))
            {
                job.cancel.send_replace(true);
                data["cancelRequested"] = json!(true);
                if data["status"] == "queued" {
                    data["status"] = json!("cancelled");
                }
                for item in data["files"].as_array_mut().unwrap() {
                    if item["status"] == "pending" {
                        item["status"] = json!("cancelled")
                    }
                }
            }
            if let ["jobs", _, "progress", cursor] = parts.as_slice() {
                progress(&data, cursor.parse().map_err(|_| "无效的日志游标")?)
            } else {
                data.clone()
            }
        }
        _ => return Err("无效的下载操作".into()),
    };
    Ok(json!({"response":crate::ok(result).0}))
}
fn output_name(res: &reqwest::Response) -> String {
    let header = res
        .headers()
        .get("content-disposition")
        .and_then(|h| h.to_str().ok())
        .unwrap_or_default();
    let mut name = res.url().path().rsplit('/').next().unwrap_or_default();
    for part in header.split(';') {
        if let Some((key, v)) = part.trim().split_once('=') {
            if key.eq_ignore_ascii_case("filename") {
                name = v.trim().trim_matches('"');
            }
            if key.eq_ignore_ascii_case("filename*") {
                if let Some((_, v)) = v.split_once("''") {
                    name = v;
                    break;
                }
            }
        }
    }
    let decoded = percent_encoding::percent_decode_str(name).decode_utf8_lossy();
    let mut safe = decoded
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .replace(|c: char| c.is_control() || "<>:\"|?*".contains(c), "_");
    safe.truncate(safe.floor_char_boundary(220));
    let safe = safe.trim_end_matches(['.', ' ']);
    if safe.is_empty() {
        "download".into()
    } else {
        safe.into()
    }
}
async fn download(
    client: reqwest::Client,
    url: &str,
    dir: &Path,
    view: &View,
    index: usize,
    rx: &mut watch::Receiver<bool>,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    if *rx.borrow() {
        return Err("已取消".into());
    }
    let mut res = tokio::select! {_ = rx.changed()=>return Err("已取消".into()),res=client.get(url).timeout(Duration::from_secs(300)).send()=>res?.error_for_status()?};
    let name = output_name(&res);
    let stem = Path::new(&name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("download");
    if let Some(n) = res.content_length() {
        view.lock().unwrap()["files"][index]["totalBytes"] = json!(n);
    }
    let tmp = dir.join(format!(".{}.part", Uuid::new_v4()));
    let mut f = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&tmp)
        .await?;
    let result = async {
        let mut bytes = 0;
        while let Some(chunk) =
            tokio::select! {_ = rx.changed()=>return Err("已取消".into()),res=res.chunk()=>res?}
        {
            f.write_all(&chunk).await?;
            bytes += chunk.len();
            view.lock().unwrap()["files"][index]["bytes"] = json!(bytes);
        }
        f.flush().await?;
        drop(f);
        for i in 0..10000 {
            if *rx.borrow() {
                return Err("已取消".into());
            }
            let target = if i == 0 {
                name.clone()
            } else {
                format!("{stem}_{i}{}", &name[stem.len()..])
            };
            match fs::hard_link(&tmp, dir.join(&target)).await {
                Ok(()) => return Ok(target),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e.into()),
            }
        }
        Err("同名文件过多".into())
    }
    .await;
    let _ = fs::remove_file(tmp).await;
    result
}

#[cfg(test)]
mod tests {
    #[test]
    fn compact_progress_and_terminal_details() {
        let mut data = serde_json::json!({"status":"running","files":[{"status":"pending"},{"status":"running"},{"status":"failed"}],"logs":[]});
        for _ in 0..502 {
            super::log(&mut data, "info", "test");
        }
        let snapshot = super::progress(&data, 501);
        assert_eq!(snapshot["files"], serde_json::json!([{"status":"running"}]));
        assert_eq!(snapshot["logs"].as_array().unwrap().len(), 1);
        assert_eq!(super::progress(&data, 0)["logs"].as_array().unwrap().len(), 500);
        assert_eq!(super::progress(&data, 502)["logs"], serde_json::json!([]));
        data["status"] = serde_json::json!("cancelled");
        assert_eq!(super::progress(&data, 502), data);
    }

    use super::*;

    #[test]
    fn output_directory_prefers_explicit_paths_and_requires_one_outside_app() {
        let root = tempfile::tempdir().unwrap();
        let selected = tempfile::tempdir().unwrap();
        let desktop = crate::AppDownloads::new(root.path(), Some(root.path().to_owned()));
        let standalone = crate::AppDownloads::new(root.path(), None);
        let explicit = json!({"outputDirectory":selected.path()});
        for body in [json!({}), json!({"outputDirectory":" "})] {
            assert_eq!(
                output_directory(&body, &desktop).unwrap(),
                root.path().canonicalize().unwrap()
            );
            assert!(output_directory(&body, &standalone).is_err());
        }
        for exports in [&desktop, &standalone] {
            assert_eq!(
                output_directory(&explicit, exports).unwrap(),
                selected.path().canonicalize().unwrap()
            );
            assert!(output_directory(&json!({"outputDirectory":"relative"}), exports).is_err());
        }
    }
}
