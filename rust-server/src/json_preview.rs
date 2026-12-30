//! Read exactly the byte stream assembled by largeJson.delimiters and readPage.
//! No dynamic user code executes in the storage worker.
use base64::{engine::general_purpose::STANDARD, Engine as _};
use json_preflight::Engine;
mod spool;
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

fn encode(words: &[u32]) -> String {
    let bytes: Vec<_> = words.iter().flat_map(|word| word.to_le_bytes()).collect();
    STANDARD.encode(bytes)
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
    let mut engine = Engine::new(&body.to_string()).map_err(|_| INVALID)?;
    engine.enable_fused();
    let (open, close) = if meta["array"] == true {
        ("[", "]")
    } else if meta["object"] == true {
        ("{", "}")
    } else {
        ("", "")
    };
    for first in [true, false] {
        let mut feed = |bytes: &[u8]| {
            if first {
                engine.first(bytes).map_err(|_| BAD_SOURCE)?;
            } else {
                let result = engine.feed(bytes);
                if engine.fallbacks != 0 {
                    return Ok::<_, Failure>(false);
                }
                result.map_err(|_| BAD_SCRIPT)?;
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
    let ids = engine.finish().map_err(|_| BAD_SCRIPT)?;
    let object = engine.object;
    let spans = std::mem::take(&mut engine.spans);
    drop(engine);
    if !open.is_empty() {
        let code = body["transform"].as_str().unwrap_or("");
        let plan = body["lang"]
            .as_str()
            .filter(|_| !code.is_empty() && code.len() <= 4096)
            .and_then(|lang| json_preflight::TransformPlan::compile(lang, code, object));
        if let Some(ticket) = body["_output"]
            .as_str()
            .filter(|_| code.is_empty() || plan.is_some())
        {
            if let Some((file, len)) =
                spool::project(plan.as_ref(), &spans, &ids, parts, &mut read, open, close)?
            {
                return crate::http::json_result::publish(ticket, file, len);
            }
        } else if let Some(plan) = plan {
            if let Some(text) = project(&plan, &spans, &ids, parts, &mut read, open, close)? {
                let mut packet = json!({});
                packet["transformed"] = Value::String(text);
                return Ok(packet);
            }
        }
    }
    Ok(json!({"object":object, "spans":encode(spans.as_flattened()), "ids":encode(&ids)}))
}

// Scan the snapshot in physical order once for selected fields. Sorting must
// never turn a scattered result into one storage request per member.
fn project(
    plan: &json_preflight::TransformPlan,
    spans: &[[u32; 3]],
    ids: &[u32],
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
        let selected: u64 = ids
            .iter()
            .map(|&id| {
                let [start, _, end] = spans[id as usize];
                u64::from(end - start)
            })
            .sum();
        if selected > LIMIT as u64 {
            return Ok(None);
        }
    }
    let mut ranges = vec![None; spans.len()];
    for &id in ids {
        ranges[id as usize] = Some((0u32, 0u32));
    }
    let mut data = Vec::new();
    let mut base = open.len();
    let mut i = 0;
    for part in 0..parts {
        if ids.is_empty() {
            break;
        }
        let page = read(part)?;
        let end = base + page.len();
        while i < spans.len() && (spans[i][0] as usize) < end {
            if ranges[i].is_some() {
                let [start, _, stop] = spans[i].map(|x| x as usize);
                if start < base || stop > end {
                    return Ok(None);
                }
                let from = data.len();
                if !plan.apply(&page[start - base..stop - base], i, spans.len(), &mut data)
                    || data.len() + ids.len() + 2 > LIMIT
                {
                    return Ok(None);
                }
                ranges[i] = Some((from as u32, data.len() as u32));
            }
            i += 1;
        }
        base = end + 1;
    }
    let mut out = Vec::with_capacity(data.len() + ids.len() + 2);
    out.extend_from_slice(open.as_bytes());
    for (n, &id) in ids.iter().enumerate() {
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
