//! macOS only. Loaded by the private script worker, never by the HTTP
//! process. The parent enforces the process deadline and output bounds.
use serde_json::Value;

const BUNDLE: &str = include_str!(concat!(env!("OUT_DIR"), "/lua.js"));

pub(super) fn execute(code: &str, source: &str) -> Result<Value, String> {
    if code.encode_utf16().count() > 256 * 1024 || source.encode_utf16().count() > 16 * 1024 * 1024
    {
        return Err("源数据最多 16M 字符，脚本最多 256K 字符".into());
    }
    // The JSC bridge binds both inputs as strings. No user text is
    // interpolated into the evaluated program or parsed as Rust floats.
    let output = super::wasi::evaluate_then(BUNDLE, "globalThis.luaReply", code, source)?;
    let response: Value = serde_json::from_str(&output).map_err(|_| "脚本执行器返回无效数据")?;
    if let Some(error) = response["error"].as_str() {
        return Err(error.to_owned());
    }
    if !response["result"].is_string() || !response["logs"].is_array() {
        return Err("脚本执行器返回无效数据".into());
    }
    Ok(response)
}

#[cfg(test)]
pub(super) async fn check_worker() {
    use super::run;
    use serde_json::json;

    let value = run(json!({
        "language":"lua",
        "source":r#"{"id":9007199254740993,"label":"中文😀"}"#,
        "code":r#"
                assert(not os and not io and not package and not require and not debug)
                assert(not load and not _G and not js and not calculate and not floatText)
                print(data.label, data.id)
                return {data.id+1, decimal("0.1"):plus("0.2"), null, array{}}
            "#
    }))
    .await
    .unwrap();
    assert_eq!(value["result"], "[9007199254740994,0.3,null,[]]");
    assert_eq!(value["logs"], json!(["中文😀 9007199254740993"]));

    let message = run(json!({
        "language":"lua","source":"null","code":"local x = 1\nerror('bad')"
    }))
    .await
    .unwrap_err();
    assert!(message.contains("第 2 行 bad"), "{message}");
}
