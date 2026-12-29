// Only the trusted Git route bundle can invoke these functions. Git is launched
// directly with an argument vector, never through a shell.
mod credentials;
mod ssh;
mod status;
mod vault;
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
// The worker owns this guard until the complete operation finishes, even
// if the client disconnects. No command path is ever taken from script input.
tokio::task_local! {
    pub(super) static SESSION: crate::project_runner::git_environment::Session;
}

pub(super) fn take_listing() -> Option<String> {
    status::take_listing()
}

async fn git(
    mut args: Vec<String>,
    input: &str,
    buffer: bool,
    index_file: Option<&str>,
    options: &Value,
    status_request: Option<&Value>,
) -> Result<Value, Error> {
    let mut command: Command = SESSION
        .try_with(|s| s.program.command())
        .map_err(|_| "未指定服务端 Git 环境")?
        .into();
    // Never inherit the launching shell's repository or alternate index.
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
    ] {
        command.env_remove(key);
    }
    // Internal marker sent only by the trusted remote routes, never forwarded to Git.
    let remote = args
        .first()
        .and_then(|arg| arg.strip_prefix("--toolbox-remote="));
    let https_transfer = remote == Some("https");
    // Keep merge diagnostics parseable and display non-ASCII paths as UTF-8.
    let fast_forward = args.get(2).is_some_and(|arg| arg == "merge")
        && args.get(3).is_some_and(|arg| arg == "--ff-only");
    if fast_forward {
        command.args(["-c", "core.quotePath=false"]);
    }
    if remote.is_some() || fast_forward {
        command.env("LC_ALL", "C").env("LANGUAGE", "C");
    }
    let mut exchange = None;
    // A shared service must not supply its OS account's Git or netrc identity
    // to user-initiated transfers. Hold the empty home until Git exits.
    let _isolated_home;
    let timeout = if let Some(protocol) = remote {
        if !matches!(protocol, "file" | "http" | "https" | "ssh" | "agent") {
            return Err("未知 Git 传输协议".into());
        }
        let agent = protocol == "agent";
        let probe = options["probe"] == true;
        if options["admin"] != true && (agent || protocol == "ssh" || probe) {
            return Err("仅服务端管理员可测试已保存的身份".into());
        }
        if options["admin"] != true
            || probe
            || (matches!(protocol, "http" | "https") && options["selection"] != "system")
        {
            _isolated_home = tempfile::tempdir()?;
            let home = _isolated_home.path();
            if probe {
                // Ignore repository rewrites, credential helpers and inherited auth headers.
                command
                    .current_dir(home)
                    .env("GIT_CEILING_DIRECTORIES", home.parent().unwrap_or(home));
            }
            if protocol != "ssh" {
                command
                    .env("HOME", home)
                    .env("USERPROFILE", home)
                    .env_remove("SSH_AUTH_SOCK");
            }
            command
                .env("XDG_CONFIG_HOME", home)
                .env("GIT_CONFIG_GLOBAL", home.join(".gitconfig"))
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env_remove("GIT_CONFIG_PARAMETERS")
                .env_remove("GIT_CONFIG_COUNT")
                .env_remove("NETRC")
                .args(["-c", "http.extraHeader=", "-c", "http.emptyAuth=false"]);
        }
        command
            .env("GIT_ALLOW_PROTOCOL", if agent { "ssh" } else { protocol })
            .env("GCM_INTERACTIVE", "never")
            .env_remove("GIT_SSL_NO_VERIFY")
            .env_remove("GIT_ASKPASS")
            .env_remove("SSH_ASKPASS");
        if protocol == "ssh" || agent {
            ssh::configure(&mut command, &options["auth"])
                .map_err(|e| format!("SSH 认证失败，{e}"))?;
        }
        if matches!(protocol, "http" | "https") {
            // Apply validated helper overrides after the defaults provided by the route.
            let mut end = 1;
            while matches!(args.get(end).map(String::as_str), Some("-C" | "-c")) {
                end += 2;
            }
            command.args(&args[1..end]);
            command.args(["-c", "http.extraHeader=", "-c", "http.emptyAuth=false"]);
            exchange = credentials::configure(&mut command, options).await?;
            args.drain(..end);
        } else {
            args.remove(0);
        }
        120
    } else {
        20
    };
    if let Some(index) = index_file {
        command.env("GIT_INDEX_FILE", index);
    }
    // Stop oversized porcelain results before crossing the JSON / QuickJS boundary.
    let listing = status_request.is_none()
        && args.iter().any(|a| a == "--untracked-files=all")
        && args.iter().any(|a| a == "status");
    let limit = if listing {
        512 * 1024
    } else {
        40 * 1024 * 1024
    };
    let mut child = command
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap().take(limit + 1);
    let mut stderr = child.stderr.take().unwrap().take(1024 * 1024);
    let mut out = Vec::new();
    let mut err = Vec::new();
    let (status, _, _, _) = tokio::time::timeout(Duration::from_secs(timeout), async {
        tokio::try_join!(
            child.wait(),
            async move { stdin.write_all(input.as_bytes()).await },
            async {
                // Fail the join immediately so kill_on_drop also stops a writer
                // blocked on a full pipe. A partial status must never look clean.
                stdout.read_to_end(&mut out).await?;
                if out.len() as u64 > limit {
                    return Err(std::io::Error::other(if listing {
                        "工作区过大，Git 状态输出超过 512 KiB，请检查 .gitignore"
                    } else if status_request.is_some() {
                        "工作区过大，Git 状态输出超过 40 MiB，请检查 .gitignore"
                    } else {
                        "Git 输出过大"
                    }));
                }
                Ok(())
            },
            stderr.read_to_end(&mut err)
        )
    })
    .await??;
    if let Some(request) = status_request {
        if !status.success() {
            return Err("无法读取 Git 工作区状态，请检查仓库和 Git 环境".into());
        }
        return status::response(out, request);
    }
    let used = exchange.as_ref().is_some_and(|exchange| exchange.used());
    drop(exchange);
    let mut result = json!({
        "credentialUsed": used,
        "code": status.code().unwrap_or(1),
        "stderr": String::from_utf8_lossy(&err),
        "stdout": if buffer { binary(&out) } else { json!(String::from_utf8_lossy(&out)) }
    });
    if https_transfer && status.success() && !used {
        if let Some(identity) = credentials::anonymous_identity(options).await {
            result["identityStatus"] = json!(identity);
        }
    }
    Ok(result)
}
async fn reveal_worktree(path: &Path) -> Result<(), Error> {
    if !path.is_absolute()
        || !path.is_dir()
        || path.canonicalize()? != path
        || !path.join(".git").exists()
    {
        return Err("工作树目录已变化，请刷新后重试".into());
    }
    open_directory(path).await
}

pub(crate) async fn open_directory(path: &Path) -> Result<(), Error> {
    #[cfg(windows)]
    {
        // Explorer expects ordinary drive/UNC paths rather than canonical verbatim paths.
        let raw = path.to_str().ok_or("无效工作树路径")?;
        let folder = match raw.strip_prefix(r"\\?\UNC\") {
            Some(unc) => format!(r"\\{unc}"),
            None => raw.trim_start_matches(r"\\?\").to_owned(),
        };
        let mut child = Command::new("explorer.exe").arg(folder).spawn()?;
        tokio::spawn(async move {
            let _ = child.wait().await;
        });
    }
    #[cfg(not(windows))]
    {
        // Explicitly target Finder so even a directory named *.app is treated as a folder.
        #[cfg(target_os = "macos")]
        let mut cmd = Command::new("/usr/bin/open");
        #[cfg(target_os = "macos")]
        cmd.args(["-b", "com.apple.finder", "--"]);
        #[cfg(not(target_os = "macos"))]
        let mut cmd = Command::new("xdg-open");
        let status = tokio::time::timeout(
            Duration::from_secs(10),
            cmd.arg(path)
                .kill_on_drop(true)
                .stdin(Stdio::null())
                .status(),
        )
        .await??;
        if !status.success() {
            return Err("无法打开系统文件管理器".into());
        }
    }
    Ok(())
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
    if op == "credential" {
        return credentials::manage(&a[0]).map_err(Into::into);
    }
    if op == "ssh" {
        return tokio::runtime::Handle::current()
            .block_on(ssh::manage(&a[0]))
            .map_err(Into::into);
    }
    if op == "status" {
        let args = [
            "--no-optional-locks",
            "-C",
            text(0)?,
            "status",
            "--porcelain=v2",
            "--branch",
            "--no-ahead-behind",
            "--renames",
            "--ignore-submodules=none",
            "--untracked-files=all",
            "-z",
        ];
        return tokio::runtime::Handle::current().block_on(git(
            args.into_iter().map(String::from).collect(),
            "",
            false,
            None,
            &Value::Null,
            Some(&a),
        ));
    }
    if op == "git" {
        return tokio::runtime::Handle::current().block_on(git(
            serde_json::from_value(a[0].clone())?,
            text(1)?,
            a[2] == true,
            a[3].as_str(),
            &a[4],
            None,
        ));
    }
    if op == "tmp" {
        return Ok(json!(std::env::temp_dir()));
    }
    if op == "resolve" {
        return Ok(json!(normalize(serde_json::from_value(a)?)?));
    }
    if op == "preview" {
        let tmp =
            std::env::temp_dir().join(format!("super-toolbox-merge-preview-{}", uuid::Uuid::new_v4()));
        let mut opts = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            opts.mode(0o700);
        }
        opts.create(&tmp)?;
        return Ok(json!(tmp));
    }
    let path = Path::new(text(0)?);
    match op {
        "reveal" => tokio::runtime::Handle::current().block_on(reveal_worktree(path))?,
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
                Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                    return Ok(json!({"code": "EACCES"}))
                }
                Err(e) => return Err(e.into()),
            };
            #[cfg(unix)]
            let executable = {
                use std::os::unix::fs::PermissionsExt;
                m.permissions().mode() & 0o100 != 0
            };
            #[cfg(not(unix))]
            let executable = false;
            let mtime = m
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|duration| duration.as_nanos().to_string());
            return Ok(
                json!({"executable":executable,"dir":m.is_dir(),"link":m.is_symlink(),"file":m.is_file(),"size":m.len(),"mtime":mtime}),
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
        "remove-preview" => {
            if path.parent() != Some(std::env::temp_dir().as_path())
                || !path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .starts_with("super-toolbox-merge-preview-")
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
