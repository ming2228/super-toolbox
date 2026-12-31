//! Read exactly the byte stream assembled by largeJson.delimiters and readPage.
//! No dynamic user code executes in the storage worker.
use base64::{engine::general_purpose::STANDARD, Engine as _};
use json_preflight::{Engine, Ids, Spans};
mod replay;
use std::{
    sync::{Arc, Mutex},
    time::Instant,
};

struct SelectionIndex {
    key: ([u8; 32], [u8; 32]),
    parts: usize,
    object: bool,
    spans: Arc<Spans>,
    ids: Ids,
    lines: spool::LineCache,
    created: Instant,
}

// Keep at most three recent script selections for one authorized snapshot.
// They share one compressed position table. Never cache rows or answers.
static LAST_SELECTION: Mutex<Vec<Arc<SelectionIndex>>> = Mutex::new(Vec::new());
mod spool;
pub(crate) use replay::REPLAY_TTL;

// A delayed callback must not evict a newer selection. Avoid holding any
// reference to the cached index in the scheduled task itself.
fn discard_stale(slot: &mut Vec<Arc<SelectionIndex>>) {
    slot.retain(|v| v.created.elapsed() < REPLAY_TTL);
}
fn remember(entry: &mut Arc<SelectionIndex>) {
    let mut cache = LAST_SELECTION.lock().unwrap();
    discard_stale(&mut cache);
    cache.retain(|e| {
        e.key.0 == entry.key.0
            && e.key != entry.key
            && e.parts == entry.parts
            && e.object == entry.object
    });
    if let Some(previous) = cache.last() {
        if previous.spans == entry.spans {
            Arc::get_mut(entry).unwrap().spans = previous.spans.clone();
        } else {
            cache.clear()
        }
    }
    let members = entry.ids.len();
    while cache.len() >= 3 || members + cache.iter().map(|v| v.ids.len()).sum::<usize>() > 4_000_000
    {
        cache.remove(0);
    }
    cache.push(entry.clone());
}

fn split_member(member: &[u8], prefix: usize, object: bool) -> Result<(&str, &str), Failure> {
    let (key, raw) = member.split_at_checked(prefix).ok_or(BAD_SOURCE)?;
    let key = if object {
        std::str::from_utf8(key)
            .map_err(|_| BAD_SOURCE)?
            .trim_end()
            .strip_suffix(':')
            .ok_or(BAD_SOURCE)?
    } else {
        "null"
    };
    Ok((key, std::str::from_utf8(raw).map_err(|_| BAD_SOURCE)?))
}

use serde_json::{json, Value};
pub(crate) use spool::Output;

type Failure = (u16, &'static str);
const INVALID: Failure = (400, "预览参数无效");
const BAD_SOURCE: Failure = (
    400,
    "无法建立 JSON 成员索引，请检查文件格式、重复键和索引大小",
);
const BAD_SCRIPT: Failure = (
    400,
    "无法生成 JSON 预览，请检查过滤结果类型、排序字段和索引大小",
);

// Legacy responses expose raw little-endian u32 words. Encode in chunks of
// whole base64 triples, without unpacking the entire index into another Vec.
fn encode(words: impl Iterator<Item = u32>, count: usize) -> String {
    let mut output = String::with_capacity((count * 4).div_ceil(3) * 4);
    let mut block = [0u8; 1536];
    let mut n = 0;
    for word in words {
        block[n..n + 4].copy_from_slice(&word.to_le_bytes());
        n += 4;
        if n == block.len() {
            STANDARD.encode_string(block, &mut output);
            n = 0;
        }
    }
    STANDARD.encode_string(&block[..n], &mut output);
    output
}

pub(crate) fn preview(
    body: &Value,
    meta: &Value,
    parts: usize,
    mut read: impl FnMut(usize) -> Result<Vec<u8>, Failure>,
) -> Result<Value, Failure> {
    // Expressions outside the static subset must run in the client sandbox.
    if ["filter", "sort"]
        .iter()
        .any(|key| body[*key].as_str().is_some_and(|s| s.len() > 4096))
    {
        return Ok(json!({"fallback":true}));
    }
    let (open, close) = if meta["array"] == true {
        ("[", "]")
    } else if meta["object"] == true {
        ("{", "}")
    } else {
        ("", "")
    };
    let ticket = body["_output"].as_str().unwrap_or_default();
    let scope = crate::http::json_result::scope(ticket);
    let started = Instant::now();
    let cache_key = crate::http::json_result::selection_key(ticket).filter(|_| !open.is_empty());
    let cached = cache_key.and_then(|key| {
        let mut slot = LAST_SELECTION.lock().unwrap();
        discard_stale(&mut slot);
        let index = slot
            .iter()
            .position(|v| v.key == key && v.parts == parts && v.object == (open == "{"))?;
        let hit = slot.remove(index);
        slot.push(hit.clone());
        Some(hit)
    });
    let mut direct = None;
    let (selection, mut stats) = if let Some(entry) = cached {
        let stats = json!({"object":entry.object,"total":entry.spans.len(),"selected":entry.ids.len(),
            "replayed":0,"replayKept":0,"indexHit":true});
        (entry, stats)
    } else {
        let mut engine = if let Some(scope) = scope {
            match replay::select(
                ticket,
                scope,
                body,
                parts,
                &mut read,
                (open, close),
                &mut direct,
            )? {
                replay::Selection::Done(engine) => engine,
                replay::Selection::Packet(packet) => return Ok(packet),
            }
        } else {
            if body.get("continuation").is_some() {
                return Err(INVALID);
            }
            let mut engine = Engine::new(&body.to_string()).map_err(|_| INVALID)?;
            engine.enable_fused();
            let hybrid = body["rowReplay"] == true && engine.selection_compiled();
            let answers = body["selectionAnswers"].as_array();
            let mut cursor = 0;
            let mut batches = Vec::new();
            let mut replay_bytes = 0;
            for first in [true, false] {
                let mut feed = |bytes: &[u8]| {
                    if first {
                        engine.first(bytes).map_err(|_| BAD_SOURCE)?;
                    } else {
                        let result = engine.feed(bytes);
                        if engine.fallbacks != 0 && (!hybrid || engine.fallbacks > 1024) {
                            return Ok::<_, Failure>(false);
                        }
                        result.map_err(|_| BAD_SCRIPT)?;
                        if let Some(rows) = engine.pending_rows() {
                            replay_bytes += rows.len();
                            if replay_bytes > 1024 * 1024 {
                                return Ok(false);
                            }
                            if let Some(list) = answers {
                                let reply =
                                    list.get(cursor).and_then(Value::as_str).ok_or(INVALID)?;
                                engine.reply(reply).map_err(|_| BAD_SCRIPT)?;
                                cursor += 1;
                            } else {
                                // Keep exact numeric tokens. The client resubmits results
                                // for the same revision; no transaction survives the request.
                                batches.push(rows.to_owned());
                                engine.defer_pending();
                            }
                        }
                    }
                    Ok(true)
                };
                feed(open.as_bytes())?;
                for part in 0..parts {
                    if part != 0 && !open.is_empty() && !feed(b",")? {
                        return Ok(json!({"fallback":true}));
                    }
                    let bytes = read(part)?;
                    if !feed(&bytes)? {
                        return Ok(json!({"fallback":true}));
                    }
                }
                if !feed(close.as_bytes())? {
                    return Ok(json!({"fallback":true}));
                }
                if first {
                    engine.prepare().map_err(|_| BAD_SOURCE)?;
                    if engine.fused() {
                        break;
                    }
                }
            }
            if !batches.is_empty() {
                return Ok(
                    json!({"selectionRows":batches,"object":engine.object,"length":engine.spans.len()}),
                );
            }
            if answers.is_some_and(|a| a.len() != cursor) {
                return Err(INVALID);
            }
            engine
        };
        let sort_started = Instant::now();
        let ids = engine.finish().map_err(|_| BAD_SCRIPT)?;
        let sort_ms = sort_started.elapsed().as_secs_f64() * 1000.;
        let object = engine.object;
        let spans = std::mem::take(&mut engine.spans);
        let mut stats = json!({"object":object,"total":spans.len(),"selected":ids.len(),"replayed":engine.fallbacks,"replayKept":engine.replay_kept,
        "fused":engine.fused(),"sortMs":sort_ms});
        if let Some((hits, lookups, compiled)) = engine.output_stats() {
            stats["direct"] = json!(true);
            stats["cacheHits"] = json!(hits);
            stats["cacheLookups"] = json!(lookups);
            stats["compiled"] = json!(compiled);
        } else {
            direct = None
        }
        let mut entry = Arc::new(SelectionIndex {
            key: cache_key.unwrap_or_default(),
            parts,
            object,
            spans: Arc::new(spans),
            ids,
            lines: Default::default(),
            created: Instant::now(),
        });
        if cache_key.is_some() && engine.fallbacks == 0 && entry.spans.len() >= 1024 {
            if crate::http::json_result::schedule_expiry(ticket, || {
                discard_stale(&mut LAST_SELECTION.lock().unwrap());
            }) {
                remember(&mut entry);
            }
            stats["indexHit"] = json!(false);
        }
        (entry, stats)
    };
    if body.get("continuation").is_none() && body.get("selectionAnswers").is_none() {
        stats["selectionMs"] = json!(started.elapsed().as_secs_f64() * 1000.);
    }
    let SelectionIndex {
        ref spans,
        ref ids,
        object,
        ..
    } = *selection;
    if let Some(output) = direct {
        let (file, len) = output.finish(ids.len())?;
        stats["projectionMs"] = json!(0);
        return crate::http::json_result::publish(ticket, file, len, stats);
    }
    let projection_started = Instant::now();
    if !open.is_empty() {
        let code = body["transform"].as_str().unwrap_or("");
        let plan = body["lang"]
            .as_str()
            .filter(|_| !code.is_empty() && code.len() <= 4096)
            .and_then(|lang| {
                json_preflight::TransformPlan::compile_with_zone(
                    lang,
                    code,
                    object,
                    body["timeZone"].as_str().unwrap_or(""),
                )
            });
        if let Some(ticket) = body["_output"]
            .as_str()
            .filter(|_| code.is_empty() || plan.is_some())
        {
            if let Some((file, len)) = spool::project_replay(
                plan.as_ref(),
                spans,
                ids,
                parts,
                &mut read,
                (open, close),
                if scope.is_some() {
                    spool::Replay::Inline
                } else if body["rowReplay"] == true {
                    spool::Replay::Sparse
                } else {
                    spool::Replay::Off
                },
                Some(&selection.lines),
            )? {
                stats["projectionMs"] = json!(projection_started.elapsed().as_secs_f64() * 1000.);
                if let Some(plan) = &plan {
                    let (hits, lookups, compiled) = plan.execution_stats();
                    stats["cacheHits"] = json!(hits);
                    stats["cacheLookups"] = json!(lookups);
                    stats["compiled"] = json!(compiled);
                }
                return crate::http::json_result::publish(ticket, file, len, stats);
            }
        } else if let Some(plan) = plan {
            if let Some(text) = project(&plan, spans, ids, parts, &mut read, open, close)? {
                let mut packet = json!({});
                packet["transformed"] = Value::String(text);
                packet["stats"] = stats;
                return Ok(packet);
            }
        }
    }
    let mut packet = json!({"stats":stats,"object":object});
    packet["spans"] = Value::String(encode(spans.iter().flatten(), spans.len() * 3));
    packet["ids"] = Value::String(encode(ids.iter(), ids.len()));
    Ok(packet)
}

// Scan the snapshot in physical order once for selected fields. Sorting must
// never turn a scattered result into one storage request per member.
fn project(
    plan: &json_preflight::TransformPlan,
    spans: &Spans,
    ids: &Ids,
    parts: usize,
    read: &mut impl FnMut(usize) -> Result<Vec<u8>, Failure>,
    open: &str,
    close: &str,
) -> Result<Option<String>, Failure> {
    const LIMIT: usize = 64 << 20;
    // A whole-member rewrite normally preserves most bytes. Send the
    // sorted index directly to the WASM worker for large results instead
    // of filling and discarding a large native response first.
    if plan.rewrites_member() {
        let mut bytes = 0u64;
        for id in ids.iter() {
            let [start, _, end] = spans.get(id as usize).ok_or(BAD_SOURCE)?;
            bytes += u64::from(end - start);
            if bytes > LIMIT as u64 {
                return Ok(None);
            }
        }
    }
    let ordered = ids.is_sorted();
    let mut selected = ids.iter().peekable();
    let mut ranges = Vec::new();
    let mut data = Vec::new();
    if ordered {
        data.extend_from_slice(open.as_bytes());
    } else {
        ranges.resize(spans.len(), None);
        for id in ids.iter() {
            ranges[id as usize] = Some((0u32, 0u32));
        }
    }
    let delimiters = if ordered { close.len() } else { ids.len() + 2 };
    let mut base = open.len();
    let mut i = 0;
    for part in 0..parts {
        if ids.is_empty() || (ordered && selected.peek().is_none()) {
            break;
        }
        let page = read(part)?;
        let end = base + page.len();
        while let Some([start, _, stop]) = spans.get(i) {
            let (start, stop) = (start as usize, stop as usize);
            if start >= end {
                break;
            }
            let keep = if ordered {
                selected.next_if(|&id| id as usize == i).is_some()
            } else {
                ranges[i].is_some()
            };
            if keep {
                if start < base || stop > end {
                    return Ok(None);
                }
                if ordered && data.len() > open.len() {
                    data.push(b',');
                }
                let from = data.len();
                if !plan.apply(&page[start - base..stop - base], i, spans.len(), &mut data)
                    || data.len() + delimiters > LIMIT
                {
                    return Ok(None);
                }
                if !ordered {
                    ranges[i] = Some((from as u32, data.len() as u32));
                }
            }
            i += 1;
        }
        base = end + 1;
    }
    if ordered {
        if selected.next().is_some() {
            return Ok(None);
        }
        data.extend_from_slice(close.as_bytes());
        return Ok(String::from_utf8(data).ok());
    }
    let mut out = Vec::with_capacity(data.len() + ids.len() + 2);
    out.extend_from_slice(open.as_bytes());
    for (n, id) in ids.iter().enumerate() {
        let Some((a, b)) = ranges[id as usize] else {
            return Ok(None);
        };
        if a == b {
            return Ok(None);
        }
        if n > 0 {
            out.push(b',');
        }
        out.extend_from_slice(&data[a as usize..b as usize]);
    }
    out.extend_from_slice(close.as_bytes());
    Ok(String::from_utf8(out).ok())
}

#[test]
fn projection_across_pages() {
    let pages = [r#"{"p":2,"n":"水"},{"p":0}"#, r#"{"p":3,"n":"茶"}"#];
    let run = |code: &str| {
        preview(&json!({"lang":"javascript","filter":"return item.p > 0","sort":"return item.p","desc":true,"transform":code}),
        &json!({"array":true}),2,|n|Ok(pages[n].as_bytes().to_vec())).unwrap()
    };
    assert_eq!(
        run("return {name:item.n}")["transformed"],
        r#"[{"name":"茶"},{"name":"水"}]"#
    );
    assert!(run("return item.n.toUpperCase()")["ids"].is_string());
}

#[test]
fn sparse_selection_preserves_original_ids_and_order() {
    let run = |spec: Value| {
        preview(&spec, &json!({"array":true}), 2, |i| {
            Ok([br#"{"n":1},{"n":"bad"}"#.as_slice(), br#"{"n":3}"#][i].to_vec())
        })
        .unwrap()
    };
    let mut spec = json!({"lang":"javascript","filter":"return item.n * 2 > 0","sort":"return item.n","desc":true,"rowReplay":true});
    let query = run(spec.clone());
    assert_eq!(query["length"], 3, "{query}");
    assert_eq!(query["selectionRows"].as_array().unwrap().len(), 1);
    spec["selectionAnswers"] = json!(["[[true,2]]"]);
    let result = run(spec);
    assert_eq!(result["ids"], encode([2, 1, 0].into_iter(), 3));
    assert_eq!(result["stats"]["replayed"], 1);
}

#[test]
fn cache_expiry_releases_old_index_without_evicting_replacement() {
    let mut slot = vec![Arc::new(SelectionIndex {
        parts: 1,
        key: ([0; 32], [0; 32]),
        object: false,
        spans: Arc::default(),
        ids: Ids::default(),
        lines: Default::default(),
        created: Instant::now(),
    })];
    discard_stale(&mut slot);
    let cached = slot.last_mut().unwrap();
    Arc::get_mut(cached).unwrap().created -= REPLAY_TTL;
    let weak = Arc::downgrade(cached);
    discard_stale(&mut slot);
    assert!(weak.upgrade().is_none());
    assert!(slot.is_empty());
}

#[test]
fn compressed_selection_retains_legacy_wire_format() {
    let source = vec!["1"; 803].join(",");
    let packet = preview(
        &json!({"lang":"javascript","filter":"return index < 667"}),
        &json!({"array":true}),
        1,
        |_| Ok(source.as_bytes().to_vec()),
    )
    .unwrap();
    let expected: Vec<_> = (0u32..803)
        .flat_map(|i| [2 * i + 1, 2 * i + 1, 2 * i + 2])
        .flat_map(u32::to_le_bytes)
        .collect();
    assert_eq!(packet["spans"], STANDARD.encode(expected));
    let ids: Vec<_> = (0u32..667).flat_map(u32::to_le_bytes).collect();
    assert_eq!(packet["ids"], STANDARD.encode(ids));
}

#[test]
fn ordered_projection_skips_rows_across_pages_and_keeps_original_positions() {
    let pages = ["0,1", "2,3,4"];
    let run = |filter| {
        preview(
            &json!({"lang":"javascript","filter":filter,"transform":"return {idx:index}"}),
            &json!({"array":true}),
            2,
            |p| Ok(pages[p].as_bytes().to_vec()),
        )
        .unwrap()
    };
    assert_eq!(
        run("return item > 0")["transformed"],
        r#"[{"idx":1},{"idx":2},{"idx":3},{"idx":4}]"#
    );
    assert_eq!(run("return item > 40")["transformed"], "[]");
}
