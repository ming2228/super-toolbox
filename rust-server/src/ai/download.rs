use super::catalog::{self, File};
use ring::digest::{Context, SHA256};
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::io::AsyncWriteExt;

#[derive(Clone, Default)]
pub struct Progress(Arc<Mutex<Value>>);
impl Progress {
    pub fn set(&self, value: Value) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = value;
    }
    pub fn get(&self) -> Value {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
    fn file(&self, name: &str) {
        let mut v = self.0.lock().unwrap_or_else(|e| e.into_inner());
        v["file"] = name.into();
    }
    pub fn update(&self, done: u64, msg: &str) {
        let mut v = self.0.lock().unwrap_or_else(|e| e.into_inner());
        v["done"] = done.into();
        v["message"] = msg.into();
    }
}

fn err(e: impl std::fmt::Display) -> String {
    format!("AI 文件操作失败：{e}")
}
pub fn directory(path: &Path) -> Result<(), String> {
    if path
        .symlink_metadata()
        .is_ok_and(|m| !m.is_dir() || m.is_symlink())
    {
        return Err("AI 目录不能是链接或文件".into());
    }
    fs::create_dir_all(path).map_err(err)
}
pub(super) async fn check(path: PathBuf, sha: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let mut f = fs::File::open(path).map_err(err)?;
        let mut hash = Context::new(&SHA256);
        let mut buf = vec![0u8; 1024 * 1024];
        loop {
            let n = f.read(&mut buf).map_err(err)?;
            if n == 0 {
                break;
            }
            hash.update(&buf[..n]);
        }
        let hex: String = hash
            .finish()
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        if hex != sha {
            return Err("SHA-256 校验失败，请重新下载".into());
        }
        Ok(())
    })
    .await
    .map_err(err)?
}
async fn fetch(
    client: &reqwest::Client,
    _root: &Path,
    temp: &Path,
    spec: &File,
    progress: &Progress,
    offset: u64,
) -> Result<(), String> {
    let msg = format!("下载 {}", spec.name);
    if temp.symlink_metadata().is_ok_and(|m| !m.is_file()) {
        return Err("下载缓存不是普通文件".into());
    }
    let mut pos = temp.metadata().map(|m| m.len()).unwrap_or_default();
    #[cfg(feature = "debug-channel")]
    if pos < spec.size {
        if let Some(source) = spec.offline(_root) {
            progress.update(offset, "读取本地离线包");
            let mut input = tokio::fs::File::open(source).await.map_err(err)?;
            let mut file = tokio::fs::File::create(temp).await.map_err(err)?;
            let mut buf = vec![0; 1024 * 1024];
            pos = 0;
            while pos < spec.size {
                use tokio::io::AsyncReadExt;
                let n = input.read(&mut buf).await.map_err(err)?;
                if n == 0 {
                    return Err("离线包不完整".into());
                }
                file.write_all(&buf[..n]).await.map_err(err)?;
                pos += n as u64;
                progress.update(offset + pos, "读取本地离线包");
            }
            file.flush().await.map_err(err)?;
        }
    }
    if pos > spec.size {
        fs::remove_file(temp).map_err(err)?;
        pos = 0;
    }
    let mut retries = 0;
    while pos < spec.size {
        progress.update(offset + pos, &msg);
        let mut req = client.get(&spec.url);
        if pos != 0 {
            req = req.header("Range", format!("bytes={pos}-"));
        }
        let response = req.send().await.and_then(|r| r.error_for_status());
        let mut response = match response {
            Ok(r) => r,
            Err(e) if retries >= 3 => {
                return Err(format!("{} 下载失败：{}", spec.name, e.without_url()))
            }
            Err(_) => {
                retries += 1;
                tokio::time::sleep(Duration::from_secs(retries)).await;
                continue;
            }
        };
        if response.status() == 206 {
            let range = response
                .headers()
                .get("content-range")
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default();
            if !range.starts_with(&format!("bytes {pos}-")) {
                return Err("下载断点不匹配".into());
            }
        } else if response.status() == 200 {
            pos = 0;
        } else {
            return Err("下载服务返回异常状态".into());
        }
        let mut file = tokio::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .append(pos > 0)
            .truncate(pos == 0)
            .open(temp)
            .await
            .map_err(err)?;
        while let Ok(Some(bytes)) = response.chunk().await {
            if bytes.len() as u64 > spec.size - pos {
                return Err("文件超出预期大小".into());
            }
            file.write_all(&bytes).await.map_err(err)?;
            pos += bytes.len() as u64;
            progress.update(offset + pos, &msg);
        }
        file.flush().await.map_err(err)?;
        if pos < spec.size {
            retries += 1;
            if retries > 4 {
                return Err("下载中断，可重试续传".into());
            }
        }
    }
    progress.update(offset + pos, "校验 SHA-256");
    if let Err(e) = check(temp.to_owned(), spec.sha.clone()).await {
        let _ = fs::remove_file(temp);
        return Err(e);
    }
    Ok(())
}

// Only unpack the signed-off archive contents required by llama-server.
// Never trust a path, permission bits or a link target supplied by the archive.
fn extract(input: &Path, out: &Path, zip: bool) -> Result<(), String> {
    let f = fs::File::open(input).map_err(err)?;
    let write = |path: &Path, reader: &mut dyn Read| -> Result<(), String> {
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            return Ok(());
        };
        if !(name == "llama-server"
            || name == "llama-server.exe"
            || name.ends_with(".dll")
            || name.contains(".dylib")
            || name.contains(".so")
            || name.starts_with("LICENSE"))
        {
            return Ok(());
        }
        let mut dest = fs::File::create(out.join(name)).map_err(err)?;
        std::io::copy(reader, &mut dest).map_err(err)?;
        dest.flush().map_err(err)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            dest.set_permissions(fs::Permissions::from_mode(0o755))
                .map_err(err)?;
        }
        Ok(())
    };
    if zip {
        let mut archive = zip::ZipArchive::new(f).map_err(err)?;
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i).map_err(err)?;
            if entry.is_file() {
                let path = entry.enclosed_name().ok_or("运行包路径无效")?;
                write(&path, &mut entry)?;
            }
        }
    } else {
        let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(f));
        let mut links = vec![];
        for entry in archive.entries().map_err(err)? {
            let mut entry = entry.map_err(err)?;
            let path = entry.path().map_err(err)?.into_owned();
            if entry.header().entry_type().is_file() {
                write(&path, &mut entry)?;
            } else if entry.header().entry_type().is_symlink() {
                if let (Some(n), Some(t)) = (
                    path.file_name(),
                    entry
                        .link_name()
                        .map_err(err)?
                        .and_then(|p| p.file_name().map(|v| v.to_owned())),
                ) {
                    links.push((out.join(n), out.join(t)));
                }
            }
        }
        for _ in 0..links.len() {
            for (link, target) in &links {
                if !link.exists() && target.is_file() {
                    fs::hard_link(target, link).map_err(err)?;
                }
            }
        }
    }
    Ok(())
}

pub async fn install(
    storage: &crate::project_runner::AiStorage,
    id: &str,
    backend: &str,
    verify: bool,
    progress: Progress,
) -> Result<(), String> {
    let root = &storage.root;
    let runtime = if verify {
        None
    } else {
        Some(catalog::preferred(backend)?)
    };
    // Only engine archives and their staging targets are shared between models.
    // Recheck readiness after acquiring the lock, then release it before weights.
    static ENGINE_INSTALL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let needs_install = runtime
        .into_iter()
        .chain(["cpu"])
        .any(|b| !catalog::ready(root, b) && !catalog::packages(b).is_empty());
    let engine_guard = if verify || !needs_install {
        None
    } else {
        Some(ENGINE_INSTALL.lock().await)
    };
    let mut packages = vec![];
    for b in runtime.into_iter().chain(["cpu"]) {
        if !verify && !catalog::ready(root, b) && !packages.iter().any(|(name, _)| *name == b) {
            let files = catalog::packages(b);
            if !files.is_empty() {
                packages.push((b, files));
            }
        }
    }
    let weights = catalog::weights(id);
    let total = packages
        .iter()
        .flat_map(|(_, p)| p)
        .chain(&weights)
        .map(|f| f.size)
        .sum::<u64>();
    progress.set(json!({"id":id,"done":0,"total":total,"message":"准备文件","backend":backend}));
    let mut done = 0;
    let cache = root.join("downloads");
    directory(&cache)?;
    let client = reqwest::Client::builder()
        .https_only(true)
        .user_agent("Super-Toolbox/AI")
        .connect_timeout(Duration::from_secs(30))
        .read_timeout(Duration::from_secs(180))
        .build()
        .map_err(err)?;
    for (b, files) in packages {
        let dest = root.join("runtimes").join(b);
        directory(dest.parent().unwrap())?;
        // Extraction can outlive cancellation. A retry must never share its staging area.
        let stage = Arc::new(tempfile::tempdir_in(&cache).map_err(err)?);
        let tmp = stage.path();
        for file in &files {
            progress.file(&file.name);
            let part = cache.join(format!("{}.part", file.sha));
            fetch(&client, root, &part, file, &progress, done).await?;
            done += file.size;
            progress.update(done, "解压推理引擎");
            let (src, out, zip) = (part.clone(), stage.clone(), file.name.ends_with(".zip"));
            let lock = storage.clone();
            tokio::task::spawn_blocking(move || {
                let _lease = lock;
                extract(&src, out.path(), zip)
            })
            .await
            .map_err(err)??;
        }
        if !tmp
            .join(format!("llama-server{}", std::env::consts::EXE_SUFFIX))
            .is_file()
        {
            return Err("运行包缺少 llama-server".into());
        }
        fs::write(tmp.join(catalog::VERSION), b).map_err(err)?;
        if dest.exists() {
            return Err("已有不同版本的推理引擎，请检查目录".into());
        }
        fs::rename(tmp, dest).map_err(err)?;
        for file in files {
            let _ = fs::remove_file(cache.join(format!("{}.part", file.sha)));
        }
    }
    drop(engine_guard);
    if id == "runtime" {
        return Ok(());
    }
    let dir = root.join("models").join(id);
    directory(dir.parent().unwrap())?;
    directory(&dir)?;
    for file in weights {
        progress.file(&file.name);
        let dest = dir.join(&file.name);
        if dest.symlink_metadata().is_ok_and(|m| !m.is_file()) {
            return Err("模型路径不是普通文件".into());
        }
        if verify || dest.exists() {
            progress.update(done, "校验模型文件");
            let result = check(dest.clone(), file.sha.clone()).await;
            if verify {
                result?;
                done += file.size;
                continue;
            }
            if result.is_ok() {
                done += file.size;
                continue;
            }
        }
        let part = cache.join(format!("{}.part", file.sha));
        fetch(&client, root, &part, &file, &progress, done).await?;
        fs::rename(&part, &dest).map_err(err)?;
        done += file.size;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn download_source_follows_build_channel() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join(".ai");
        let offline = temp.path().join(".ai-offline");
        fs::create_dir(&offline).unwrap();
        fs::write(offline.join("fixture"), b"abc").unwrap();
        let requests = Arc::new(AtomicUsize::new(0));
        let count = requests.clone();
        let app = axum::Router::new().route(
            "/fixture",
            axum::routing::get(move || async move {
                count.fetch_add(1, Ordering::SeqCst);
                "abc"
            }),
        );
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let spec = File {
            name: "fixture".into(),
            size: 3,
            sha: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad".into(),
            url: format!("http://{}/fixture", socket.local_addr().unwrap()),
        };
        let server = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let part = temp.path().join("download.part");
        for present in [true, false] {
            if !present {
                fs::remove_file(offline.join("fixture")).unwrap();
            }
            fetch(&client, &root, &part, &spec, &Progress::default(), 0)
                .await
                .unwrap();
            let network = !present || !cfg!(feature = "debug-channel");
            assert_eq!(requests.swap(0, Ordering::SeqCst), usize::from(network));
            assert_eq!(fs::read(&part).unwrap(), b"abc");
            fs::remove_file(&part).unwrap();
        }
        server.abort();
    }
}
