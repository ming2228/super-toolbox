// Keep the same extraction rules as shared/batchDownload.ts.
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

// ECMAScript whitespace includes BOM and excludes U+0085. Restrict the
// case-insensitive protocol to ASCII, while allowing Unicode paths.
static JSON_URL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^(?i-u:https?)://[^\x09-\x0d\p{Z}\u{feff}"<>\\]+$"#).unwrap());
static TEXT_URL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i-u:https?)://[^\x09-\x0d\p{Z}\u{feff},"<>\\{}]+"#).unwrap());
static JSON_STRING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#""(?:[^"\\]|\\.)*""#).unwrap());

fn add(urls: &mut Vec<String>, candidate: &str) {
    if let Ok(url) = reqwest::Url::parse(candidate) {
        if matches!(url.scheme(), "http" | "https") && url.has_host() {
            urls.push(candidate.to_owned());
        }
    }
}

// Object.entries enumerates array-index keys first, then other keys in insertion order.
fn index_key(key: &str) -> u32 {
    if key.starts_with('0') && key.len() > 1 || key.starts_with('+') {
        return u32::MAX;
    }
    key.parse().unwrap_or(u32::MAX)
}

pub(super) fn extract(input: String) -> Result<Vec<String>, String> {
    let mut urls = Vec::new();
    let mut pending = vec![(Value::String(input), false)];
    while let Some((value, from_json)) = pending.pop() {
        match value {
            Value::String(s) => {
                let text = s.trim_matches(|c: char| {
                    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
                });
                if text.starts_with(['[', '{', '"']) {
                    if let Ok(parsed) = serde_json::from_str(text) {
                        pending.push((parsed, true));
                        continue;
                    }
                    // RawValue validates without building a recursive Value. For very
                    // deep JSON, visit string keys and values in source order.
                    if serde_json::from_str::<&serde_json::value::RawValue>(text).is_ok() {
                        let start = pending.len();
                        for token in JSON_STRING.find_iter(text) {
                            if let Ok(value) = serde_json::from_str::<String>(token.as_str()) {
                                pending.push((Value::String(value), true));
                            }
                        }
                        pending[start..].reverse();
                        continue;
                    }
                }
                let text = text.replace("\\/", "/");
                if from_json && JSON_URL.is_match(&text) {
                    add(&mut urls, &text);
                } else {
                    for m in TEXT_URL.find_iter(&text) {
                        let candidate = if text[..m.start()].ends_with('\'') {
                            m.as_str().strip_suffix('\'').unwrap_or(m.as_str())
                        } else {
                            m.as_str()
                        };
                        add(&mut urls, candidate);
                        if urls.len() > 5000 {
                            break;
                        }
                    }
                }
            }
            Value::Array(items) => pending.extend(items.into_iter().rev().map(|v| (v, true))),
            Value::Object(map) => {
                let mut entries: Vec<_> = map.into_iter().collect();
                entries.sort_by_key(|(key, _)| index_key(key));
                for (key, item) in entries.into_iter().rev() {
                    pending.push((item, true));
                    pending.push((Value::String(key), true));
                }
            }
            _ => {}
        }
        if urls.len() > 5000 {
            break;
        }
    }
    if urls.is_empty() || urls.len() > 5000 {
        return Err("每批需要 1 至 5000 个有效链接".into());
    }
    Ok(urls)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn plain_text_quotes_duplicates_and_validation() {
        let input = r#"'https://example.com/O'Brien.pdf', 'http://[::1]:8080/a?items[0]=a'
            https:\/\/EXAMPLE.com/a,ftp://example.com, https://, http://[::invalid], http://bad:70000, https://EXAMPLE.com/a"#;
        assert_eq!(
            extract(input.into()).unwrap(),
            [
                "https://example.com/O'Brien.pdf",
                "http://[::1]:8080/a?items[0]=a",
                "https://EXAMPLE.com/a",
                "https://EXAMPLE.com/a"
            ]
        );
        assert!(extract("https://, http://, ftp://example.com".into()).is_err());
    }

    #[test]
    fn nested_json_visits_keys_before_values_and_preserves_commas() {
        let url = "https://example.com/merge?urls=https://a.example/a,https://b.example/b";
        let input = json!({"https://example.com/key":[url,{"embedded":json!({"x":"http://example.com/b"}).to_string()},null],
            "10":"https://example.com/ten","2":"https://example.com/two"});
        let encoded = json!(input.to_string()).to_string();
        assert_eq!(
            extract(encoded).unwrap(),
            [
                "https://example.com/two",
                "https://example.com/ten",
                "https://example.com/key",
                url,
                "http://example.com/b"
            ]
        );
    }

    #[test]
    fn malformed_json_and_deep_structures() {
        assert_eq!(
            extract(r#"{"a:"https://example.com/a", "b": "http://example.com/b"}"#.into()).unwrap(),
            ["https://example.com/a", "http://example.com/b"]
        );
        let nested = format!(
            "{}\"https://example.com/deep?a=1,2\"{}",
            "[".repeat(500),
            "]".repeat(500)
        );
        assert_eq!(extract(nested).unwrap(), ["https://example.com/deep?a=1,2"]);
    }

    #[test]
    fn batch_limit_counts_only_valid_links() {
        assert_eq!(
            extract("https://example.com,https://,".repeat(5000))
                .unwrap()
                .len(),
            5000
        );
        assert!(extract("https://example.com,".repeat(5001)).is_err());
    }
}
