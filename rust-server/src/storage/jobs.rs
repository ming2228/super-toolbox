use super::{Job, Queue};
use crate::http::engine;
use serde_json::{json, Value};
use std::{cell::RefCell, collections::HashMap, time::Duration};
use tokio::sync::{mpsc::WeakSender, oneshot};

pub(super) fn max_loop_concurrency() -> usize {
    std::thread::available_parallelism().map_or(1, |n| n.get().saturating_sub(1).max(1))
}

pub(super) struct Jobs {
    sender: WeakSender<Job>,
    client: reqwest::Client,
    running: RefCell<HashMap<String, oneshot::Sender<()>>>,
}
impl Jobs {
    pub(super) fn new(sender: WeakSender<Job>) -> Self {
        Self {
            sender,
            client: reqwest::Client::new(),
            running: Default::default(),
        }
    }
    pub(super) fn schedule(&self, id: String, raw: String, delay: i64) -> bool {
        let mut running = self.running.borrow_mut();
        running.retain(|_, v| !v.is_closed());
        if delay < 0 {
            running.remove(&id);
            return true;
        }
        if running.len() >= 32.max(max_loop_concurrency() + 1) {
            return false;
        }
        let (tx, mut rx) = oneshot::channel();
        let weak = self.sender.clone();
        let client = self.client.clone();
        running.insert(id.clone(), tx);
        tokio::spawn(async move {
            let output = if raw.is_empty() {
                tokio::select! {_=&mut rx=>return,_=tokio::time::sleep(Duration::from_millis(delay as u64))=>Value::Null}
            } else {
                tokio::task::spawn_blocking(move || {
                    use base64::{engine::general_purpose::STANDARD, Engine};
                    let mut input: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
                    let mut files = HashMap::new();
                    if let Some(uploads) = input["uploads"].take().as_array() {
                        for item in uploads {
                            let get = |k: &str| item[k].as_str().ok_or("上传字段缺失");
                            files.insert(
                                get("formItemId")?.to_string(),
                                (
                                    get("filename")?.to_string(),
                                    get("contentType")?.to_string(),
                                    STANDARD.decode(get("bytes")?).map_err(|e| e.to_string())?,
                                ),
                            );
                        }
                    }
                    tokio::runtime::Handle::current().block_on(engine::execute(
                        input.to_string(),
                        files,
                        client,
                        rx,
                    ))
                })
                .await
                .unwrap_or_else(|e| Err(e.to_string()))
                .unwrap_or_else(|e| json!({"error":e}))
            };
            if let Some(tx) = weak.upgrade() {
                let _ = Queue(tx)
                    .submit(json!({"op":"resume","id":id,"output":output}), None, None)
                    .await;
            }
        });
        true
    }
}
