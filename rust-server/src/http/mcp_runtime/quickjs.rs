use rquickjs::{
    context::EvalOptions, Array, CatchResultExt, CaughtError, Context, Function, Runtime,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    env,
    io::{self, Read, Write},
    time::{Duration, Instant},
};
use tokio::process::Command;

const BUNDLE: &str = include_str!(concat!(env!("OUT_DIR"), "/mcp-quickjs.js"));
const ARG: &str = "--super-toolbox-mcp-quickjs";
const MARKER: &str = "SUPER_TOOLBOX_MCP_QUICKJS_WORKER";
const INVALID: &str = "源数据最多 16M 字符，脚本最多 256K 字符";

pub(super) fn command() -> Result<Command, String> {
    let mut command = Command::new(env::current_exe().map_err(|e| e.to_string())?);
    command.env_clear().env(MARKER, "1");
    #[cfg(not(test))]
    command.arg(ARG);
    #[cfg(test)]
    command.args([
        "--exact",
        "http::mcp_runtime::quickjs::tests::worker_entry",
        "--ignored",
        "--nocapture",
        "--quiet",
    ]);
    Ok(command)
}

/// Must run before server or desktop initialization, including single-instance dispatch.
pub fn run_script_worker_if_requested() {
    let mut args = env::args_os().skip(1);
    if args.next().as_deref() == Some(std::ffi::OsStr::new(ARG))
        && args.next().is_none()
        && env::var_os(MARKER).as_deref() == Some(std::ffi::OsStr::new("1"))
    {
        worker();
    }
}

fn worker() -> ! {
    let mut bytes = Vec::new();
    let response = io::stdin()
        .lock()
        .take(super::LIMIT as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())
        .and_then(|n| {
            if n > super::LIMIT {
                return Err("脚本请求超过 64 MiB".into());
            }
            let mut out = io::stdout().lock();
            out.write_all(b"ready\n")
                .and_then(|_| out.flush())
                .map_err(|e| e.to_string())?;
            drop(out);
            let request: Script = serde_json::from_slice(&bytes).map_err(|_| INVALID.to_owned())?;
            drop(bytes);
            execute(request)
        })
        .unwrap_or_else(|error| json!({"error":error}));
    let mut out = io::stdout().lock();
    let ok = serde_json::to_writer(&mut out, &response).is_ok() && out.flush().is_ok();
    std::process::exit(if ok { 0 } else { 1 });
}

#[derive(Deserialize)]
struct Script {
    #[serde(default)]
    language: String,
    code: String,
    source: String,
}

fn script_error(error: CaughtError<'_>, lines: usize, map: &Value) -> String {
    let mut prefix = String::new();
    let message = match error {
        CaughtError::Exception(exception) => {
            if let Some(line) = exception.stack().and_then(|stack| {
                stack
                    .split_once("transform.js:")?
                    .1
                    .split_once(':')
                    .and_then(|(l, c)| {
                        let n = l.parse::<usize>().ok()?;
                        let column = c
                            .split(|v: char| !v.is_ascii_digit())
                            .next()?
                            .parse::<u64>()
                            .unwrap_or(1)
                            .saturating_sub(1);
                        let original = map[n.saturating_sub(1)]
                            .as_array()
                            .and_then(|rows| {
                                rows.iter()
                                    .rev()
                                    .find(|pair| pair[0].as_u64().is_some_and(|p| p <= column))
                            })
                            .and_then(|pair| pair[1].as_u64());
                        Some(original.map_or(n, |v| v as usize))
                    })
            }) {
                prefix = format!("第 {} 行 ", line.saturating_sub(1).clamp(1, lines));
            }
            exception.message().unwrap_or_else(|| "脚本执行失败".into())
        }
        _ => error.to_string(),
    };
    prefix + &message.chars().take(2000).collect::<String>()
}

fn execute(request: Script) -> Result<Value, String> {
    let Script {
        code,
        source,
        language,
    } = request;
    if code.encode_utf16().count() > 256 * 1024 || source.encode_utf16().count() > 16 * 1024 * 1024
    {
        return Err(INVALID.into());
    }
    // Validate without rounding or materializing the user's numeric tokens.
    serde_json::from_str::<&serde_json::value::RawValue>(&source).map_err(|e| e.to_string())?;
    match language.as_str() {
        #[cfg(target_os = "macos")]
        "lua" => return super::lua::execute(&code, &source),
        "python" | "php" | "ruby" => return super::wasi::execute(&language, &code, &source),
        "javascript" | "typescript" => {}
        _ => return Err("不支持的脚本语言".into()),
    }
    let (program, source_map) = if language == "typescript" {
        let compiler = include_str!(concat!(env!("OUT_DIR"), "/typescript.js"));
        let raw = super::wasi::evaluate_then(compiler, "compileTransform(luaCode)", &code, "")?;
        let mut out: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        if let Some(message) = out["error"].as_str() {
            return Err(message.into());
        }
        (
            out["js"].as_str().ok_or("TypeScript 编译失败")?.to_owned(),
            out["lines"].take(),
        )
    } else {
        (
            format!("(function transform(data) {{\n{code}\n}})"),
            Value::Null,
        )
    };
    let runtime = Runtime::new().map_err(|e| e.to_string())?;
    runtime.set_memory_limit(64 * 1024 * 1024);
    runtime.set_max_stack_size(512 * 1024);
    let context = Context::full(&runtime).map_err(|e| e.to_string())?;
    let end = Instant::now() + Duration::from_secs(2);
    runtime.set_interrupt_handler(Some(Box::new(move || Instant::now() >= end)));
    let (text, logs) = context.with(|ctx| {
        let run = || -> rquickjs::Result<(String, Vec<String>)> {
            let runner: Function = ctx.eval(BUNDLE)?;
            let mut options = EvalOptions::default();
            options.filename = Some("transform.js".into());
            let transform: Function = ctx.eval_with_options(program, options)?;
            let output: Array = runner.call((transform, source))?;
            Ok((output.get(0)?, output.get(1)?))
        };
        let result = run().catch(&ctx);
        if Instant::now() >= end {
            return Err("脚本运行超时（2 秒）".to_owned());
        }
        result.map_err(|error| script_error(error, code.split('\n').count(), &source_map))
    })?;
    serde_json::from_str::<&serde_json::value::RawValue>(&text).map_err(|e| e.to_string())?;
    Ok(json!({"result":text,"logs":logs}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "private subprocess entry point for the libtest executable"]
    fn worker_entry() {
        if env::var_os(MARKER).is_some() {
            worker();
        }
    }

    #[test]
    fn precision_and_private_bindings() {
        let result = execute(Script {
            language: "javascript".into(),
            source: r#"{"n":9007199254740993,"v":1e-400}"#.into(),
            code: r#"
                console.warn(typeof host, typeof process, typeof require, typeof source);
                JSON = null;
                return {...data, sum:decimal("0.1").plus("0.2"), year:dayjs("2024-02-29").year()};
            "#
            .into(),
        })
        .unwrap();
        assert_eq!(
            result["logs"],
            json!(["[warn] undefined undefined undefined undefined"])
        );
        assert_eq!(
            result["result"],
            r#"{"n":9007199254740993,"v":1e-400,"sum":0.3,"year":2024}"#
        );
    }

    #[test]
    fn truncated_unicode_log_keeps_the_result() {
        let result = execute(Script {
            language: "javascript".into(),
            code: "console.log('x'.repeat(999)+'😀');return data".into(),
            source: "42".into(),
        })
        .unwrap();
        assert_eq!(result["result"], "42");
        assert_eq!(result["logs"][0], format!("{}�", "x".repeat(999)));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn typescript_tracks_original_line() {
        let result = execute(Script {
            language: "typescript".into(),
            source: "null".into(),
            code: "type T = number;\nconst v:T=1;\nthrow Error('bad')".into(),
        });
        assert_eq!(result.unwrap_err(), "第 3 行 bad");
    }

    #[test]
    fn synchronous_contract_and_line_numbers() {
        for (code, expected) in [
            ("return Promise.resolve(data)", "不支持 Promise"),
            ("return undefined", "请用 return"),
            ("const n=1;\nthrow Error('bad')", "第 2 行 bad"),
        ] {
            let error = execute(Script {
                language: "javascript".into(),
                code: code.into(),
                source: "null".into(),
            })
            .unwrap_err();
            assert!(error.contains(expected), "{error}");
        }
    }
}
