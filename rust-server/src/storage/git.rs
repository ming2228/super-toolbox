// Only the trusted Git route bundle can invoke these functions. Git is launched
// directly with an argument vector, never through a shell.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    path::{Component, Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
};
type Error = Box<dyn std::error::Error>;
fn binary(data: &[u8]) -> Value {
    json!({"base64":STANDARD.encode(data),"valid":std::str::from_utf8(data).is_ok(),"length":data.len(),"nul":data.contains(&0)})
}
async fn git(args: Vec<String>, input: &str, buffer: bool) -> Result<Value, Error> {
    let mut child = Command::new("git")
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap().take(40 * 1024 * 1024 + 1);
    let mut stderr = child.stderr.take().unwrap().take(1024 * 1024);
    let mut out = Vec::new();
    let mut err = Vec::new();
    let (status, _, _, _) = tokio::time::timeout(Duration::from_secs(20), async {
        tokio::try_join!(
            child.wait(),
            async move { stdin.write_all(input.as_bytes()).await },
            stdout.read_to_end(&mut out),
            stderr.read_to_end(&mut err)
        )
    })
    .await??;
    if out.len() > 40 * 1024 * 1024 {
        return Err("Git 输出过大".into());
    }
    Ok(
        json!({"code":status.code().unwrap_or(1),"stderr":String::from_utf8_lossy(&err),
        "stdout":if buffer{binary(&out)}else{json!(String::from_utf8_lossy(&out))}}),
    )
}
fn normalize(parts: Vec<String>) -> Result<PathBuf, Error> {
    let mut result = std::env::current_dir()?;
    for path in parts {
        if Path::new(&path).is_absolute() {
            result.clear();
        }
        for item in Path::new(&path).components() {
            match item {
                Component::ParentDir => {
                    result.pop();
                }
                Component::CurDir => {}
                other => result.push(other.as_os_str()),
            }
        }
    }
    Ok(result)
}
pub fn run(op: &str, raw: &str) -> Result<Value, Error> {
    let a: Value = serde_json::from_str(raw)?;
    let text = |idx: usize| a[idx].as_str().ok_or("无效路径");
    if op == "git" {
        return tokio::runtime::Handle::current().block_on(git(
            serde_json::from_value(a[0].clone())?,
            text(1)?,
            a[2] == true,
        ));
    }
    if op == "tmp" {
        return Ok(json!(std::env::temp_dir()));
    }
    if op == "resolve" {
        return Ok(json!(normalize(serde_json::from_value(a)?)?));
    }
    let path = Path::new(text(0)?);
    match op {
        "exists" => return Ok(json!(path.exists())),
        "real" => return Ok(json!(path.canonicalize()?)),
        "parent" => return Ok(json!(path.parent().unwrap_or(path))),
        "base" => {
            return Ok(json!(path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()))
        }
        "relative" => {
            return Ok(json!(Path::new(text(1)?)
                .strip_prefix(path)
                .unwrap_or(Path::new(".."))))
        }
        "link" => return Ok(json!(fs::read_link(path)?)),
        "stat" | "lstat" => {
            let m = if op == "stat" {
                path.metadata()
            } else {
                path.symlink_metadata()
            };
            let m = match m {
                Ok(m) => m,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Value::Null),
                Err(e) => return Err(e.into()),
            };
            return Ok(
                json!({"dir":m.is_dir(),"link":m.is_symlink(),"file":m.is_file(),"size":m.len()}),
            );
        }
        "read" => {
            let m = path.symlink_metadata()?;
            if !m.is_file() || m.len() > 40 * 1024 * 1024 {
                return Err("非普通文件或文件过大".into());
            }
            return Ok(binary(&fs::read(path)?));
        }
        "mkdir" => fs::create_dir_all(path)?,
        "preview" => {
            let tmp = std::env::temp_dir()
                .join(format!("node-tools-merge-preview-{}", uuid::Uuid::new_v4()));
            let mut opts = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                opts.mode(0o700);
            }
            opts.create(&tmp)?;
            return Ok(json!(tmp));
        }
        "remove-preview" => {
            if path.parent() != Some(std::env::temp_dir().as_path())
                || !path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .starts_with("node-tools-merge-preview-")
            {
                return Err("无效预览目录".into());
            }
            for name in ["ours", "base", "theirs"] {
                let _ = fs::remove_file(path.join(name));
            }
            fs::remove_dir(path)?;
        }
        "unlink" => match fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => {}
        },
        "rename" => fs::rename(path, text(1)?)?,
        #[cfg(unix)]
        "symlink" => std::os::unix::fs::symlink(path, text(1)?)?,
        "write" => {
            let mut opts = fs::OpenOptions::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(if a[2] == 493 { 0o755 } else { 0o644 });
            }
            opts.create_new(true)
                .write(true)
                .open(path)?
                .write_all(&STANDARD.decode(text(1)?)?)?;
        }
        _ => return Err("未知 Git 文件操作".into()),
    }
    Ok(Value::Null)
}
