use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use ring::hmac;
use std::io::{Cursor, Read, Seek, SeekFrom};
const QR_TTL_MS: u64 = 120_000;
#[derive(Default)]
pub(super) struct Tickets(std::collections::VecDeque<(String, u64, u64)>);

impl Tickets {
    fn create(&mut self, rev: u64, time: u64) -> Value {
        let token = B64.encode(Uuid::new_v4().as_bytes());
        let expires = time + QR_TTL_MS;
        // Keep recently displayed codes usable while the phone opens the page.
        self.0.retain(|(_, r, exp)| *r == rev && *exp > time);
        if self.0.len() >= 16 {
            self.0.pop_front();
        }
        self.0.push_back((token.clone(), rev, expires));
        json!({"token":token,"expiresAt":expires})
    }

    fn redeem(&mut self, ticket: &str, rev: u64, time: u64) -> bool {
        let Some(index) = self.0.iter().position(|(token, _, _)| token == ticket) else {
            return false;
        };
        self.0
            .remove(index)
            .is_some_and(|(_, r, exp)| r == rev && exp > time)
    }
}

const SIZE: u64 = 8 * 1024 * 1024;
pub(super) struct Chunk {
    started: Instant,
    temp: NamedTempFile,
    root: PathBuf,
    rel: String,
    size: u64,
    done: Vec<bool>,
    rev: u64,
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn hash(password: &str, salt: &[u8]) -> Res<String> {
    let mut out = [0; 32];
    let params = scrypt::Params::new(14, 8, 1, 32).map_err(err)?;
    scrypt::scrypt(password.as_bytes(), salt, &params, &mut out).map_err(err)?;
    Ok(format!("scrypt${}${}", hex(salt), hex(&out)))
}
fn verify(password: &str, stored: &str) -> bool {
    use subtle::ConstantTimeEq;
    let salt = stored.split('$').nth(1).unwrap_or("");
    if salt.len() != 32 || !salt.is_ascii() {
        return false;
    }
    let Ok(bytes) = (0..32)
        .step_by(2)
        .map(|i| u8::from_str_radix(&salt[i..i + 2], 16))
        .collect::<Result<Vec<_>, _>>()
    else {
        return false;
    };
    hash(password, &bytes).is_ok_and(|h| h.as_bytes().ct_eq(stored.as_bytes()).into())
}
fn key(rec: &Value) -> Res<hmac::Key> {
    let secret = s(rec, "tokenSecret");
    if secret.len() < 32 {
        return Err("请重新保存接收设置".into());
    }
    Ok(hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes()))
}
fn issue(rec: &Value) -> Res<Response> {
    let exp = now() + 3600000;
    let payload = B64.encode(json!({"exp":exp,"rev":rec["rev"].as_u64().unwrap_or(0)}).to_string());
    let signature = B64.encode(hmac::sign(&key(rec)?, payload.as_bytes()).as_ref());
    Ok(ok(
        json!({"token":format!("{payload}.{signature}"),"expiresAt":exp}),
    ))
}
fn authorized(rec: &Value, req: &Request) -> bool {
    let Some((payload, sig)) = req
        .headers()
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .and_then(|s| s.split_once('.'))
    else {
        return false;
    };
    let Ok(key) = key(rec) else { return false };
    if hmac::verify(
        &key,
        payload.as_bytes(),
        &B64.decode(sig).unwrap_or_default(),
    )
    .is_err()
    {
        return false;
    }
    let body: Value =
        serde_json::from_slice(&B64.decode(payload).unwrap_or_default()).unwrap_or_default();
    body["exp"].as_u64().unwrap_or(0) > now() && body["rev"] == rec["rev"].as_u64().unwrap_or(0)
}
fn status(r: &Value, admin: bool) -> Value {
    json!({"enabled":r["enabled"]==true,"hasStorage":!s(r,"storagePath").is_empty(),"hasPassword":!s(r,"passwordHash").is_empty(),"storagePath":if admin{s(r,"storagePath")}else{""},"isLocal":admin})
}
fn root(r: &Value) -> Res<PathBuf> {
    let dir = Path::new(s(r, "storagePath"));
    if !dir.is_absolute() || !dir.is_dir() || dir.is_symlink() {
        return Err("请设置接收目录".into());
    }
    dir.canonicalize().map_err(err)
}
fn save(dir: &Path, rel: &str, data: impl Read) -> Res<PathBuf> {
    for part in rel.split('/') {
        component(part)?
    }
    let mut folder = dir.to_owned();
    let mut parts = rel.split('/').peekable();
    let name = loop {
        let part = parts.next().ok_or("文件名无效")?;
        if parts.peek().is_none() {
            break part;
        }
        if !folder.join(part).try_exists().map_err(err)? {
            fs::create_dir(folder.join(part)).map_err(err)?
        }
        folder = child(&folder, part)?;
    };
    let mut tmp = NamedTempFile::new_in(&folder).map_err(err)?;
    let mut data = data;
    std::io::copy(&mut data, &mut tmp).map_err(err)?;
    let (stem, ext) = name
        .rsplit_once('.')
        .map(|(a, b)| (a, format!(".{b}")))
        .unwrap_or((name, String::new()));
    for i in 0..10000 {
        let p = folder.join(if i == 0 {
            name.to_owned()
        } else {
            format!("{stem} ({i}){ext}")
        });
        match fs::hard_link(tmp.path(), &p) {
            Ok(()) => return Ok(p),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(err(e)),
        }
    }
    Err("重名过多".into())
}
fn unzip(root: &Path, data: Vec<u8>) -> Res<Response> {
    let mut zip = zip::ZipArchive::new(Cursor::new(data)).map_err(err)?;
    if zip.len() > 5000 {
        return Err("压缩包条目过多".into());
    }
    let mut size = 0u64;
    let mut files = vec![];
    for i in 0..zip.len() {
        let file = zip.by_index(i).map_err(err)?;
        if file.is_symlink() || file.enclosed_name().is_none() {
            return Err("压缩包路径无效".into());
        }
        if file.is_dir() {
            continue;
        }
        for part in file.name().split('/') {
            component(part)?
        }
        size = size.saturating_add(file.size());
        if size > 512 * 1024 * 1024 {
            return Err("解压大小超限".into());
        }
        files.push((i, file.name().to_owned()));
    }
    let mut names = vec![];
    for (i, name) in files {
        let file = zip.by_index(i).map_err(err)?;
        let dest = save(root, &name, file)?;
        names.push(dest.strip_prefix(root).map_err(err)?.to_owned())
    }
    Ok(ok(json!({"ok":true,"names":names})))
}
pub(super) async fn handle(
    state: State,
    path: &[&str],
    req: Request,
    post: bool,
    admin: bool,
) -> Res<Response> {
    let op = *path.get(1).ok_or("缺少操作")?;
    let rec = state.load()?["localFiles"]["inbox"].take();
    if op == "status" {
        return Ok(ok(status(&rec, admin)));
    }
    if !admin
        && !matches!(
            op,
            "login"
                | "heartbeat"
                | "upload"
                | "upload-init"
                | "upload-chunk"
                | "upload-complete"
                | "upload-zip"
        )
    {
        return Ok(crate::error(403, "仅限本机").into_response());
    }
    if !post && op == "settings" {
        return Ok(ok(
            json!({"storagePath":s(&rec,"storagePath"),"password":""}),
        ));
    }
    if post && matches!(op, "settings" | "enable" | "disable") {
        let body = if op == "settings" {
            body(req).await?
        } else {
            Value::Null
        };
        let v = state.update(|c| {
            let r = &mut c["inbox"];
            if r.is_null() {
                *r = json!({"rev":0})
            }
            if !r.is_object() {
                return Err("接收配置错误".into());
            }
            if s(r, "tokenSecret").is_empty() {
                r["tokenSecret"] = json!(format!(
                    "{}{}",
                    Uuid::new_v4().simple(),
                    Uuid::new_v4().simple()
                ))
            }
            match op {
                "settings" => {
                    r["storagePath"] = json!(root(&body)?);
                    let pw = body["password"].as_str().unwrap_or("");
                    if body["clearPassword"] == true {
                        r["passwordHash"] = json!("");
                        r["password"] = json!("")
                    } else if !pw.is_empty() {
                        r["passwordHash"] = json!(hash(pw, Uuid::new_v4().as_bytes())?);
                        r["password"] = json!("")
                    }
                }
                "enable" => {
                    root(r)?;
                    r["enabled"] = json!(true)
                }
                _ => r["enabled"] = json!(false),
            }
            r["rev"] = json!(r["rev"].as_u64().unwrap_or(0) + 1);
            Ok(status(r, admin))
        })?;
        state.chunks.lock().map_err(err)?.clear();
        return Ok(ok(v));
    }
    let dir = root(&rec)?;
    if !post && op == "list" {
        return Ok(ok(json!(entries(&dir)?)));
    }
    if !post && op == "download" {
        return serve(child(&dir, path.get(2).ok_or("缺少文件名")?)?, req, true).await;
    }
    if !post {
        return Err("方法无效".into());
    }
    if matches!(op, "delete" | "zip" | "reveal") {
        let b = body(req).await?;
        let name = s(&b, "name");
        let dest = if name.is_empty() && op == "reveal" {
            dir
        } else {
            child(&dir, name)?
        };
        if op == "zip" {
            return archive::create(state, None, dest, None);
        }
        if op == "reveal" {
            let folder = if dest.is_dir() {
                dest.as_path()
            } else {
                dest.parent().ok_or("目录无效")?
            };
            let program = if cfg!(target_os = "macos") {
                "open"
            } else if cfg!(windows) {
                "explorer"
            } else {
                "xdg-open"
            };
            std::process::Command::new(program)
                .arg(folder)
                .spawn()
                .map_err(err)?;
        } else if dest.is_dir() {
            fs::remove_dir_all(dest).map_err(err)?
        } else {
            fs::remove_file(dest).map_err(err)?
        }
        return Ok(ok(json!({"ok":true})));
    }
    if rec["enabled"] != true {
        return Err("接收已关闭".into());
    }
    if post && op == "qr-ticket" {
        // Local admin only. LAN guests can redeem a ticket but cannot mint one.
        root(&rec)?;
        key(&rec)?;
        if s(&rec, "passwordHash").is_empty() {
            return Err("未设置接收密钥，无需扫码授权".into());
        }
        let rev = rec["rev"].as_u64().unwrap_or(0);
        let ticket = state.tickets.lock().map_err(err)?.create(rev, now());
        return Ok(ok(ticket));
    }
    if post && op == "login" {
        let b = body(req).await?;
        if let Some(ticket) = b["ticket"].as_str() {
            let rec = state.load()?["localFiles"]["inbox"].take();
            let rev = rec["rev"].as_u64().unwrap_or(0);
            if rec["enabled"] != true
                || !state
                    .tickets
                    .lock()
                    .map_err(err)?
                    .redeem(ticket, rev, now())
            {
                return Ok(
                    crate::error(401, "二维码已失效，请重新扫码或输入接收密钥").into_response()
                );
            }
            return issue(&rec);
        }
        if !verify(
            b["password"].as_str().unwrap_or(""),
            s(&rec, "passwordHash"),
        ) {
            return Ok(crate::error(401, "密码无效").into_response());
        }
        return issue(&rec);
    }
    if (!s(&rec, "passwordHash").is_empty() || op == "heartbeat") && !authorized(&rec, &req) {
        let _ = axum::body::to_bytes(req.into_body(), 1024 * 1024).await;
        return Ok(crate::error(401, "需要上传令牌").into_response());
    }
    if op == "heartbeat" {
        return issue(&rec);
    }
    let rev = rec["rev"].as_u64().unwrap_or(0);
    if op == "upload-init" {
        let b = body(req).await?;
        let size = b["size"].as_u64().ok_or("无效大小")?;
        let rel = s(&b, "relativePath").to_owned();
        for p in rel.split('/') {
            component(p)?
        }
        if b["chunkSize"] != SIZE || size <= SIZE || size > SIZE * 8192 {
            return Err("分片大小不正确".into());
        }
        let n = size.div_ceil(SIZE) as usize;
        let id = id();
        let mut map = state.chunks.lock().map_err(err)?;
        map.retain(|_, v| v.started.elapsed().as_secs() < 3600);
        if map.len() >= 64 {
            return Err("上传任务过多".into());
        }
        let response = ok(json!({"fileId":id,"chunkCount":n,"name":rel.rsplit('/').next()}));
        map.insert(
            id,
            Chunk {
                started: Instant::now(),
                temp: NamedTempFile::new().map_err(err)?,
                root: dir,
                rel,
                size,
                done: vec![false; n],
                rev,
            },
        );
        return Ok(response);
    }
    if op == "upload-complete" {
        let b = body(req).await?;
        let mut map = state.chunks.lock().map_err(err)?;
        let id = s(&b, "fileId");
        let c = map.get(id).ok_or("分片任务不存在")?;
        if c.root != dir || c.rev != rev || c.done.contains(&false) {
            return Err("尚有分片未完成".into());
        }
        let dest = save(&dir, &c.rel, c.temp.reopen().map_err(err)?)?;
        map.remove(id);
        return Ok(ok(json!({"name":dest.file_name().and_then(|v|v.to_str())})));
    }
    let mut form = Multipart::from_request(req, &()).await.map_err(err)?;
    let mut fields = json!({});
    let mut data = None;
    while let Some(f) = form.next_field().await.map_err(err)? {
        if let Some(name) = f.file_name() {
            data = Some((name.to_owned(), f.bytes().await.map_err(err)?))
        } else {
            let key = f.name().unwrap_or("").to_owned();
            fields[key] = json!(f.text().await.map_err(err)?)
        }
    }
    let (name, bytes) = data.ok_or("缺少文件")?;
    let current = state.load()?["localFiles"]["inbox"].take();
    if current != rec {
        return Err("接收配置已变更".into());
    }
    match op {
        "upload-zip" => tokio::task::spawn_blocking(move || unzip(&dir, bytes.to_vec()))
            .await
            .map_err(err)?,
        "upload" => {
            let rel = fields["relativePath"]
                .as_str()
                .filter(|v| !v.is_empty())
                .unwrap_or(&name);
            let dest = save(&dir, rel, bytes.as_ref())?;
            Ok(ok(
                json!({"ok":true,"name":dest.file_name().and_then(|v|v.to_str())}),
            ))
        }
        "upload-chunk" => {
            let mut map = state.chunks.lock().map_err(err)?;
            let c = map.get_mut(s(&fields, "fileId")).ok_or("无效任务")?;
            let i = s(&fields, "index").parse::<usize>().map_err(err)?;
            if c.root != dir
                || c.rev != rev
                || i >= c.done.len()
                || bytes.len() as u64 != SIZE.min(c.size - i as u64 * SIZE)
            {
                return Err("无效分片".into());
            }
            c.temp.seek(SeekFrom::Start(i as u64 * SIZE)).map_err(err)?;
            c.temp.write_all(&bytes).map_err(err)?;
            c.done[i] = true;
            Ok(ok(json!({"ok":true})))
        }
        _ => Err("操作无效".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn guests_cannot_issue_qr_tickets() {
        let dir = tempfile::tempdir().unwrap();
        let state = State::new(dir.path().into());
        let request = Request::new(axum::body::Body::empty());
        let response = handle(state, &["inbox", "qr-ticket"], request, true, false)
            .await
            .unwrap();
        let bytes = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap()["code"],
            403
        );
    }

    #[test]
    fn qr_tickets_are_single_use_expiring_and_bound_to_settings() {
        let mut tickets = Tickets::default();
        let a = tickets.create(1, 0);
        let b = tickets.create(1, 0);
        let c = tickets.create(1, 0);
        assert!(!tickets.redeem("invalid", 1, 1));
        assert!(tickets.redeem(s(&a, "token"), 1, QR_TTL_MS - 1));
        assert!(!tickets.redeem(s(&a, "token"), 1, QR_TTL_MS - 1));
        assert!(!tickets.redeem(s(&b, "token"), 2, 1));
        assert!(!tickets.redeem(s(&c, "token"), 1, QR_TTL_MS));
    }
}
