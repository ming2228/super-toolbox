// The storage actor exchanges JSON only. Bridge its anonymous file to exactly
// one live HTTP request. No filename, client token or persistent result store.
use super::{IntoResponse, Response};
use crate::json_preview::Output as File;
use axum::body::Bytes;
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
struct RequestState {
    output: Option<Output>,
    scope: Option<[u8; 32]>,
    selection: Option<([u8; 32], [u8; 32])>,
    runtime: Option<tokio::runtime::Handle>,
}
pub(crate) fn scope(id: &str) -> Option<[u8; 32]> {
    ACTIVE.lock().unwrap().get(id)?.scope
}
pub(crate) fn selection_key(id: &str) -> Option<([u8; 32], [u8; 32])> {
    ACTIVE.lock().unwrap().get(id)?.selection
}
pub(crate) fn schedule_expiry(id: &str, expire: impl FnOnce() + Send + 'static) -> bool {
    if let Some(runtime) = ACTIVE
        .lock()
        .unwrap()
        .get(id)
        .and_then(|s| s.runtime.as_ref())
    {
        runtime.spawn(async move {
            tokio::time::sleep(crate::json_preview::REPLAY_TTL).await;
            expire();
        });
        true
    } else {
        false
    }
}
static ACTIVE: LazyLock<Mutex<HashMap<String, RequestState>>> = LazyLock::new(Default::default);
pub(super) struct Ticket(String);
impl Drop for Ticket {
    fn drop(&mut self) {
        ACTIVE.lock().unwrap().remove(&self.0);
    }
}
impl Ticket {
    pub(super) fn bind(
        body: &mut Value,
        path: &str,
        session: &[u8],
        dir: &std::path::Path,
    ) -> Option<Self> {
        let map = body.as_object_mut()?;
        map.remove("_output");
        if map.remove("streamResult") != Some(Value::Bool(true)) {
            return None;
        }
        let id = uuid::Uuid::new_v4().to_string();
        // The storage layer rechecks the source revision on each POST.
        // Never trust client-supplied session, document or output identifiers.
        let mut selection = None;
        let scope = if map.get("batchReplay") == Some(&Value::Bool(true))
            && map.get("rowReplay") == Some(&Value::Bool(true))
        {
            use ring::digest::{Context, SHA256};
            let mut hash = Context::new(&SHA256);
            for part in [dir.as_os_str().as_encoded_bytes(), path.as_bytes(), session] {
                hash.update(&part.len().to_le_bytes());
                hash.update(part);
            }
            let mut source = hash.clone();
            source.update(
                map.get("revision")
                    .unwrap_or(&Value::Null)
                    .to_string()
                    .as_bytes(),
            );
            for key in ["lang", "filter", "sort", "desc", "timeZone", "revision"] {
                hash.update(map.get(key).unwrap_or(&Value::Null).to_string().as_bytes());
                hash.update(&[0]);
            }
            // The storage layer has already checked the current document
            // revision before the index is consulted. Only the transform may vary.
            if map.get("revision").is_some_and(Value::is_u64)
                && !session.is_empty()
                && !map.contains_key("continuation")
                && !map.contains_key("selectionAnswers")
            {
                selection = Some((
                    source.finish().as_ref().try_into().unwrap(),
                    hash.clone().finish().as_ref().try_into().unwrap(),
                ));
            }
            hash.update(
                map.get("transform")
                    .unwrap_or(&Value::Null)
                    .to_string()
                    .as_bytes(),
            );
            Some(hash.finish().as_ref().try_into().unwrap())
        } else {
            None
        };
        ACTIVE.lock().unwrap().insert(
            id.clone(),
            RequestState {
                output: None,
                scope,
                selection,
                runtime: tokio::runtime::Handle::try_current().ok(),
            },
        );
        map.insert("_output".into(), Value::String(id.clone()));
        Some(Self(id))
    }
    pub(super) fn response(self) -> Option<Response> {
        let Output { file, len, prefix } = ACTIVE.lock().unwrap().remove(&self.0)?.output?;
        let length = len + prefix.len() as u64;
        // One bounded read per poll, using the same blocking I/O pool as
        // tokio::fs. Backpressure and disconnects stop subsequent reads.
        let state = (Bytes::from(prefix), file, len);
        let stream = futures_util::stream::try_unfold(
            state,
            |(mut header, mut file, remaining)| async move {
                const CHUNK: usize = 512 * 1024;
                if !header.is_empty() {
                    let chunk = header.split_to(header.len().min(CHUNK));
                    return Ok(Some((chunk, (header, file, remaining))));
                }
                if remaining == 0 {
                    return Ok(None);
                }
                tokio::task::spawn_blocking(move || {
                    let n = remaining.min(CHUNK as u64);
                    let mut bytes = vec![0; n as usize];
                    file.read_exact(&mut bytes)?;
                    Ok::<_, std::io::Error>(Some((
                        Bytes::from(bytes),
                        (header, file, remaining - n),
                    )))
                })
                .await
                .map_err(std::io::Error::other)?
            },
        );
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

pub(crate) fn publish(
    id: &str,
    mut file: File,
    len: u64,
    stats: Value,
) -> Result<Value, (u16, &'static str)> {
    const ERROR: (u16, &str) = (500, "无法建立结果索引");
    let projected = file.projected();
    let index = file.index().map_err(|_| ERROR)?;
    #[derive(serde::Serialize)]
    struct Metadata {
        index: Value,
        size: u64,
        stats: Value,
        patches: Vec<(u32, String)>,
        inline: usize,
        projected: bool,
    }
    let mut prefix = vec![0u8; 4];
    serde_json::to_writer(
        &mut prefix,
        &Metadata {
            index,
            size: len,
            stats,
            inline: file.inline.len(),
            projected,
            patches: std::mem::take(&mut file.patches),
        },
    )
    .map_err(|_| ERROR)?;
    let size = prefix.len() - 4;
    if size > 8 << 20 {
        return Err(ERROR);
    }
    prefix[..4].copy_from_slice(&(size as u32).to_le_bytes());
    // Only negotiated clients receive a little-endian offset/length table
    // after the bounded metadata. The file itself contains the raw tuples.
    for [at, len] in std::mem::take(&mut file.inline) {
        prefix.extend_from_slice(&at.to_le_bytes());
        prefix.extend_from_slice(&len.to_le_bytes());
    }
    ACTIVE
        .lock()
        .unwrap()
        .get_mut(id)
        .ok_or((409, "请求已取消"))?
        .output = Some(Output { file, len, prefix });
    Ok(serde_json::json!({"streamed":true}))
}

#[cfg(test)]
#[tokio::test]
async fn json_preview_stream_keeps_envelope_and_exact_tail() {
    use serde_json::json;

    let mut request = json!({
        "streamResult": true, "lang":"javascript","sort":"return item.p","desc":true
    });
    let ticket = Ticket::bind(&mut request, "preview", b"", std::path::Path::new("")).unwrap();
    let first = format!(r#"{{"p":1,"value":"{}"}}"#, "茶".repeat(180000));
    let second = r#"{"p":2}"#;
    let result = crate::json_preview::preview(&request, &json!({"array":true}), 2, |i| {
        Ok([first.as_bytes(), second.as_bytes()][i].to_vec())
    })
    .unwrap();
    assert_eq!(result["streamed"], true);
    let response = ticket.response().unwrap();
    let length: usize = response.headers()["content-length"]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    assert_eq!(bytes.len(), length);
    let end = 4 + u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
    let meta: Value = serde_json::from_slice(&bytes[4..end]).unwrap();
    assert_eq!(meta["size"], bytes.len() - end);
    assert_eq!(meta["stats"]["selected"], 2);
    assert_eq!(meta["patches"], json!([]));
    assert_eq!(&bytes[end..], format!("[{second},{first}]").as_bytes());
}

#[cfg(test)]
#[tokio::test]
async fn json_preview_batch_replay_is_scoped_and_never_rescans_selection() {
    use serde_json::json;
    // 500 pages exercise 250,000 replies in each stage.
    let page_count = 500usize;
    let pages: Vec<_> = (0..page_count)
        .map(|p| {
            (0..1000)
                .map(|i| {
                    if i % 2 == 0 {
                        format!(r#"{{"n":{}}}"#, p * 1000 + i + 1)
                    } else {
                        r#"{"n":"bad"}"#.to_string()
                    }
                })
                .collect::<Vec<_>>()
                .join(",")
                .into_bytes()
        })
        .collect();
    let mut spec = json!({"lang":"javascript","filter":"return item.n * 2 > 0","sort":"return item.n","desc":true,
        "transform":"return decimal(item.n).div(2)","streamResult":true,"rowReplay":true,"batchReplay":true,"revision":7});
    let request = |mut body: Value, path: &str, session: &[u8], reads: &mut usize| {
        let ticket =
            Ticket::bind(&mut body, path, session, std::path::Path::new("workspace")).unwrap();
        let result =
            crate::json_preview::preview(&body, &json!({"array":true}), pages.len(), |i| {
                *reads += 1;
                Ok(pages[i].clone())
            });
        (ticket, result)
    };
    let mut reads = 0;
    let mut sent = 0;
    let mut batches = 0;
    let mut previous = None;
    let ticket = loop {
        let (ticket, result) = request(spec.clone(), "preview", b"session", &mut reads);
        let result = result.unwrap();
        if let Some(old) = previous.take() {
            assert_eq!(
                request(old, "preview", b"session", &mut reads)
                    .1
                    .unwrap_err()
                    .0,
                409
            );
        }
        if result["streamed"] == true {
            break ticket;
        }
        let text = result["selectionRows"][0].as_str().expect("pending rows");
        let rows: Vec<Value> = serde_json::from_str(text).unwrap();
        assert!(!rows.is_empty() && rows.len() <= 1024 && text.len() <= 1 << 20);
        let mut answers = Vec::new();
        for row in rows {
            let i = 2 * sent + 1;
            assert_eq!(row, json!([i,null,{"n":"bad"}]));
            answers.push(json!([true, i + 1]));
            sent += 1;
        }
        batches += 1;
        spec["continuation"] = result["continuation"].clone();
        spec["selectionAnswers"] = json!([serde_json::to_string(&answers).unwrap()]);
        if batches == 1 {
            for (path, user) in [("other", "session"), ("preview", "other")] {
                assert_eq!(
                    request(spec.clone(), path, user.as_bytes(), &mut reads)
                        .1
                        .unwrap_err()
                        .0,
                    409
                );
            }
            for key in ["revision", "filter", "timeZone", "transform"] {
                let mut different = spec.clone();
                different[key] = json!("changed");
                assert_eq!(
                    request(different, "preview", b"session", &mut reads)
                        .1
                        .unwrap_err()
                        .0,
                    409
                );
            }
            previous = Some(spec.clone());
        }
    };
    assert_eq!(sent, 500 * pages.len());
    // One validation scan, one physical output pass and at most a single
    // repeated page on each batch boundary for exceptions.
    assert!(reads <= 3 * pages.len() + batches, "{reads}");
    let bytes = axum::body::to_bytes(ticket.response().unwrap().into_body(), 64 << 20)
        .await
        .unwrap();
    let end = 4 + u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
    let header: Value = serde_json::from_slice(&bytes[4..end]).unwrap();
    assert_eq!(header["inline"], sent);
    assert_eq!(header["stats"]["replayed"], sent);
    assert_eq!(header["stats"]["selected"], 2 * sent);
    assert_eq!(header["patches"], json!([]));
    let body = &bytes[end + 8 * sent..];
    assert_eq!(header["size"], body.len());
    let mut last = 0;
    for (rank, pair) in bytes[end..end + 8 * sent].chunks_exact(8).enumerate() {
        let at = u32::from_le_bytes(pair[..4].try_into().unwrap()) as usize;
        let len = u32::from_le_bytes(pair[4..].try_into().unwrap()) as usize;
        let id = 2 * (sent - rank) - 1;
        assert!(at > last);
        assert_eq!(
            &body[at..at + len],
            format!(r#"[{id},null,{{"n":"bad"}}]"#).as_bytes()
        );
        last = at + len;
    }
}

#[cfg(test)]
#[tokio::test]
async fn json_preview_selection_cache_is_scoped_to_session_revision_and_selection() {
    use serde_json::json;
    let source = (0..1200)
        .map(|n| n.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let run = |session: &[u8], revision: u64, filter: &str, transform: &str| {
        let mut body = json!({"revision":revision,"batchReplay":true,"rowReplay":true,"streamResult":true,
            "lang":"javascript","filter":filter,"transform":transform});
        let ticket = Ticket::bind(
            &mut body,
            "file-a/preview",
            session,
            std::path::Path::new("workspace"),
        )
        .unwrap();
        let mut reads = 0;
        crate::json_preview::preview(&body, &json!({"array":true}), 1, |_| {
            reads += 1;
            Ok(source.as_bytes().to_vec())
        })
        .unwrap();
        let state = ACTIVE.lock().unwrap();
        let prefix = &state[&ticket.0].output.as_ref().unwrap().prefix;
        let header: Value = serde_json::from_slice(&prefix[4..]).unwrap();
        (reads, header["stats"]["indexHit"].clone())
    };
    let filter = "return index < 1100";
    assert_eq!(run(b"first", 1, filter, ""), (1, json!(false)));
    assert_eq!(run(b"first", 1, filter, "return index"), (1, json!(true)));
    assert_eq!(
        run(b"first", 1, "return index > 100", ""),
        (1, json!(false))
    );
    assert_eq!(run(b"first", 1, filter, "return item"), (1, json!(true)));
    assert_eq!(run(b"other", 1, filter, ""), (1, json!(false)));
    assert_eq!(run(b"other", 2, filter, ""), (1, json!(false)));
    assert_eq!(
        run(b"other", 2, "return index < 500", ""),
        (1, json!(false))
    );
}

#[cfg(test)]
#[tokio::test]
async fn json_preview_direct_output_is_private_until_validation() {
    use serde_json::json;
    for malformed in [true, false] {
        let mut spec = json!({"batchReplay":true,"rowReplay":true,"streamResult":true,
            "lang":"javascript","filter":"return item.n > 0","transform":"return item.n"});
        let ticket = Ticket::bind(
            &mut spec,
            "direct",
            b"session",
            std::path::Path::new("workspace"),
        )
        .unwrap();
        let mut reads = 0;
        let result = crate::json_preview::preview(&spec, &json!({"array":true}), 2, |i| {
            reads += 1;
            Ok(if i == 0 {
                br#"{"n":0},{"n":1}"#.to_vec()
            } else if malformed {
                br#"{"n":2,"n":0}"#.to_vec()
            } else {
                br#"{"n":2}"#.to_vec()
            })
        });
        assert_eq!(reads, 2);
        if malformed {
            assert!(result.is_err());
            assert!(ticket.response().is_none());
        } else {
            result.unwrap();
            let mut state = ACTIVE.lock().unwrap();
            let file = state.get_mut(&ticket.0).unwrap().output.as_mut().unwrap();
            let header: Value = serde_json::from_slice(&file.prefix[4..]).unwrap();
            assert_eq!(header["stats"]["direct"], true);
            let mut text = String::new();
            file.file.read_to_string(&mut text).unwrap();
            assert_eq!(text, "[1,2]");
        }
    }
}
