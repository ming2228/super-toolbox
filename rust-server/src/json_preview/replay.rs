//! One-use continuations. Only indexes survive a request. The original page
//! reader is recreated by the authenticated, revision-checked preview route.
use super::{Engine, Failure, Value, BAD_SCRIPT, BAD_SOURCE, INVALID};
use crate::http::json_result;
use serde_json::json;
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

pub(crate) const REPLAY_TTL: Duration = Duration::from_secs(60);
const STALE: Failure = (409, "JSON 补算已过期或文件、脚本已变更，请重新预览");
const MAX_JOBS: usize = 2;
const ROWS: usize = 1024;
const BYTES: usize = 1 << 20;
static CACHE: LazyLock<Mutex<HashMap<String, Job>>> = LazyLock::new(Default::default);

fn expire(token: &str) {
    CACHE.lock().unwrap().remove(token);
}

struct Job {
    scope: [u8; 32],
    updated: Instant,
    engine: Engine,
    starts: Vec<usize>,
    pending: Vec<u32>,
    cursor: usize,
    sent: Vec<u32>,
}

pub(super) enum Selection {
    Done(Engine),
    Packet(Value),
}

pub(super) fn select(
    ticket: &str,
    scope: [u8; 32],
    body: &Value,
    parts: usize,
    read: &mut impl FnMut(usize) -> Result<Vec<u8>, Failure>,
    (open, close): (&str, &str),
    direct: &mut Option<super::spool::ForwardFile>,
) -> Result<Selection, Failure> {
    let mut job = if let Some(token) = body.get("continuation") {
        let token = token.as_str().ok_or(INVALID)?;
        let mut job = {
            let mut cache = CACHE.lock().unwrap();
            cache.retain(|_, j| j.updated.elapsed() < REPLAY_TTL);
            if cache
                .get(token)
                .is_none_or(|j| j.scope != scope || j.starts.len() != parts)
            {
                return Err(STALE);
            }
            cache.remove(token).unwrap()
        };
        let answers = body["selectionAnswers"].as_array().ok_or(INVALID)?;
        let [answer] = answers.as_slice() else {
            return Err(INVALID);
        };
        job.engine
            .reply_pending(
                std::mem::take(&mut job.sent),
                answer.as_str().ok_or(INVALID)?,
            )
            .map_err(|_| BAD_SCRIPT)?;
        job
    } else {
        if body.get("selectionAnswers").is_some() {
            return Err(STALE);
        }
        let mut engine = Engine::new(&body.to_string()).map_err(|_| INVALID)?;
        if !engine.selection_compiled() {
            return Ok(Selection::Packet(json!({"fallback":true})));
        }
        engine.enable_index_replay();
        if open == "["
            && engine.start_output(
                body["transform"].as_str().unwrap_or(""),
                body["timeZone"].as_str().unwrap_or(""),
            )
        {
            *direct = Some(super::spool::ForwardFile::new());
        }
        let mut pending = Vec::new();
        let mut starts = Vec::with_capacity(parts.min(16384));
        for first in [true, false] {
            let mut feed = |bytes: &[u8]| -> Result<(), Failure> {
                if first {
                    engine
                        .first_to(bytes, |row| direct.as_mut().is_some_and(|f| f.push(row)))
                        .map_err(|_| {
                            if engine.selection_failed() {
                                BAD_SCRIPT
                            } else {
                                BAD_SOURCE
                            }
                        })?;
                } else {
                    engine.feed(bytes).map_err(|_| BAD_SCRIPT)?;
                }
                if engine.output_stats().is_none() {
                    *direct = None;
                }
                pending.extend(engine.take_pending());
                Ok(())
            };
            feed(open.as_bytes())?;
            let mut base = open.len();
            for part in 0..parts {
                if part > 0 && !open.is_empty() {
                    feed(b",")?;
                }
                let bytes = read(part)?;
                if first {
                    starts.push(base);
                }
                feed(&bytes)?;
                base += bytes.len() + open.len();
            }
            feed(close.as_bytes())?;
            if first {
                engine.prepare().map_err(|_| BAD_SOURCE)?;
                if engine.fused() {
                    break;
                }
                pending.clear();
            }
        }
        engine.release_stream().map_err(|_| BAD_SOURCE)?;
        Job {
            scope,
            updated: Instant::now(),
            engine,
            starts,
            pending,
            cursor: 0,
            sent: Vec::new(),
        }
    };
    if job.cursor == job.pending.len() {
        return Ok(Selection::Done(job.engine));
    }
    // A batch contains complete raw JSON tokens, never decoded JS numbers.
    // Adjacent exceptions on the same page reuse one physical read.
    let mut rows = String::from("[");
    let mut page = Vec::new();
    let mut part = usize::MAX;
    while job.cursor < job.pending.len() && job.sent.len() < ROWS {
        let id = job.pending[job.cursor];
        let [start, value, end] = job
            .engine
            .spans
            .get(id as usize)
            .ok_or(BAD_SOURCE)?
            .map(|n| n as usize);
        if end - start + 33 > BYTES {
            return Ok(Selection::Packet(json!({"fallback":true})));
        }
        if rows.len() + end - start + 32 > BYTES {
            break;
        }
        let idx = job
            .starts
            .partition_point(|&p| p <= start)
            .checked_sub(1)
            .ok_or(BAD_SOURCE)?;
        if idx != part {
            part = idx;
            page = read(part)?;
        }
        let base = job.starts[part];
        let Some(member) = page.get(start - base..end - base) else {
            return Ok(Selection::Packet(json!({"fallback":true})));
        };
        let (key, raw) = super::split_member(member, value - start, job.engine.object)?;
        if !job.sent.is_empty() {
            rows.push(',');
        }
        use std::fmt::Write;
        write!(rows, "[{id},{key},{raw}]").unwrap();
        job.sent.push(id);
        job.cursor += 1;
    }
    rows.push(']');
    let token = uuid::Uuid::new_v4().to_string();
    let packet = json!({"selectionRows":[rows],"length":job.engine.spans.len(),"object":job.engine.object,"continuation":token});
    {
        let mut cache = CACHE.lock().unwrap();
        cache.retain(|_, j| j.updated.elapsed() < REPLAY_TTL);
        if cache.len() >= MAX_JOBS {
            return Ok(Selection::Packet(json!({"fallback":true})));
        }
        job.updated = Instant::now();
        cache.insert(token.clone(), job);
    }
    json_result::schedule_expiry(ticket, move || expire(&token));
    Ok(Selection::Packet(packet))
}

#[test]
fn fused_filter_type_error_is_not_a_source_error() {
    for (bytes, expected) in [
        (br#"{"x":1}"#.as_slice(), BAD_SCRIPT),
        (b"{".as_slice(), BAD_SOURCE),
    ] {
        let result = select(
            "",
            [0; 32],
            &json!({"lang":"javascript","filter":"return item.x"}),
            1,
            &mut |_| Ok(bytes.to_vec()),
            ("[", "]"),
            &mut None,
        );
        assert_eq!(result.err().unwrap(), expected);
    }
}
