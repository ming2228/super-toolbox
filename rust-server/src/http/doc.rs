use axum::{
    extract::{FromRequest, Multipart, Request},
    response::{IntoResponse, Response},
};
use serde_json::json;
use std::io::{Cursor, Read};
type Res<T> = Result<T, String>;
fn u16_at(d: &[u8], i: usize) -> Res<usize> {
    Ok(u16::from_le_bytes(
        d.get(i..i + 2)
            .ok_or("Word 数据不完整")?
            .try_into()
            .unwrap(),
    ) as usize)
}
fn u32_at(d: &[u8], i: usize) -> Res<usize> {
    Ok(u32::from_le_bytes(
        d.get(i..i + 4)
            .ok_or("Word 数据不完整")?
            .try_into()
            .unwrap(),
    ) as usize)
}
fn parse(doc: &[u8], table: &[u8]) -> Res<String> {
    let body = u32_at(doc, 0x4c)?;
    let header = body + u32_at(doc, 0x50)?;
    let end = header + u32_at(doc, 0x54)?;
    if end > 8 * 1024 * 1024 {
        return Err("文档过大".into());
    }
    let mut i = u32_at(doc, 0x1a2)?;
    while table.get(i) == Some(&1) {
        i += 3 + u16_at(table, i + 1)?
    }
    if table.get(i) != Some(&2) {
        return Err("无效 Word 文本表".into());
    }
    let size = u32_at(table, i + 1)?;
    i += 5;
    if size < 4 || !(size - 4).is_multiple_of(12) || i + size > table.len() {
        return Err("无效 Word 文本长度".into());
    }
    let n = (size - 4) / 12;
    let mut units = Vec::new();
    for j in 0..n {
        let start = u32_at(table, i + 4 * j)?;
        let stop = u32_at(table, i + 4 * j + 4)?.min(end);
        if start != units.len() || stop < start {
            return Err("文本位置错误".into());
        }
        let count = stop - start;
        let pos = u32_at(table, i + 4 * (n + 1) + 8 * j + 2)?;
        if pos & 0x40000000 != 0 {
            let off = (pos & 0x3fffffff) / 2;
            let bytes = doc.get(off..off + count).ok_or("文本越界")?;
            units.extend(encoding_rs::WINDOWS_1252.decode(bytes).0.encode_utf16());
        } else {
            let bytes = doc.get(pos..pos + count * 2).ok_or("文本越界")?;
            units.extend(
                bytes
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|b| u16::from_le_bytes([b[0], b[1]])),
            );
        }
        if stop == end {
            break;
        }
    }
    if units.len() != end {
        return Err("文本不完整".into());
    }
    let mut parts = vec![];
    for region in [&units[header..], &units[..body]] {
        let mut text = String::new();
        let mut field = 0usize;
        for ch in String::from_utf16_lossy(region).chars() {
            match ch as u32 {
                19 => field += 1,
                20 | 21 => field = field.saturating_sub(1),
                _ if field != 0 => {}
                7 | 9 => text.push('\t'),
                10..=13 => text.push('\n'),
                _ if !ch.is_control() => text.push(ch),
                _ => {}
            }
        }
        for p in text.split("\n\n").map(str::trim).filter(|p| !p.is_empty()) {
            let safe = p
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;")
                .replace('"', "&quot;")
                .replace(char::from(39), "&#39;")
                .replace('\n', "<br/>");
            parts.push(format!("<p>{safe}</p>"))
        }
    }
    Ok(if parts.is_empty() {
        "<p></p>".into()
    } else {
        parts.join("\n")
    })
}
fn convert(bytes: &[u8]) -> Res<String> {
    // Some macOS Word exports reserve a single unused, zero-filled MiniFAT.
    // Treat it as empty only after normal validation fails. Never change source bytes.
    let mut fixed;
    let mut file = match cfb::CompoundFile::open(Cursor::new(bytes)) {
        Ok(file) => file,
        Err(_) if u16_at(bytes, 30)? == 9 && u32_at(bytes, 64)? == 1 => {
            let index = u32_at(bytes, 60)?;
            if index >= bytes.len() / 512 {
                return Err("无效 Word 扇区".into());
            }
            let start = (index + 1) * 512;
            if !bytes
                .get(start..start + 512)
                .is_some_and(|s| s.iter().all(|b| *b == 0))
            {
                return Err("无法打开 Word 文件".into());
            }
            fixed = bytes.to_vec();
            fixed[start..start + 512].fill(0xff);
            cfb::CompoundFile::open(Cursor::new(fixed.as_slice()))
                .map_err(|_| "无法打开 Word 文件")?
        }
        Err(_) => return Err("无法打开 Word 文件".into()),
    };
    let mut read = |key: &str| -> Res<Vec<u8>> {
        let mut buf = vec![];
        file.open_stream(key)
            .map_err(|_| "缺少 Word 数据流")?
            .take(32 * 1024 * 1024)
            .read_to_end(&mut buf)
            .map_err(|e| e.to_string())?;
        Ok(buf)
    };
    let doc = read("WordDocument")?;
    let flags = u16_at(&doc, 10)?;
    if flags & 0x100 != 0 || u16_at(&doc, 0)? != 0xa5ec {
        return Err("文档已加密或格式不支持".into());
    }
    parse(
        &doc,
        &read(if flags & 0x200 == 0 {
            "0Table"
        } else {
            "1Table"
        })?,
    )
}
pub(super) async fn handle(req: Request) -> Res<Response> {
    let mut form = Multipart::from_request(req, &())
        .await
        .map_err(|e| e.to_string())?;
    let part = form
        .next_field()
        .await
        .map_err(|e| e.to_string())?
        .ok_or("请选择 .doc 文件")?;
    let name = part.file_name().unwrap_or("").to_owned();
    if !name.to_ascii_lowercase().ends_with(".doc") {
        return Err("请选择 .doc 文件".into());
    }
    let data = part.bytes().await.map_err(|e| e.to_string())?;
    let html = tokio::task::spawn_blocking(move || convert(&data))
        .await
        .map_err(|e| e.to_string())??;
    Ok(crate::ok(json!({"html":html,"filename":name})).into_response())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn document() {
        let mut d = vec![0; 512];
        d[0x4c] = 4;
        d[0x54] = 1;
        for c in "<中&>头".encode_utf16() {
            d.extend(c.to_le_bytes())
        }
        let mut t = vec![2, 16, 0, 0, 0];
        t.extend([0; 16]);
        t[9] = 5;
        t[16] = 2;
        assert_eq!(parse(&d, &t).unwrap(), "<p>头</p>\n<p>&lt;中&amp;&gt;</p>");
        assert!(parse(&d, &t[..18]).is_err());
    }
}
