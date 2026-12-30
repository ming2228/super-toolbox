// The storage actor exchanges JSON only. Bridge its anonymous file to exactly
// one live HTTP request. No filename, client token or persistent result store.
use super::{IntoResponse, Response};
use crate::json_preview::Output as File;
use serde_json::Value;
use std::{
    collections::HashMap,
    io::Read,
    sync::{LazyLock, Mutex},
};

struct Output {
    file: File,
    len: u64,
    prefix: Vec<u8>,
}
static ACTIVE: LazyLock<Mutex<HashMap<String, Option<Output>>>> = LazyLock::new(Default::default);
pub(super) struct Ticket(String);
impl Drop for Ticket {
    fn drop(&mut self) {
        ACTIVE.lock().unwrap().remove(&self.0);
    }
}
impl Ticket {
    pub(super) fn bind(body: &mut Value) -> Option<Self> {
        let map = body.as_object_mut()?;
        map.remove("_output");
        if map.remove("streamResult") != Some(Value::Bool(true)) {
            return None;
        }
        let id = uuid::Uuid::new_v4().to_string();
        ACTIVE.lock().unwrap().insert(id.clone(), None);
        map.insert("_output".into(), Value::String(id.clone()));
        Some(Self(id))
    }
    pub(super) fn response(self) -> Option<Response> {
        let Output { file, len, prefix } = ACTIVE.lock().unwrap().remove(&self.0)??;
        let length = len + prefix.len() as u64;
        // One bounded read per poll, using the same blocking I/O pool as
        // tokio::fs. Backpressure and disconnects stop subsequent reads.
        let source = std::io::Cursor::new(prefix).chain(file);
        let stream = futures_util::stream::try_unfold(source, |mut source| async move {
            tokio::task::spawn_blocking(move || {
                let mut bytes = vec![0; 512 * 1024];
                let n = source.read(&mut bytes)?;
                bytes.truncate(n);
                Ok::<_, std::io::Error>((n > 0).then_some((bytes, source)))
            })
            .await
            .map_err(std::io::Error::other)?
        });
        Some(
            (
                [
                    ("content-type", "application/x-toolbox-json-result"),
                    ("cache-control", "no-store"),
                    ("content-length", &length.to_string()),
                ],
                axum::body::Body::from_stream(stream),
            )
                .into_response(),
        )
    }
}

pub(crate) fn publish(id: &str, mut file: File, len: u64) -> Result<Value, (u16, &'static str)> {
    const ERROR: (u16, &str) = (500, "无法建立结果索引");
    let index = super::json_compute::index_reader(&mut file).map_err(|_| ERROR)?;
    file.rewind();
    let meta =
        serde_json::to_vec(&serde_json::json!({"index":index,"size":len})).map_err(|_| ERROR)?;
    if meta.len() > 8 << 20 {
        return Err(ERROR);
    }
    let mut prefix = (meta.len() as u32).to_le_bytes().to_vec();
    prefix.extend_from_slice(&meta);
    *ACTIVE
        .lock()
        .unwrap()
        .get_mut(id)
        .ok_or((409, "请求已取消"))? = Some(Output { file, len, prefix });
    Ok(serde_json::json!({"streamed":true}))
}
