//! One model at a time. A running request owns the child, including while it is
//! starting. Cancellation and dropped HTTP requests both release the process.
mod devices;
mod prompts;

use crate::project_runner::AiStorage;
use devices::Placement;
use reqwest::Client;
use serde_json::{json, Value};
use std::{
    net::TcpListener,
    path::Path,
    process::Stdio,
    sync::{Mutex, MutexGuard},
    time::Duration,
};
use tokio::{
    process::Child,
    sync::oneshot,
    time::{sleep, timeout},
};
use uuid::Uuid;

struct Worker {
    server: Server,
    storage: AiStorage,
    client: Client,

    device: String,
    config: Config,
}

#[derive(Clone, PartialEq)]
struct Config {
    id: String,
    device: String,
    backend: String,
    layers: Option<u64>,
}

enum State {
    Empty,
    Running {
        id: String,
        cancel: Option<oneshot::Sender<()>>,
    },
    Ready {
        id: String,
        device: String,
        resume: oneshot::Sender<oneshot::Sender<Worker>>,
    },
}

fn state() -> MutexGuard<'static, State> {
    static STATE: Mutex<State> = Mutex::new(State::Empty);
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}

pub async fn status() -> Value {
    match &*state() {
        State::Running { id, .. } => json!({"busy": true, "id":id}),
        State::Ready { id, device, resume } if !resume.is_closed() => {
            json!({"busy":false,"id":id,"device":device})
        }
        _ => json!({"busy":false}),
    }
}

pub async fn devices(root: &Path) -> Value {
    Value::Array(
        devices::probe(root, "auto")
            .await
            .iter()
            .map(devices::Device::describe)
            .collect(),
    )
}

pub async fn cancel() -> Result<(), String> {
    if let State::Running { cancel, .. } = &mut *state() {
        if let Some(tx) = cancel.take() {
            let _ = tx.send(());
        }
    }
    Ok(())
}

// Return the slot to Empty even when a request is dropped midway through an await.
struct Lease {
    active: bool,
}

impl Drop for Lease {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        let mut slot = state();
        if matches!(*slot, State::Running { .. }) {
            *slot = State::Empty;
        }
    }
}

impl Lease {
    fn acquire(
        id: &str,
    ) -> Result<
        (
            Self,
            oneshot::Receiver<()>,
            Option<oneshot::Receiver<Worker>>,
        ),
        String,
    > {
        let mut slot = state();
        if matches!(*slot, State::Running { .. }) {
            return Err("模型正在运行，请稍后重试".into());
        }
        let (tx, rx) = oneshot::channel();
        let old = std::mem::replace(
            &mut *slot,
            State::Running {
                id: id.into(),
                cancel: Some(tx),
            },
        );
        let worker = if let State::Ready { resume, .. } = old {
            let (send, receive) = oneshot::channel();
            resume.send(send).ok().map(|_| receive)
        } else {
            None
        };
        Ok((Lease { active: true }, rx, worker))
    }

    fn park(mut self, mut worker: Worker, idle: u64) {
        let (resume, mut wake) = oneshot::channel::<oneshot::Sender<Worker>>();
        let next = State::Ready {
            id: worker.config.id.clone(),
            device: worker.device.clone(),
            resume,
        };
        // A task owns the idle child so shutting down the Tokio runtime also drops it.
        tokio::spawn(async move {
            tokio::select! {
                reply = &mut wake => if let Ok(reply) = reply {
                    let _ = reply.send(worker);
                },
                _ = worker.server.child.wait() => {},
                _ = sleep(Duration::from_secs(idle)) => { let _ = worker.server.child.kill().await; },
            }
        });
        self.active = false;
        *state() = next;
    }
}

pub async fn unload() -> Result<(), String> {
    let (_lease, _, worker) = Lease::acquire("")?;
    if let Some(worker) = worker {
        if let Ok(mut worker) = worker.await {
            let _ = worker.server.child.kill().await;
        }
    }
    Ok(())
}

pub async fn run(storage: AiStorage, input: &Value) -> Result<Value, String> {
    let id = match input["id"].as_str() {
        Some(id @ ("ocr" | "hy18" | "hy7")) => id,
        _ => return Err("未知模型".into()),
    };
    let body = prompts::request(input, id)?;
    let idle = input["idleSeconds"].as_u64().unwrap_or(120).clamp(10, 3600);
    let layers = input["gpuLayers"].as_u64().map(|n| n.min(999));
    let device = if layers == Some(0) {
        "cpu"
    } else {
        input["device"].as_str().unwrap_or("auto")
    };
    let config = Config {
        id: id.into(),
        device: device.into(),
        backend: input["backend"].as_str().unwrap_or("auto").into(),
        layers,
    };
    let (lease, mut cancelled, old) = Lease::acquire(id)?;
    let work = async {
        let mut worker = match old {
            Some(old) => old.await.ok(),
            None => None,
        };
        if let Some(w) = worker.as_mut() {
            if w.config != config
                || w.storage.root != storage.root
                || !matches!(w.server.child.try_wait(), Ok(None))
            {
                let _ = w.server.child.kill().await;
                worker = None;
            }
        }
        let mut worker = match worker {
            Some(w) => w,
            None => start(storage, config).await?,
        };
        let text = match body {
            Some(body) => worker.complete(body).await?,
            None => String::new(),
        };
        let result = json!({"text":text,"device":worker.device});
        lease.park(worker, idle);
        Ok(result)
    };
    tokio::select! {
        biased;
        _ = &mut cancelled => Err("已取消推理".into()),
        result = work => result,
    }
}

async fn start(storage: AiStorage, config: Config) -> Result<Worker, String> {
    let dir = storage.root.join("models").join(&config.id);
    let model = dir.join("model.gguf");
    let projector = dir.join("mmproj.gguf");
    let vision = config.id == "ocr";
    let size = |path: &Path| {
        path.metadata()
            .map(|m| m.len())
            .map_err(|_| "请先下载完整模型".to_string())
    };
    let bytes = size(&model)? + if vision { size(&projector)? } else { 0 };
    let choices = devices::placements(
        &storage.root,
        &config.backend,
        &config.device,
        bytes / (1024 * 1024) + 1536,
    )
    .await?;
    let client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|e| e.to_string())?;
    let mut last_error = String::new();
    for placement in choices {
        match launch(&storage.root, &config, &placement, &client).await {
            Ok(server) => {
                return Ok(Worker {
                    server,
                    storage,
                    config,
                    client,
                    device: placement.label,
                })
            }
            Err(e) => last_error = format!("{} 加载失败，{e}", placement.label),
        }
    }
    Err(last_error)
}

struct Server {
    child: Child,
    #[cfg(windows)]
    _job: Box<dyn Send>,
    url: String,
    token: String,
}

async fn launch(
    root: &Path,
    config: &Config,
    placement: &Placement,
    client: &Client,
) -> Result<Server, String> {
    let port = TcpListener::bind(("127.0.0.1", 0))
        .and_then(|s| s.local_addr())
        .map_err(|e| e.to_string())?
        .port();
    let url = format!("http://127.0.0.1:{port}");
    let token = Uuid::new_v4().to_string();
    let alias = Uuid::new_v4().to_string();
    let dir = root.join("models").join(&config.id);
    let mut cmd = placement.command(root, config.layers);
    cmd.args([
        "--host",
        "127.0.0.1",
        "--port",
        &port.to_string(),
        "--alias",
        &alias,
        "--no-webui",
        "--parallel",
        "1",
        "--ctx-size",
        "8192",
    ])
    .env("LLAMA_API_KEY", &token)
    .arg("--model")
    .arg(dir.join("model.gguf"))
    .stdout(Stdio::null())
    .stderr(Stdio::null());
    if config.id == "ocr" {
        // Spotting coordinates are special tokens in PaddleOCR-VL.
        cmd.arg("--special").arg("--mmproj").arg(dir.join("mmproj.gguf"));
    }
    let mut child = cmd.spawn().map_err(|e| format!("无法启动推理引擎：{e}"))?;
    #[cfg(windows)]
    let _job =
        Box::new(crate::project_runner::windows_job::attach(&child).map_err(|e| e.to_string())?);
    // Verify the model alias before sending user data to an ephemeral port.
    timeout(Duration::from_secs(180), async {
        loop {
            if let Some(code) = child.try_wait().map_err(|e| e.to_string())? {
                return Err(format!(
                    "推理引擎已退出（{code}），请检查模型、驱动和可用内存"
                ));
            }
            let response = client
                .get(format!("{url}/v1/models"))
                .bearer_auth(&token)
                .timeout(Duration::from_secs(2))
                .send()
                .await;
            if let Ok(response) = response {
                if response.status().is_success() {
                    let models = response.json::<Value>().await.map_err(|_| "引擎响应无效")?;
                    if models["data"][0]["id"].as_str() != Some(alias.as_str()) {
                        return Err("推理引擎标识不符".into());
                    }
                    return Ok(());
                }
            }
            sleep(Duration::from_millis(250)).await;
        }
    })
    .await
    .map_err(|_| "加载模型超时")??;
    Ok(Server {
        child,
        #[cfg(windows)]
        _job,
        url,
        token,
    })
}

impl Worker {
    async fn complete(&mut self, body: Value) -> Result<String, String> {
        let response = self
            .client
            .post(format!("{}/v1/chat/completions", self.server.url))
            .bearer_auth(&self.server.token)
            .json(&body)
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    "推理超时，请缩短输入"
                } else {
                    "无法连接本地推理引擎"
                }
            })?;
        let status = response.status();
        let result = response
            .json::<Value>()
            .await
            .map_err(|_| "推理引擎响应无效")?;
        if !status.is_success() {
            return Err(format!(
                "推理失败（{status}）：{}",
                result["error"]["message"].as_str().unwrap_or("请检查输入")
            ));
        }
        let first = &result["choices"][0];
        if first["finish_reason"] == "length" {
            return Err("结果超出模型长度限制，请分段处理".into());
        }
        first["message"]["content"]
            .as_str()
            .map(str::trim)
            .map(|text| {
                if self.config.id == "ocr" {
                    text.strip_suffix("</s>").unwrap_or(text).trim_end()
                } else {
                    text
                }
            })
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| "模型没有返回文本".into())
    }
}
