use serde_json::{json, Value};

pub(super) fn request(input: &Value, id: &str) -> Result<Option<Value>, String> {
    let mut body = json!({"max_tokens":4096, "stream":false});
    let content = match input["action"].as_str() {
        Some("load") => return Ok(None),
        Some("translate") if id != "ocr" => {
            body["temperature"] = json!(0.7);
            body["top_k"] = json!(20);
            body["top_p"] = json!(0.6);
            body["repeat_penalty"] = json!(1.05);
            Value::String(translation(input)?)
        }
        Some("ocr") if id == "ocr" => {
            let prompt = match input["mode"].as_str().unwrap_or("text") {
                "text" => "OCR:",
                "table" => "Table Recognition:",
                "formula" => "Formula Recognition:",
                "chart" => "Chart Recognition:",
                "seal" => "Seal Recognition:",
                "spotting" => "Spotting:",
                _ => return Err("不支持的识别模式".into()),
            };
            let image = field(input, "image");
            // Never forward a URL or path that could cause llama-server to fetch remote data.
            let (header, data) = image.split_once(',').ok_or("需要图片数据")?;
            if !matches!(
                header,
                "data:image/png;base64" | "data:image/jpeg;base64" | "data:image/webp;base64"
            ) || data.is_empty()
                || data.len() > 32 * 1024 * 1024
            {
                return Err("需要不超过 24 MiB 的 PNG、JPEG 或 WebP 图片".into());
            }
            body["temperature"] = json!(0);
            json!([
                {"type":"image_url","image_url":{"url":image}},
                {"type":"text","text":prompt}
            ])
        }
        _ => return Err("模型和任务不匹配".into()),
    };
    body["messages"] = json!([{"role":"user","content":content}]);
    Ok(Some(body))
}

fn field<'a>(input: &'a Value, key: &str) -> &'a str {
    input[key].as_str().unwrap_or_default().trim()
}

fn translation(input: &Value) -> Result<String, String> {
    let text = field(input, "text");
    let target = field(input, "target");
    let source = field(input, "source");
    let context = field(input, "context");
    let terms = field(input, "terms");
    if text.is_empty() || target.is_empty() {
        return Err("请填写原文并选择目标语言".into());
    }
    if text.chars().count() > 6000 || context.chars().count() > 1000 || terms.chars().count() > 1000
    {
        return Err("原文最多 6000 字，上下文和术语分别最多 1000 字".into());
    }
    let mut prompt = String::new();
    if !context.is_empty() {
        prompt.push_str(context);
        prompt.push_str("\n请参考上文，不要翻译上文。\n\n");
    }
    if !terms.is_empty() {
        prompt.push_str("参考下面的翻译：\n");
        for line in terms.lines().map(str::trim).filter(|s| !s.is_empty()) {
            let (from, to) = line
                .split_once('=')
                .map(|(a, b)| (a.trim(), b.trim()))
                .filter(|(a, b)| !a.is_empty() && !b.is_empty())
                .ok_or("术语请按每行“原文=译文”填写")?;
            prompt.push_str(&format!("{from} 翻译成 {to}\n"));
        }
        prompt.push('\n');
    }
    let language = match source {
        "" | "auto" | "自动" | "自动检测" => "",
        other => other,
    };
    prompt.push_str(&format!(
        "将以下{language}文本翻译为{target}，仅输出译文，不要额外解释：\n\n{text}"
    ));
    Ok(prompt)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn translation_includes_guidance_before_the_original() {
        let prompt = translation(&json!({"source":"英语","target":"中文","text":"bank",
            "terms":"bank = 河岸\n\nwater=水","context":"river"}))
        .unwrap();
        assert!(prompt.starts_with("river"));
        assert!(prompt.contains("bank 翻译成 河岸\nwater 翻译成 水"));
        assert!(prompt.contains("英语文本翻译为中文"));
        assert!(prompt.ends_with("\n\nbank"));
        assert!(translation(&json!({"target":"中文","text":"bank","terms":"bank="})).is_err());
    }

    #[test]
    fn ocr_uses_inline_images_only() {
        let mut input = json!({"action":"ocr","image":"http://localhost/foo","mode":"table"});
        assert!(request(&input, "ocr").is_err());
        input["image"] = json!("data:image/png;base64,AA==");
        let body = request(&input, "ocr").unwrap().unwrap();
        let content = &body["messages"][0]["content"];
        assert_eq!(content[0]["image_url"]["url"], input["image"]);
        assert_eq!(content[1]["text"], "Table Recognition:");
        assert!(request(&input, "hy7").is_err());
    }
}
