use rquickjs::Object;

pub(super) fn attach(host: &Object<'_>, raw: &str) -> rquickjs::Result<()> {
    host.set("canParseNative", safe_numbers(raw.as_bytes()))
}

// The host serializes valid JSON. Ignore quoted strings (including embedded
// scripts and variable values), and let the precision parser handle anything
// but small integers. Fifteen digits always fit inside JS's safe range.
fn safe_numbers(bytes: &[u8]) -> bool {
    let mut quoted = false;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => quoted = !quoted,
            b'\\' if quoted => i += 1,
            b'0'..=b'9' if !quoted => {
                let start = i;
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                if i - start > 15 || matches!(bytes.get(i), Some(b'.' | b'e' | b'E')) {
                    return false;
                }
                continue;
            }
            _ => {}
        }
        i += 1;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::super::{execute_script, Files};
    use super::safe_numbers;
    use serde_json::json;

    #[test]
    fn checks_tokens_outside_escaped_strings() {
        assert!(safe_numbers(
            br#"{"n":-999999999999999,"v":["\"1e5", "9007199254740993", "x\\", 0]}"#
        ));
        for text in [
            r#"{"key":"\"","n":9007199254740993}"#,
            r#"["x\\",-9007199254740993]"#,
            "1e-100",
            "-1E+20",
            "[0.123456789012345678901]",
        ] {
            assert!(!safe_numbers(text.as_bytes()), "{text}");
        }
    }

    #[tokio::test]
    async fn job_parsing_preserves_script_precision_and_mock_expansion() {
        let mut job = json!({
            "input":{
                "bodyMode":"raw",
                "bodyText":"@integer(42,42)",
                "preScript":r#"
                    const value = JSON.parse(
                        '{"n":1,"n":9007199254740993,"zero":-0,"d":0.123456789012345678901}',
                        (k,v) => k === "n" ? v + 1n : v
                    );
                    console.log(typeof pm.environment.get("seed"), pm.request.body.raw, value.n, Object.is(value.zero, -0),
                        value.d instanceof Decimal, JSON.stringify(value.d));
                "#
            },
            "data":{"vars":{},"setupOnly":true,"runtimeVars":{},"jsonKeys":[]}
        });
        for n in [42_i64, 9007199254740993] {
            job["data"]["runtimeVars"]["seed"] = json!(n);
            let raw = job.to_string();
            assert_eq!(safe_numbers(raw.as_bytes()), n == 42);
            let (_keep, rx) = tokio::sync::oneshot::channel();
            let result = execute_script(raw, Files::new(), reqwest::Client::new(), rx, false)
                .await
                .unwrap();
            assert_eq!(
                result["result"]["logs"],
                json!([format!(
                    "{} 42 9007199254740994 true true 0.123456789012345678901",
                    if n == 42 { "number" } else { "bigint" }
                )])
            );
        }
    }
}
