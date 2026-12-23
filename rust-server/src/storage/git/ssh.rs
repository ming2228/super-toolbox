//! SSH material stays on the machine running Git.
use super::vault;
use rsa::rand_core::OsRng;
use russh::keys::{ssh_key::LineEnding, Algorithm, HashAlg, PrivateKey, PublicKey};
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Output, Stdio},
    time::Duration,
};
use tokio::{io::AsyncWriteExt, process::Command};
use zeroize::Zeroizing;
mod hosts;
type Result<T> = std::result::Result<T, String>;

fn home() -> Result<PathBuf> {
    let path = std::env::home_dir()
        .filter(|p| p.is_absolute())
        .ok_or("没有找到用户目录")?
        .join(".ssh");
    if let Ok(m) = path.symlink_metadata() {
        if !m.is_dir() || linked(&m) {
            return Err("SSH 目录必须是普通目录".into());
        }
    }
    Ok(path)
}
fn ensure_dir(dir: &Path) -> Result<()> {
    let mut b = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        b.mode(0o700);
    }
    if !dir.is_dir() {
        b.create(dir).map_err(|_| "无法创建 SSH 目录")?;
    }
    Ok(())
}
fn linked(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        m.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        m.is_symlink()
    }
}
fn regular(path: &Path) -> bool {
    path.symlink_metadata()
        .is_ok_and(|m| m.is_file() && !linked(&m) && m.len() <= 128 * 1024)
}
fn valid(name: &str) -> bool {
    let base = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    !base.is_empty()
        && name.len() <= 100
        && !name.ends_with('.')
        && !name.to_lowercase().ends_with(".pub")
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        && !matches!(
            base.as_str(),
            "config"
                | "known_hosts"
                | "known_hosts2"
                | "authorized_keys"
                | "environment"
                | "rc"
                | "con"
                | "nul"
                | "aux"
                | "prn"
        )
        && !(base.len() == 4
            && (base.starts_with("com") || base.starts_with("lpt"))
            && base.as_bytes()[3].is_ascii_digit())
}
fn public(dir: &Path, name: &str) -> Result<PublicKey> {
    let path = dir.join(format!("{name}.pub"));
    if !valid(name) || !regular(&path) || !regular(&dir.join(name)) {
        return Err("请选择 .ssh 下有配套 .pub 文件的密钥".into());
    }
    PublicKey::read_openssh_file(&path).map_err(|_| "无法解析 SSH 公钥".into())
}
fn fingerprint(key: &PublicKey) -> String {
    key.fingerprint(HashAlg::Sha256).to_string()
}
fn identifier(key: &PublicKey) -> String {
    format!("ssh/{}", fingerprint(key))
}
fn encoded(key: &PublicKey) -> Result<String> {
    let mut copy = key.clone();
    copy.set_comment("");
    copy.to_openssh().map_err(|_| "无法导出公钥".into())
}
#[cfg(windows)]
fn system32() -> PathBuf {
    PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()))
        .join("System32")
}
fn binary(name: &str) -> PathBuf {
    #[cfg(windows)]
    {
        system32().join("OpenSSH").join(format!("{name}.exe"))
    }
    #[cfg(not(windows))]
    {
        PathBuf::from(name)
    }
}
async fn run(name: &str, args: &[&str], stdin: Option<&[u8]>) -> Result<Output> {
    let mut cmd = Command::new(binary(name));
    cmd.args(args)
        .kill_on_drop(true)
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env_remove("SSH_ASKPASS")
        .env("SSH_ASKPASS_REQUIRE", "never");
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let mut child = cmd
        .spawn()
        .map_err(|_| format!("无法启动 {name}，请检查本机 OpenSSH 客户端"))?;
    tokio::time::timeout(Duration::from_secs(15), async move {
        if let (Some(bytes), Some(mut stream)) = (stdin, child.stdin.take()) {
            stream
                .write_all(bytes)
                .await
                .map_err(|_| "SSH Agent 未启动或无法读取密钥")?;
        }
        child
            .wait_with_output()
            .await
            .map_err(|_| "OpenSSH 执行失败".to_owned())
    })
    .await
    .map_err(|_| "OpenSSH 操作超时")?
}

pub(super) fn configure(command: &mut Command, auth: &Value) -> Result<()> {
    // GIT_SSH_COMMAND runs through sh, including on Windows.
    let quote = |path: &Path| -> Result<String> {
        let s = path.to_str().ok_or("SSH 路径必须是 UTF-8")?;
        if s.contains(['\r', '\n', '%', '$']) {
            return Err("不支持此 SSH 路径".into());
        }
        #[cfg(windows)]
        let s = s.replace('\\', "/");
        Ok(format!("'{}'", s.replace('\'', "'\\''")))
    };
    let mut ssh = format!(
        "{} -oBatchMode=yes -oStrictHostKeyChecking=yes -oForwardAgent=no -oUpdateHostKeys=no",
        quote(&binary("ssh"))?
    );
    match auth["ssh"].as_str() {
        Some("agent") => ssh.push_str(" -oIdentityFile=none"),
        Some("system") => (),
        Some("key") => {
            let name = auth["key"].as_str().unwrap_or_default();
            let dir = home()?;
            public(&dir, name)?;
            ssh.push_str(&format!(
                " -F none -oIdentitiesOnly=yes -i {}",
                quote(&dir.join(name))?
            ));
        }
        _ => return Err("未知 SSH 认证方式".into()),
    }
    command
        .env("GIT_SSH_COMMAND", ssh)
        .env("GIT_SSH_VARIANT", "ssh");
    Ok(())
}

async fn list(dir: &Path) -> Result<Value> {
    let identities = run("ssh-add", &["-l", "-E", "sha256"], None).await?;
    let agent = matches!(identities.status.code(), Some(0 | 1));
    let loaded = String::from_utf8_lossy(&identities.stdout);
    let mut keys = vec![];
    if dir.exists() {
        for entry in fs::read_dir(dir)
            .map_err(|_| "无法读取 SSH 目录")?
            .flatten()
        {
            let file = entry.file_name();
            let Some(name) = file.to_str().and_then(|s| s.strip_suffix(".pub")) else {
                continue;
            };
            let Ok(key) = public(dir, name) else { continue };
            let fp = fingerprint(&key);
            keys.push(
                json!({"name":name,"publicKey":encoded(&key)?,"fingerprint":fp,
                "loaded":loaded.lines().any(|s|s.split_whitespace().nth(1)==Some(&fp)),
                "remembered":vault::exists(&identifier(&key))}),
            );
        }
    }
    keys.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    Ok(json!({"keys":keys,"agent":agent}))
}

fn generate(dir: &Path, name: &str, password: &str) -> Result<PublicKey> {
    if !valid(name) {
        return Err("密钥名需以字母或数字开头，仅支持字母、数字、点、下划线和短横线".into());
    }
    ensure_dir(dir)?;
    let path = dir.join(name);
    let pub_path = dir.join(format!("{name}.pub"));
    if path.symlink_metadata().is_ok() || pub_path.symlink_metadata().is_ok() {
        return Err("密钥文件已存在，请选择其他名称".into());
    }
    let key = PrivateKey::random(&mut OsRng, Algorithm::Ed25519).map_err(|_| "生成密钥失败")?;
    let key = if password.is_empty() {
        key
    } else {
        key.encrypt(&mut OsRng, password)
            .map_err(|_| "加密密钥失败")?
    };
    let pem = key.to_openssh(LineEnding::LF).map_err(|_| "密钥编码失败")?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|_| "无法在 SSH 目录生成密钥")?;
    #[cfg(windows)]
    restrict(tmp.path())?;
    tmp.write_all(pem.as_bytes()).map_err(|_| "写入密钥失败")?;
    let mut pub_tmp = tempfile::NamedTempFile::new_in(dir).map_err(|_| "生成公钥文件失败")?;
    writeln!(pub_tmp, "{}", encoded(key.public_key())?).map_err(|_| "写入公钥失败")?;
    tmp.persist_noclobber(&path)
        .map_err(|_| "无法创建密钥，请确认文件名未占用")?;
    pub_tmp
        .persist_noclobber(&pub_path)
        .map_err(|_| "私钥已生成，但保存公钥失败")?;
    Ok(key.public_key().clone())
}

#[cfg(windows)]
fn restrict(path: &Path) -> Result<()> {
    use std::os::windows::process::CommandExt;
    let err = "无法限制密钥文件仅当前用户可读";
    let user = std::process::Command::new(system32().join("whoami.exe"))
        .creation_flags(0x08000000)
        .args(["/user", "/fo", "csv", "/nh"])
        .output()
        .map_err(|_| err)?;
    let line = String::from_utf8_lossy(&user.stdout);
    let sid = line
        .trim()
        .rsplit(',')
        .next()
        .unwrap_or_default()
        .trim_matches('"');
    if !sid.starts_with("S-1-") || !sid[2..].bytes().all(|b| b.is_ascii_digit() || b == b'-') {
        return Err(err.into());
    }
    let output = std::process::Command::new(system32().join("icacls.exe"))
        .creation_flags(0x08000000)
        .arg(path)
        .args(["/inheritance:r", "/grant:r", &format!("*{sid}:F")])
        .output()
        .map_err(|_| err)?;
    if !output.status.success() {
        return Err(err.into());
    }
    Ok(())
}

pub(super) async fn manage(body: &Value) -> Result<Value> {
    let dir = home()?;
    let action = body["action"].as_str().unwrap_or_default();
    match action {
        "sshList" => return list(&dir).await,
        "sshScan" | "sshTrust" => return hosts::check(&dir, body, action == "sshTrust").await,
        "sshLoad" | "sshRemove" | "sshGenerate" | "sshForget" => (),
        _ => return Err("未知 SSH 操作".into()),
    }
    let name = body["key"].as_str().unwrap_or_default();
    let pass = body["passphrase"].as_str().unwrap_or_default();
    if pass.len() > 1024 || pass.contains('\0') {
        return Err("私钥密码格式不正确".into());
    }
    let key = if action == "sshGenerate" {
        generate(&dir, name, pass)?
    } else {
        public(&dir, name)?
    };
    let id = identifier(&key);
    if action == "sshForget" {
        vault::clear(&id)?;
    }
    if action == "sshRemove" {
        let path = dir.join(format!("{name}.pub"));
        if !run(
            "ssh-add",
            &["-d", path.to_str().ok_or("密钥路径不是 UTF-8")?],
            None,
        )
        .await?
        .status
        .success()
        {
            return Err("移除失败，请检查 SSH Agent 是否正在运行及密钥加载状态".into());
        }
    }
    let remember = body["remember"] == true && !pass.is_empty();
    if action == "sshGenerate" && remember {
        vault::save(&id, pass).map_err(|_| "密钥已生成，但系统未能记住私钥密码")?;
    }
    if action == "sshLoad" {
        let password = Zeroizing::new(if pass.is_empty() {
            vault::read(&id).unwrap_or_default()
        } else {
            pass.to_owned()
        });
        let raw = Zeroizing::new(fs::read(dir.join(name)).map_err(|_| "读取密钥失败")?);
        let mut private =
            PrivateKey::from_openssh(&*raw).map_err(|_| "仅支持 OpenSSH 格式的私钥")?;
        if private.is_encrypted() {
            private = private
                .decrypt(password.as_bytes())
                .map_err(|_| "请检查私钥密码，密钥未解锁")?;
        }
        if fingerprint(private.public_key()) != fingerprint(&key) {
            return Err("私钥与公钥不匹配".into());
        }
        if remember {
            vault::save(&id, pass)?;
        }
        let plain = private
            .to_openssh(LineEnding::LF)
            .map_err(|_| "无法加载此密钥")?;
        if !run("ssh-add", &["-"], Some(plain.as_bytes()))
            .await?
            .status
            .success()
        {
            return Err(if remember {
                "已记住私钥密码，请启动 SSH Agent 后重试加载"
            } else {
                "加载失败，请检查 SSH Agent 是否已启动并支持该密钥"
            }
            .into());
        }
    }
    Ok(json!({}))
}
