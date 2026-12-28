mod catalog;
mod download;
mod runtime;

use crate::project_runner::ai_storage;
use axum::{
    extract::{DefaultBodyLimit, State},
    routing::post,
    Extension, Json, Router,
};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

#[derive(Clone)]
pub(crate) struct Root;
struct Service {
    data: PathBuf,
    builtin_ocr: Option<PathBuf>,
    progress: download::Progress,
    cancel: Mutex<Option<oneshot::Sender<()>>>,
    exclusive: Arc<AsyncMutex<()>>,
}
pub(crate) fn routes(data: PathBuf, builtin_ocr: Option<PathBuf>) -> Router {
    Router::new()
        .route("/ai", post(handle))
        .layer(DefaultBodyLimit::max(12 * 1024 * 1024))
        .with_state(Arc::new(Service {
            data,
            builtin_ocr,
            progress: Default::default(),
            cancel: Mutex::new(None),
            exclusive: Default::default(),
        }))
}
async fn handle(
    _: Extension<Root>,
    State(s): State<Arc<Service>>,
    Json(input): Json<Value>,
) -> Json<Value> {
    match execute(s, input).await {
        Ok(value) => crate::ok(value),
        Err(msg) => crate::error(400, &msg),
    }
}

fn options(v: &Value) -> Result<Value, String> {
    let device = v["device"].as_str().unwrap_or("auto");
    let backend = v["backend"].as_str().unwrap_or("auto");
    let idle = v["idleSeconds"].as_u64().unwrap_or(120);
    let layers = v["gpuLayers"].as_u64();
    if !(10..=3600).contains(&idle)
        || layers.is_some_and(|n| n > 999)
        || !matches!(backend, "auto" | "cpu" | "metal" | "cuda" | "vulkan")
        || device.is_empty()
        || device.len() > 128
        || !device
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b":_-.".contains(&b))
    {
        return Err("推理设备或资源参数不合法".into());
    }
    let mut opts = json!({"device":device,"backend":backend,"idleSeconds":idle});
    if let Some(n) = layers {
        opts["gpuLayers"] = n.into();
    }
    Ok(opts)
}
fn settings(data: &Path, update: Option<&Value>) -> Result<Value, String> {
    let path = data.join("ai-settings.sqlite");
    if update.is_none() && !path.exists() {
        return options(&Value::Null);
    }
    let db = rusqlite::Connection::open(path).map_err(|_| "无法打开 AI 设置")?;
    if let Some(v) = update {
        let params = options(v)?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY,json TEXT NOT NULL)",
        )
        .map_err(|_| "初始化 AI 设置失败")?;
        db.execute(
            "INSERT OR REPLACE INTO settings VALUES(1,?1)",
            [params.to_string()],
        )
        .map_err(|_| "保存 AI 设置失败")?;
        return Ok(params);
    }
    let text: String = db
        .query_row("SELECT json FROM settings WHERE id=1", [], |row| row.get(0))
        .map_err(|_| "读取 AI 设置失败")?;
    options(&serde_json::from_str(&text).map_err(|_| "AI 设置格式错误")?)
}
async fn verify_builtin(dir: Option<&Path>) -> Result<(), String> {
    let dir = dir.ok_or("内置 OCR 仅随桌面 App 提供")?;
    let files: std::collections::BTreeMap<String, String> =
        serde_json::from_str(include_str!("ppocr-v6.json")).expect("bundled OCR manifest");
    for (name, sha) in files {
        download::check(dir.join(&name), sha).await.map_err(|_| {
            format!("内置 OCR 校验失败，文件缺失、不可读或损坏：{name}。请重新安装桌面 App")
        })?;
    }
    Ok(())
}

async fn execute(s: Arc<Service>, mut input: Value) -> Result<Value, String> {
    let action = input["action"].as_str().unwrap_or("").to_owned();
    let id = input["id"].as_str().unwrap_or("").to_owned();
    if id == "ppocr-v6" {
        if action != "verify" {
            return Err("内置 OCR 仅支持校验".into());
        }
        let _guard = s.exclusive.try_lock().map_err(|_| "已有 AI 任务正在执行")?;
        verify_builtin(s.builtin_ocr.as_deref()).await?;
        return Ok(true.into());
    }
    if action == "cancel" {
        let sender = s.cancel.lock().unwrap().take();
        if let Some(sender) = sender {
            let _ = sender.send(());
        } else {
            runtime::cancel().await?;
        }
        return Ok(true.into());
    }
    if action == "unload" {
        runtime::unload().await?;
        return Ok(true.into());
    }
    let storage = ai_storage(&s.data).await?;
    let root = &storage.root;
    if action == "status" {
        let models = catalog::IDS.map(|id| {
            let files = catalog::weights(id);
            #[cfg(feature = "debug-channel")]
            let offline = files.iter().all(|f| f.offline(root).is_some());
            #[cfg(not(feature = "debug-channel"))]
            let offline = false;
            json!({"id":id,"name":catalog::name(id),"source":catalog::source(id),
            "size":files.iter().map(|f|f.size).sum::<u64>(),"installed":catalog::installed(root,id),
            "offline":offline})
        });
        return Ok(
            json!({"models":models,"builtinOcr":s.builtin_ocr.is_some(),"path":root,"settings":settings(&s.data,None)?,"backends":catalog::backends(root),"availableBackends":catalog::available(),"runtime":runtime::status().await,"job":s.progress.get()}),
        );
    }
    if action == "devices" {
        static PROBE: AsyncMutex<()> = AsyncMutex::const_new(());
        let _probe = PROBE.lock().await;
        return Ok(runtime::devices(root).await);
    }
    let guard = s
        .exclusive
        .clone()
        .try_lock_owned()
        .map_err(|_| "已有 AI 任务正在执行")?;
    if action == "settings" {
        options(&input)?;
        runtime::unload().await?;
        settings(&s.data, Some(&input))?;
        return Ok(true.into());
    }
    if !catalog::IDS.contains(&id.as_str()) && !(action == "download" && id == "runtime") {
        return Err("未知模型".into());
    }
    let prefs = settings(&s.data, None)?;
    match action.as_str() {
        "download" => {
            let backend = if id == "runtime" {
                input["backend"].as_str().unwrap_or("auto")
            } else {
                prefs["backend"].as_str().unwrap_or("auto")
            };
            let backend = catalog::preferred(backend)?;
            storage.prepare().await?;
            if runtime::status().await["id"] == id {
                runtime::unload().await?;
            }
            let (tx, rx) = oneshot::channel();
            *s.cancel.lock().unwrap() = Some(tx);
            s.progress
                .set(json!({"id":id,"done":0,"total":0,"message":"准备下载"}));
            tokio::spawn(async move {
                let _guard = guard;
                let result = tokio::select! {
                r=download::install(&storage,&id,backend,false,s.progress.clone())=>r,
                _=rx=>Err("下载已取消，可以继续下载".into())
                };
                s.cancel.lock().unwrap().take();
                s.progress.set(match result {
                    Ok(()) => Value::Null,
                    Err(e) => json!({"id":id,"done":0,"total":0,"message":e,"error":e}),
                });
            });
        }
        "verify" => {
            if !catalog::installed(root, &id) {
                return Err("未安装或文件大小异常".into());
            }
            // Synchronous verification is scoped to this request, even on disconnect.
            download::install(&storage, &id, "auto", true, Default::default()).await?;
        }
        "remove" => {
            if runtime::status().await["id"] == id {
                runtime::unload().await?;
            }
            let models = root.join("models");
            let dir = models.join(&id);
            if !dir.exists() {
                return Err("模型尚未安装".into());
            }
            download::directory(&models)?;
            download::directory(&dir)?;
            for f in catalog::weights(&id) {
                let p = dir.join(f.name);
                if p.exists() {
                    std::fs::remove_file(p).map_err(|e| e.to_string())?;
                }
            }
            let _ = std::fs::remove_dir(&dir);
            s.progress.set(Value::Null);
        }
        "load" | "translate" | "ocr" => {
            if !catalog::installed(root, &id) {
                return Err("请先下载完整模型".into());
            }
            if catalog::backends(root).is_empty() {
                return Err("请先下载推理引擎".into());
            }
            for (key, max) in [
                ("text", 6000),
                ("terms", 1000),
                ("context", 1000),
                ("target", 64),
                ("source", 64),
            ] {
                if input[key].as_str().is_some_and(|s| s.chars().count() > max) {
                    return Err(format!("{key} 超出长度限制 {max}"));
                }
            }
            for key in ["device", "backend", "idleSeconds", "gpuLayers"] {
                input[key] = prefs[key].clone();
            }
            return runtime::run(storage, &input).await;
        }
        _ => return Err("未知 AI 操作".into()),
    }
    Ok(true.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn builtin_ocr_rejects_missing_and_damaged_files() {
        assert!(verify_builtin(None).await.is_err());
        let temp = tempfile::tempdir().unwrap();
        assert!(verify_builtin(Some(temp.path())).await.is_err());
        std::fs::write(temp.path().join("PP-OCRv6_medium_det.mnn"), "damaged").unwrap();
        assert!(verify_builtin(Some(temp.path()))
            .await
            .unwrap_err()
            .contains("det.mnn"));
    }

    #[tokio::test]
    #[ignore = "requires desktop OCR resources"]
    async fn builtin_ocr_matches_packaged_resources() {
        let path = std::env::var_os("SUPER_TOOLBOX_TEST_OCR_DIR").unwrap();
        verify_builtin(Some(Path::new(&path))).await.unwrap();
    }
    #[test]
    fn settings_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let normal = settings(dir.path(), None).unwrap();
        assert_eq!(normal["device"], "auto");
        assert!(settings(dir.path(), Some(&json!({"device":"../../bad"}))).is_err());
        let custom = settings(
            dir.path(),
            Some(&json!({"device":"cuda:CUDA0","idleSeconds":20})),
        )
        .unwrap();
        assert_eq!(settings(dir.path(), None).unwrap(), custom);
    }
}
