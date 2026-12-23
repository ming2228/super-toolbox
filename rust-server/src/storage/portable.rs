use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::io::{Cursor, Read, Write};
use zip::{write::SimpleFileOptions, AesMode, ZipArchive, ZipWriter};

type Error = Box<dyn std::error::Error>;
const LIMIT: u64 = 32 * 1024 * 1024;
pub fn archive(write: bool, data: &str, password: &str) -> Result<Value, Error> {
    if write {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        for file in serde_json::from_str::<Vec<Value>>(data)? {
            let name = file["name"].as_str().ok_or("缺少文件名")?;
            if name.starts_with(['/', '\\']) || name.split(['/', '\\']).any(|part| part == "..") {
                return Err("非法文件名".into());
            }
            let mut options = SimpleFileOptions::default();
            if !password.is_empty() {
                options = options.with_aes_encryption(AesMode::Aes256, password);
            }
            zip.start_file(name, options)?;
            zip.write_all(file["text"].as_str().ok_or("缺少内容")?.as_bytes())?;
        }
        return Ok(json!(STANDARD.encode(zip.finish()?.into_inner())));
    }
    let bytes = STANDARD.decode(data)?;
    if password.is_empty() && !bytes.starts_with(b"PK") {
        return Ok(json!([{"filename":"import.json","text":String::from_utf8(bytes)?}]));
    }
    let mut archive = ZipArchive::new(Cursor::new(bytes))?;
    if archive.len() > 4096 {
        return Err("文件数量过多".into());
    }
    let mut files = Vec::new();
    let mut left = LIMIT;
    for index in 0..archive.len() {
        let file = archive.by_index_decrypt(index, password.as_bytes())?;
        if file.is_dir() {
            continue;
        }
        let filename = file.name().to_string();
        let mut text = String::new();
        file.take(left + 1).read_to_string(&mut text)?;
        left = left
            .checked_sub(text.len() as u64)
            .ok_or("解压内容超过 32 MiB")?;
        files.push(json!({"filename":filename,"text":text}));
    }
    Ok(json!(files))
}

pub async fn swagger(url: String, auth: String) -> Result<Value, String> {
    let mut req = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?
        .get(url)
        .header("accept", "application/json");
    if !auth.is_empty() {
        req = req.header("authorization", auth);
    }
    let mut res = req.send().await.map_err(|e| e.to_string())?;
    let mut bytes = vec![];
    while let Some(chunk) = res.chunk().await.map_err(|e| e.to_string())? {
        if bytes.len() + chunk.len() > LIMIT as usize {
            return Err("Swagger 文档过大".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(json!({"status":res.status().as_u16(),"body":String::from_utf8_lossy(&bytes)}))
}
