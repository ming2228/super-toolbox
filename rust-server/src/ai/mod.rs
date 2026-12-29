mod catalog;
mod download;
mod runtime;

use crate::project_runner::ai_storage;
use axum::{
    extract::{DefaultBodyLimit, FromRequest, Request, State},
    routing::post,
    Extension, Json, Router,
};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tokio::sync::{oneshot, Mutex as AsyncMutex, RwLock};

#[derive(Clone)]
pub(crate) struct Root;
#[derive(Default)]
struct ModelSlot {
    files: Arc<RwLock<()>>,
    progress: download::Progress,
    cancel: Mutex<Option<oneshot::Sender<()>>>,
}

struct Service {
    data: PathBuf,
    builtin_ocr: Option<PathBuf>,
    slots: std::collections::BTreeMap<&'static str, Arc<ModelSlot>>,
    // Settings changes must not invalidate a running model or pending download.
    settings_gate: Arc<RwLock<()>>,
}
pub(crate) fn routes(data: PathBuf, builtin_ocr: Option<PathBuf>) -> Router {
    Router::new()
        .route("/ai", post(handle))
        .layer(DefaultBodyLimit::max(12 * 1024 * 1024))
        .with_state(Arc::new(Service {
            data,
            builtin_ocr,
            slots: catalog::IDS
                .into_iter()
                .chain(["runtime"])
                .map(|id| (id, Arc::new(ModelSlot::default())))
                .collect(),
            settings_gate: Default::default(),
        }))
}
async fn handle(
    _: Extension<Root>,
    State(s): State<Arc<Service>>,
    req: Request,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    let input = if req
        .headers()
        .get("content-type")
        .is_some_and(|v| v == "application/octet-stream")
    {
        let bytes = match axum::body::Bytes::from_request(req, &()).await {
            Ok(bytes) => bytes,
            Err(rejection) => return rejection.into_response(),
        };
        match binary_ocr(&bytes) {
            Ok(input) => input,
            Err(msg) => return crate::error(400, msg).into_response(),
        }
    } else {
        match Json::<Value>::from_request(req, &()).await {
            Ok(Json(input)) => input,
            Err(rejection) => return rejection.into_response(),
        }
    };
    match execute(s, input).await {
        Ok(value) => crate::ok(value),
        Err(msg) => crate::error(400, &msg),
    }
    .into_response()
}

// The desktop proxy forwards content-type and body unchanged. Only accept
// OCR metadata here, never allow a binary upload to dispatch other actions.
fn binary_ocr(bytes: &[u8]) -> Result<Value, &'static str> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let invalid = "OCR 图片格式错误";
    let split = bytes
        .iter()
        .take(4096)
        .position(|&b| b == b'\n')
        .ok_or(invalid)?;
    let mut input: Value = serde_json::from_slice(&bytes[..split]).map_err(|_| invalid)?;
    let image = &bytes[split + 1..];
    if input["action"] != "ocr"
        || input["id"] != "ocr"
        || image.len() > 8 * 1024 * 1024
        || !image.starts_with(&[0xff, 0xd8, 0xff])
    {
        return Err(invalid);
    }
    let mut url = String::from("data:image/jpeg;base64,");
    STANDARD.encode_string(image, &mut url);
    input["image"] = Value::String(url);
    Ok(input)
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

        verify_builtin(s.builtin_ocr.as_deref()).await?;
        return Ok(true.into());
    }
    if action == "cancel" {
        let slot = s.slots.get(id.as_str()).ok_or("未知模型")?;
        let scope = input["scope"].as_str().unwrap_or("");
        if !matches!(scope, "" | "download" | "inference") {
            return Err("未知任务类型".into());
        }
        if scope != "inference" {
            if let Some(sender) = slot.cancel.lock().unwrap().take() {
                let _ = sender.send(());
                return Ok(true.into());
            }
            if scope == "download" {
                return Ok(true.into());
            }
        }
        runtime::cancel(&id, input["requestId"].as_str()).await?;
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
        let runtimes = runtime::statuses().await;
        let runtime = runtimes
            .iter()
            .find(|r| r["busy"] == true)
            .or(runtimes.first())
            .cloned()
            .unwrap_or(json!({"busy":false}));
        let mut jobs: Vec<_> = s
            .slots
            .values()
            .map(|slot| slot.progress.get())
            .filter(|v| !v.is_null())
            .collect();
        jobs.sort_by_key(|v| !v["error"].is_null());
        return Ok(
            json!({"binaryOcr":true,"models":models,"builtinOcr":s.builtin_ocr.is_some(),"path":root,"settings":settings(&s.data,None)?,"backends":catalog::backends(root),"availableBackends":catalog::available(),"runtime":runtime,"job":jobs.first(),"jobs":jobs,"runtimes":runtimes}),
        );
    }
    if action == "devices" {
        static PROBE: AsyncMutex<()> = AsyncMutex::const_new(());
        let _probe = PROBE.lock().await;
        return Ok(runtime::devices(root).await);
    }
    if action == "settings" {
        options(&input)?;
        let _exclusive = s
            .settings_gate
            .try_write()
            .map_err(|_| "有任务正在执行，请稍后修改设置")?;
        let states = runtime::statuses().await;
        if states
            .iter()
            .any(|v| v["busy"] == true || v["queued"].as_u64().unwrap_or(0) > 0)
        {
            return Err("有任务正在执行，请稍后修改设置".into());
        }
        for model in catalog::IDS {
            runtime::unload(model).await?;
        }
        settings(&s.data, Some(&input))?;
        return Ok(true.into());
    }
    if id == "runtime" && action != "download" {
        return Err("未知模型".into());
    }
    let slot = s.slots.get(id.as_str()).ok_or("未知模型")?.clone();
    let settings_guard = s
        .settings_gate
        .clone()
        .try_read_owned()
        .map_err(|_| "正在修改推理设置")?;
    // Readers may queue in the runtime. Changes to these files must exclude all readers.
    let writing = matches!(action.as_str(), "download" | "remove" | "unload");
    let write = if writing {
        Some(
            slot.files
                .clone()
                .try_write_owned()
                .map_err(|_| "该模型有任务正在执行")?,
        )
    } else {
        None
    };
    let _read = if !writing {
        Some(
            slot.files
                .clone()
                .try_read_owned()
                .map_err(|_| "该模型文件正在更新")?,
        )
    } else {
        None
    };
    if action == "unload" {
        runtime::unload(&id).await?;
        return Ok(true.into());
    }
    if matches!(action.as_str(), "beginBatch" | "endBatch") {
        let token = input["batchId"]
            .as_str()
            .filter(|v| !v.is_empty() && v.len() <= 128)
            .ok_or("缺少批次标识")?;
        if id != "ocr" || !catalog::installed(root, &id) {
            return Err("需要已安装的识别模型".into());
        }
        runtime::batch(&id, token, action == "beginBatch")?;
        return Ok(true.into());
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
            if id != "runtime" {
                runtime::unload(&id).await?;
            }
            let (tx, rx) = oneshot::channel();
            *slot.cancel.lock().unwrap() = Some(tx);
            slot.progress
                .set(json!({"id":id,"done":0,"total":0,"message":"准备下载","backend":backend}));
            tokio::spawn(async move {
                let _guards = (settings_guard, write);
                let result = tokio::select! {
                r=download::install(&storage,&id,backend,false,slot.progress.clone())=>r,
                _=rx=>Err("下载已取消，可以继续下载".into())
                };
                slot.cancel.lock().unwrap().take();
                slot.progress.set(match result {
                    Ok(()) => Value::Null,
                    Err(e) => {
                        json!({"id":id,"done":0,"total":0,"message":e,"error":e,"backend":backend})
                    }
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
            if id != "runtime" {
                runtime::unload(&id).await?;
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
            slot.progress.set(Value::Null);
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
    #[test]
    fn binary_jpeg_preserves_ocr_identity_and_rejects_other_operations() {
        let mut data = br#"{"action":"ocr","id":"ocr","requestId":"test","mode":"table"}"#.to_vec();
        data.extend_from_slice(&[10, 255, 216, 255]);
        let v = binary_ocr(&data).unwrap();
        assert_eq!(v["image"], "data:image/jpeg;base64,/9j/");
        assert_eq!(v["requestId"], "test");
        assert_eq!(v["mode"], "table");
        assert!(binary_ocr(b"{}\n\xff\xd8\xff").is_err());
        assert!(binary_ocr(&data[..data.len() - 1]).is_err());
        assert!(binary_ocr(&[0; 4097]).is_err());
    }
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
