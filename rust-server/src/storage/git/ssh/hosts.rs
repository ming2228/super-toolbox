use super::*;

const CHANGED: &str = "SSH 主机密钥与已知记录不符，连接已阻止。请先向管理员核对主机指纹";

fn address(url: &str) -> Result<(String, u16)> {
    let captures=regex::Regex::new(r"^(?:ssh://(?:[\w.][\w.-]*@)?([A-Za-z0-9][A-Za-z0-9.-]*)(?::([0-9]{1,5}))?/|[\w.][\w.-]*@([A-Za-z0-9][A-Za-z0-9.-]*):)[\w./~+-]+$").unwrap();
    let c = captures.captures(url).ok_or("SSH 地址格式错误")?;
    let host = c
        .get(1)
        .or_else(|| c.get(3))
        .unwrap()
        .as_str()
        .to_ascii_lowercase();
    let port = c
        .get(2)
        .map_or("22", |p| p.as_str())
        .parse::<u16>()
        .map_err(|_| "SSH 端口无效")?;
    if port == 0
        || host.len() > 253
        || host.split('.').any(|label| {
            label.is_empty() || label.len() > 63 || label.starts_with('-') || label.ends_with('-')
        })
    {
        return Err("SSH 地址无效".into());
    }
    Ok((host, port))
}

// ssh-keygen also recognises hashed known_hosts entries and host aliases.
async fn known(file: &Path, label: &str) -> Result<Vec<PublicKey>> {
    match file.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Ok(m) if m.is_file() && !linked(&m) => (),
        _ => return Err("请检查 SSH 主机记录文件权限及路径".into()),
    }
    let result = run(
        "ssh-keygen",
        &["-F", label, "-f", file.to_str().ok_or("SSH 路径无效")?],
        None,
    )
    .await?;
    if result.status.code() == Some(1) && result.stdout.is_empty() {
        return Ok(vec![]);
    }
    if !result.status.success() {
        return Err("无法读取 SSH 主机记录".into());
    }
    let mut entries = vec![];
    for line in String::from_utf8_lossy(&result.stdout)
        .lines()
        .filter(|s| !s.is_empty() && !s.starts_with('#'))
    {
        if line.starts_with('@') {
            return Err("此主机受证书或撤销策略约束，请联系管理员".into());
        }
        let text = line
            .split_once(char::is_whitespace)
            .ok_or(CHANGED)?
            .1
            .trim();
        entries.push(PublicKey::from_openssh(text).map_err(|_| CHANGED)?);
    }
    Ok(entries)
}

fn choose(keys: &[PublicKey], stored: &[PublicKey]) -> Result<PublicKey> {
    let Some(first) = keys.first() else {
        return Err("无法读取 SSH 主机公钥，请检查地址、端口和网络".into());
    };
    // A retained RSA key must not conceal an unexpected Ed25519 rotation.
    // Never offer to append a new identity for an already-known host.
    for key in keys {
        let same_algorithm = |k: &&PublicKey| k.algorithm() == key.algorithm();
        if keys
            .iter()
            .filter(same_algorithm)
            .any(|k| fingerprint(key) != fingerprint(k))
            || (stored.iter().filter(same_algorithm).next().is_some()
                && !stored
                    .iter()
                    .filter(same_algorithm)
                    .any(|k| fingerprint(key) == fingerprint(k)))
        {
            return Err(CHANGED.into());
        }
    }
    if stored.is_empty() {
        return Ok(first.clone());
    }
    keys.iter()
        .find(|k| stored.iter().any(|s| fingerprint(k) == fingerprint(s)))
        .cloned()
        .ok_or(CHANGED.into())
}

pub(super) async fn check(dir: &Path, body: &Value, trust: bool) -> Result<Value> {
    let (host, port) = address(body["url"].as_str().unwrap_or_default())?;
    let label = if port == 22 {
        host.clone()
    } else {
        format!("[{host}]:{port}")
    };
    let scan = run(
        "ssh-keyscan",
        &[
            "-T",
            "6",
            "-t",
            "ed25519,ecdsa,rsa",
            "-p",
            &port.to_string(),
            &host,
        ],
        None,
    )
    .await?;
    let mut keys: Vec<_> = String::from_utf8_lossy(&scan.stdout)
        .lines()
        .filter_map(|s| {
            let (subject, key) = s.split_once(' ')?;
            if !subject.eq_ignore_ascii_case(&label) {
                return None;
            }
            PublicKey::from_openssh(key).ok()
        })
        .collect();
    keys.sort_by_key(|k| match k.algorithm() {
        Algorithm::Ed25519 => 0,
        Algorithm::Ecdsa { .. } => 1,
        _ => 2,
    });
    static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = LOCK.lock().await;
    let file = dir.join("known_hosts");
    let mut entries = known(&file, &label).await?;
    entries.extend(known(&dir.join("known_hosts2"), &label).await?);
    #[cfg(windows)]
    let global =
        PathBuf::from(std::env::var_os("ProgramData").unwrap_or_else(|| "C:\\ProgramData".into()))
            .join("ssh/ssh_known_hosts");
    #[cfg(not(windows))]
    let global = PathBuf::from("/etc/ssh/ssh_known_hosts");
    entries.extend(known(&global, &label).await?);
    let key = choose(&keys, &entries)?;
    let fp = fingerprint(&key);
    if trust {
        if body["fingerprint"] != fp {
            return Err("SSH 主机指纹在确认期间发生变化，已取消信任".into());
        }
        if entries.is_empty() {
            ensure_dir(dir)?;
            let mut options = fs::OpenOptions::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
            }
            let mut file = options
                .append(true)
                .create(true)
                .open(&file)
                .map_err(|_| "无法打开 SSH 主机记录")?;
            let line = format!("\n{label} {}\n", encoded(&key)?);
            file.write_all(line.as_bytes())
                .map_err(|_| "不能保存 SSH 主机记录")?;
        }
    }
    Ok(
        json!({"host":format!("{host}:{port}"),"fingerprint":fp,"algorithm":key.algorithm().to_string(),"trusted":trust || !entries.is_empty()}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validate_host_and_port() {
        assert_eq!(
            address("git@host.example:a/b").unwrap(),
            ("host.example".into(), 22)
        );
        assert_eq!(
            address("ssh://git@host.example:2222/repo").unwrap(),
            ("host.example".into(), 2222)
        );
        for s in [
            "ssh://-F/a",
            "ssh://git@h:65536/a",
            "h:repo",
            "git@host,x:a",
            "ssh://a:0/x",
            "git@h;pwd:a",
            "ssh://git@h..com/path",
            "ssh://git@host\n-F/config",
        ] {
            assert!(address(s).is_err());
        }
    }
    #[tokio::test]
    async fn key_generation_and_host_change() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        for name in [
            "../file",
            "CON",
            "known_hosts",
            "config",
            "a/b",
            "a.pub",
            "-i",
        ] {
            assert!(!valid(name))
        }
        let key = generate(dir, "demo", "test password").unwrap();
        assert!(generate(dir, "demo", "").is_err());
        assert_eq!(
            fingerprint(&public(dir, "demo").unwrap()),
            fingerprint(&key)
        );
        let raw = fs::read(dir.join("demo")).unwrap();
        let private = PrivateKey::from_openssh(raw).unwrap();
        assert!(private.is_encrypted());
        assert!(private.decrypt("test password").is_ok());
        let path = dir.join("known_hosts");
        fs::write(&path, format!("example.test {}\n", encoded(&key).unwrap())).unwrap();
        let known = known(&path, "example.test").await.unwrap();
        assert_eq!(known.len(), 1);
        assert!(choose(&[key], &known).is_ok());
        let other = generate(dir, "other", "").unwrap();
        assert!(choose(&[known[0].clone(), other.clone()], &known).is_err());
        assert!(choose(&[other], &known).is_err());
    }
}
