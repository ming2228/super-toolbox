#[cfg(target_os = "macos")]
mod lua;
mod quickjs;
mod wasi;
pub use quickjs::run_script_worker_if_requested;

use serde_json::Value;
use std::{env, path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::Semaphore,
    time::timeout,
};

const RUNTIME: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/mcp-runtime.cjs"));
const LIMIT: usize = 64 * 1024 * 1024;
static SLOTS: Semaphore = Semaphore::const_new(2);

fn node() -> Result<PathBuf, String> {
    // Resolve against absolute PATH entries only. In particular never search
    // the server's working directory for node.exe on Windows.
    let path = env::var_os("PATH").unwrap_or_default();
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    env::split_paths(&path)
        .filter(|p| p.is_absolute())
        .map(|p| p.join(name))
        .find(|p| p.is_file())
        .ok_or_else(|| "脚本执行需要 Node.js 18+，请检查服务端 PATH".into())
}

pub(super) async fn run(input: Value) -> Result<Value, String> {
    // Keep the download and subprocess state off the HTTP handler stack.
    Box::pin(run_isolated(input)).await
}

async fn run_isolated(input: Value) -> Result<Value, String> {
    let _permit = SLOTS
        .try_acquire()
        .map_err(|_| "脚本服务繁忙，请稍后重试")?;
    // Database batch scripts use a separate string pool and typed row restoration.
    let language = input["language"].as_str().unwrap_or_default();
    let cache = env::var_os("SUPER_TOOLBOX_WASI_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| env::temp_dir().join("super-toolbox-wasi"));
    let payload = serde_json::to_vec(&input).map_err(|e| e.to_string())?;
    if payload.len() > LIMIT {
        return Err("脚本请求超过 64 MiB".into());
    }
    let native = input["plan"].is_null()
        && (language == "javascript"
            || matches!(language, "typescript" | "lua") && wasi::supported()
            || matches!(language, "php" | "python" | "ruby")
                && Box::pin(wasi::prepare(language, &cache)).await)
        && !input["code"]
            .as_str()
            .is_some_and(|s| s.starts_with("// database batch\n"));
    drop(input);
    let mut temp = tempfile::Builder::new();
    temp.prefix("toolbox-mcp-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let dir = temp.tempdir().map_err(|e| e.to_string())?;
    let mut command = if native {
        let mut cmd = quickjs::command()?;
        cmd.env(
            "SUPER_TOOLBOX_WASI_DIR",
            std::path::absolute(&cache).map_err(|e| e.to_string())?,
        );
        cmd
    } else {
        let entry = dir.path().join("mcp-runtime.cjs");
        tokio::fs::write(&entry, RUNTIME)
            .await
            .map_err(|e| e.to_string())?;

        let mut command = Command::new(node()?);
        command
            .env_clear()
            .arg("--max-old-space-size=256")
            .arg(entry)
            .arg(std::path::absolute(cache).map_err(|e| e.to_string())?);
        command
    };
    command
        .current_dir(dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        // Node needs SystemRoot to initialize the Windows random provider.
        let root = env::var_os("SystemRoot").ok_or("Windows 缺少 SystemRoot")?;
        command.env("SystemRoot", root).creation_flags(0x08000000);
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("无法启动脚本进程：{e}"))?;
    let mut stdout = BufReader::new(child.stdout.take().unwrap().take(LIMIT as u64 + 1));
    let mut bytes = Vec::new();
    // The trusted loader downloads and verifies optional runtimes before any
    // guest code runs. The execution budget starts at its ready signal.
    timeout(Duration::from_secs(55), async {
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(&payload).await?;
        drop(stdin);
        #[cfg(test)]
        if native {
            // libtest emits a short banner before entering the dedicated worker.
            loop {
                let n = stdout.read_until(b'\n', &mut bytes).await?;
                if n == 0 || bytes == b"ready\n" {
                    return Ok::<usize, std::io::Error>(n);
                }
                bytes.clear();
            }
        }
        stdout.read_until(b'\n', &mut bytes).await
    })
    .await
    .map_err(|_| "脚本运行环境加载超时")?
    .map_err(|e| e.to_string())?;
    if bytes == b"ready\n" {
        bytes.clear();
    }
    let status = timeout(Duration::from_secs(15), async {
        stdout
            .read_to_end(&mut bytes)
            .await
            .map_err(|e| e.to_string())?;
        if bytes.len() + 6 > LIMIT {
            return Err("脚本结果超过 64 MiB".to_string());
        }
        child.wait().await.map_err(|e| e.to_string())
    })
    .await
    .map_err(|_| "脚本执行超时（15 秒）")??;
    if !status.success() || bytes.is_empty() {
        return Err(if native {
            "脚本进程异常退出，请检查内存限制"
        } else {
            "脚本进程异常退出，请检查 Node.js 18+ 和内存限制"
        }
        .into());
    }
    let response: Value = serde_json::from_slice(&bytes).map_err(|_| "脚本执行器返回无效数据")?;
    if let Some(error) = response["error"].as_str() {
        return Err(error.to_string());
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn sandbox_precision_and_batch() {
        #[cfg(target_os = "macos")]
        super::lua::check_worker().await;
        for (language, code) in [
            (
                "javascript",
                "console.log(typeof process, typeof require); return data",
            ),
            ("typescript", "const n: bigint = data; return n"),
            (
                "lua",
                "assert(io == nil and os == nil and require == nil); return data",
            ),
        ] {
            let value = run(json!({"language":language,"code":code,"source":"9007199254740993"}))
                .await
                .unwrap();
            assert_eq!(value["result"], "9007199254740993");
            if language == "javascript" {
                assert_eq!(value["logs"], json!(["undefined undefined"]));
            }
        }
        let value = run(json!({
            "rows":[["1"],["9007199254740993"]],"offset":0,
            "plan":{"fields":[{"name":"id","type":"bigint"}],"columns":[{
                "index":0,"selected":true,
                "filter":{"language":"javascript","mode":"filter","index":0,"typed":true,"code":"return data > 1n"},
                "transform":{"language":"javascript","mode":"transform","index":0,"typed":true,"code":"return data + 1n"}
            }]}
        })).await.unwrap();
        assert_eq!(value["rows"], json!([["9007199254740994"]]));
        let error = run(json!({"language":"javascript","code":"for (;;) {}","source":"null"}))
            .await
            .unwrap_err();
        assert!(error.contains("超时"));
    }

    #[tokio::test]
    #[ignore = "downloads pinned WASI interpreters unless cached"]
    async fn wasi_precision() {
        for language in ["python", "ruby", "php"] {
            let code = if language == "php" {
                "return $data;"
            } else {
                "return data"
            };
            let response =
                run(json!({"language":language,"code":code,"source":"9007199254740993"}))
                    .await
                    .unwrap();
            assert_eq!(response["result"], "9007199254740993");
        }
    }
}
