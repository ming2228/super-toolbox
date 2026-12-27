//! MCP exports never execute SQL or write to caller-specified paths.
use super::{
    export::processing::literal,
    export_writer::{encode_typed, Format, Writer},
};
use crate::http::mcp_runtime;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    io::{Read, Seek},
    sync::Mutex,
    time::{Duration, Instant},
};

const CHUNK: usize = 36 * 1024;
const MAX: usize = 32 * 1024 * 1024;
struct Part {
    owner: String,
    id: String,
    created: Instant,
    bytes: Vec<u8>,
}
static FILES: Mutex<VecDeque<Part>> = Mutex::new(VecDeque::new());

fn chunk(part: &Part, offset: usize) -> Result<Value, String> {
    if offset >= part.bytes.len() {
        return Err("读取位置越界".into());
    }
    let end = (offset + CHUNK).min(part.bytes.len());
    let mut result = json!({"base64":STANDARD.encode(&part.bytes[offset..end]),"offset":offset,"size":part.bytes.len()});
    if end < part.bytes.len() {
        result["fileId"] = json!(part.id);
        result["nextOffset"] = json!(end);
    }
    Ok(result)
}

fn deliver(owner: String, bytes: Vec<u8>, text: bool) -> Result<Value, String> {
    if bytes.len() > MAX {
        return Err("结果超过 32 MiB，请缩小查询或脚本结果".into());
    }
    if text && bytes.len() <= CHUNK {
        return Ok(json!({"text":String::from_utf8(bytes).map_err(|e|e.to_string())?}));
    }
    let part = Part {
        owner,
        id: uuid::Uuid::new_v4().simple().to_string(),
        created: Instant::now(),
        bytes,
    };
    let first = chunk(&part, 0)?;
    if first.get("nextOffset").is_some() {
        let mut files = FILES.lock().unwrap();
        while files.len() >= 32
            || files.iter().map(|f| f.bytes.len()).sum::<usize>() + part.bytes.len() > MAX * 2
        {
            files.pop_front();
        }
        files.push_back(part);
    }
    Ok(first)
}

pub(in crate::http) async fn execute(account: &str, input: Value) -> Value {
    match process(account, input).await {
        Ok(data) => {
            json!({"content":[{"type":"text","text":data.to_string()}],"structuredContent":data})
        }
        Err(e) => {
            json!({"isError":true,"content":[{"type":"text","text":e.chars().take(1500).collect::<String>()}]})
        }
    }
}

async fn process(account: &str, mut input: Value) -> Result<Value, String> {
    let name = input["name"].as_str().ok_or("缺少操作")?.to_owned();
    let family = name.split('_').next().ok_or("缺少操作类型")?;
    let owner = json!([account, input["owner"], family]).to_string();
    if name == "redis_scan_store" {
        let text = input["text"].as_str().ok_or("缺少扫描结果")?;
        let mut result = deliver(owner, text.as_bytes().to_vec(), false)?;
        result["readTool"] = json!("redis_scan_read");
        return Ok(result);
    }
    if name.ends_with("_read") {
        let files = FILES.lock().unwrap();
        let file = files
            .iter()
            .find(|f| {
                f.owner == owner
                    && input["fileId"] == f.id
                    && f.created.elapsed() < Duration::from_secs(600)
            })
            .ok_or("结果已过期或不可访问")?;
        return chunk(file, input["offset"].as_u64().ok_or("缺少偏移量")? as usize);
    }
    if name == "json_script_run" {
        let mut output = mcp_runtime::run(
            json!({"language":input["language"],"code":input["code"],"source":input["source"]}),
        )
        .await?;
        let mut result = deliver(
            owner,
            output["result"]
                .as_str()
                .ok_or("脚本结果无效")?
                .as_bytes()
                .to_vec(),
            true,
        )?;
        result["logs"] = output["logs"].take();
        return Ok(result);
    }
    if name != "mysql_export_results" {
        return Err("无效操作".into());
    }
    let plan = input["plan"].take();
    let fields = plan["fields"].as_array().ok_or("缺少字段")?;
    let columns = plan["columns"]
        .as_array()
        .ok_or("缺少导出配置")?
        .iter()
        .filter(|c| c["selected"] == true)
        .collect::<Vec<_>>();
    let names = columns
        .iter()
        .map(|c| c["alias"].as_str().unwrap_or_default().to_owned())
        .collect::<Vec<_>>();
    let mut rows = input["rows"].take();
    let rows = rows.as_array_mut().ok_or("结果集无效")?;
    let count = rows.len();
    for row in rows.iter_mut() {
        for cell in row.as_array_mut().ok_or("无效行")? {
            if let Some(b64) = cell["$binary"].as_str() {
                use std::fmt::Write;
                let mut hex = String::from("0x");
                for b in STANDARD.decode(b64).map_err(|e| e.to_string())? {
                    write!(hex, "{b:02X}").unwrap();
                }
                *cell = Value::String(hex);
            }
        }
    }
    let mut stats = json!({"format":input["format"],"columns":names,"inputRows":count,"filterErrors":0,"transformErrors":0});
    let mut values: Vec<Vec<String>> = if input["scripted"] == true {
        let mut out = mcp_runtime::run(json!({"plan":plan,"rows":rows,"offset":0})).await?;
        stats["filterErrors"] = out["filterErrors"].take();
        stats["transformErrors"] = out["transformErrors"].take();
        serde_json::from_value(out["rows"].take()).map_err(|e| e.to_string())?
    } else {
        rows.iter()
            .map(|row| {
                columns
                    .iter()
                    .map(|c| {
                        let i = c["index"].as_u64().unwrap() as usize;
                        literal(
                            row[i].as_str(),
                            fields[i]["type"].as_str().unwrap_or("unknown"),
                        )
                    })
                    .collect()
            })
            .collect()
    };
    stats["filteredRows"] = json!(count.saturating_sub(values.len()));
    if let Some(limit) = input["limit"].as_u64() {
        values.truncate(limit as usize);
    }
    stats["rowCount"] = json!(values.len());
    let format = match input["format"].as_str() {
        Some("json") => Format::Json,
        Some("csv") => Format::Csv,
        Some("xlsx") => Format::Xlsx,
        _ => return Err("无效格式".into()),
    };
    let bytes = tokio::task::spawn_blocking(move || {
        let mut writer = Writer::new(
            tempfile::tempfile().map_err(|e| e.to_string())?,
            format,
            names.clone(),
        )?;
        let len = values.len();
        writer.append(&encode_typed(format, &names, 0, values)?, len)?;
        let mut file = writer.finish()?;
        file.rewind().map_err(|e| e.to_string())?;
        let mut bytes = Vec::new();
        file.take(MAX as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        Ok::<_, String>(bytes)
    })
    .await
    .map_err(|e| e.to_string())??;
    let payload = deliver(owner, bytes, format == Format::Json)?;
    stats
        .as_object_mut()
        .unwrap()
        .extend(payload.as_object().unwrap().clone());
    Ok(stats)
}
