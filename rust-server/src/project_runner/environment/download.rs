use super::{
    catalog::{self, Package, Source},
    Kind,
};
use reqwest::{redirect, Client, Url};
use ring::digest::{Context, SHA256, SHA512};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::io::AsyncWriteExt;

type Progress = Arc<dyn Fn(u64, Option<u64>, &str) -> bool + Send + Sync>;
pub(super) const MAX_DOWNLOAD: u64 = 512 * 1024 * 1024;
const MAX_EXTRACTED: u64 = 2 * 1024 * 1024 * 1024;
const MAX_ENTRIES: usize = 50_000;
const CANCELLED: &str = "已取消下载";

pub(super) fn client() -> Result<Client, String> {
    Client::builder()
        .https_only(true)
        .user_agent("super-toolbox-server")
        .redirect(redirect::Policy::custom(|attempt| {
            if attempt.previous().len() < 5
                && attempt
                    .previous()
                    .first()
                    .is_some_and(|origin| catalog::redirect_allowed(origin, attempt.url()))
            {
                attempt.follow()
            } else {
                attempt.error("不允许的下载重定向")
            }
        }))
        .connect_timeout(Duration::from_secs(12))
        .read_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(20 * 60))
        .build()
        .map_err(|_| "无法初始化下载服务".into())
}

// GitHub's temporary release URLs contain credentials. Do not forward them in errors.
pub(super) fn network(err: reqwest::Error) -> String {
    if let Some(status) = err.status() {
        format!("下载源返回 HTTP {}", status.as_u16())
    } else if err.is_timeout() {
        "访问下载源超时".into()
    } else {
        "访问下载源失败，请检查网络连接".into()
    }
}

fn report(progress: &Progress, n: u64, total: Option<u64>, stage: &str) -> Result<(), String> {
    if progress(n, total, stage) {
        Ok(())
    } else {
        Err(CANCELLED.into())
    }
}

// Keep cancellation responsive even while connecting or waiting on a stalled socket.
async fn pending<T>(
    progress: &Progress,
    stage: &str,
    future: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    report(progress, 0, None, stage)?;
    tokio::pin!(future);
    loop {
        tokio::select! {
            result = &mut future => return result,
            _ = tokio::time::sleep(Duration::from_millis(250)) => report(progress, 0, None, stage)?,
        }
    }
}

async fn fetch(client: &Client, url: &str) -> Result<reqwest::Response, String> {
    let url = Url::parse(url).map_err(|_| "下载地址无效")?;
    client
        .get(url)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(network)
}

async fn download(
    client: &Client,
    kind: Kind,
    package: Package,
    path: &Path,
    progress: &Progress,
) -> Result<u64, String> {
    let mut response = pending(progress, "正在连接下载源", fetch(client, &package.link)).await?;
    let total = package.size.or_else(|| response.content_length());
    if total.is_some_and(|size| size == 0 || size > MAX_DOWNLOAD)
        || matches!((total, response.content_length()), (Some(a), Some(b)) if a != b)
    {
        return Err("安装包大小异常".into());
    }

    let mut file = tokio::fs::File::create_new(path)
        .await
        .map_err(|_| "无法创建临时安装包")?;
    let mut digest = Context::new(if kind == Kind::Maven {
        &SHA512
    } else {
        &SHA256
    });
    let mut n = 0;
    let mut tick = tokio::time::interval(Duration::from_millis(200));
    loop {
        tokio::select! {
            _ = tick.tick() => report(progress, n, total, "正在下载")?,
            data = response.chunk() => {
                let Some(data) = data.map_err(network)? else { break };
                n += data.len() as u64;
                if n > total.unwrap_or(MAX_DOWNLOAD) {
                    return Err("安装包超过大小限制".into());
                }
                digest.update(&data);
                file.write_all(&data).await.map_err(|_| "无法保存安装包，请检查磁盘空间")?;
            }
        }
    }
    file.flush().await.map_err(|_| "写入安装包失败")?;
    report(progress, n, total, "正在校验安装包")?;
    verify(digest, &package.checksum, n, total)?;
    Ok(n)
}

pub(super) fn verify(
    digest: Context,
    checksum: &str,
    n: u64,
    total: Option<u64>,
) -> Result<(), String> {
    let actual: String = digest
        .finish()
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    if total.is_some_and(|size| size != n) || !actual.eq_ignore_ascii_case(checksum) {
        return Err("安装包校验失败，已停止安装".into());
    }
    Ok(())
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "安装包结构或路径无效")
}

struct Extraction<'a> {
    stage: &'a Path,
    single_root: bool,
    root: Option<String>,
    entries: usize,
    remaining: u64,
    cancelled: &'a dyn Fn() -> bool,
}

// MinGit puts cmd/, etc/ and the platform runtime side by side. Keep all
// path, link and expansion checks used for single-directory JDK/Maven archives.
pub(super) fn extract_flat_zip(file: File, stage: &Path) -> io::Result<()> {
    if !stage.symlink_metadata()?.is_dir() || stage.read_dir()?.next().is_some() {
        return Err(invalid());
    }
    Extraction {
        stage,
        single_root: false,
        root: None,
        entries: 0,
        remaining: MAX_EXTRACTED,
        cancelled: &|| false,
    }
    .zip(file)
}

impl Extraction<'_> {
    fn destination(&mut self, name: &str) -> io::Result<PathBuf> {
        self.entries += 1;
        if self.entries > MAX_ENTRIES || name.len() > 2048 || name.contains(['\\', ':', '\0']) {
            return Err(invalid());
        }
        let mut path = self.stage.to_owned();
        for (index, part) in name.trim_end_matches('/').split('/').enumerate() {
            if index >= 64 || part.is_empty() || part.ends_with(['.', ' ']) {
                return Err(invalid());
            }
            #[cfg(windows)]
            {
                let stem = part
                    .split('.')
                    .next()
                    .unwrap_or_default()
                    .trim_end()
                    .to_uppercase();
                if matches!(
                    stem.as_str(),
                    "CON" | "NUL" | "AUX" | "PRN" | "CONIN$" | "CONOUT$"
                ) || (stem.len() == 4
                    && (stem.starts_with("COM") || stem.starts_with("LPT"))
                    && stem.as_bytes()[3].is_ascii_digit())
                {
                    return Err(invalid());
                }
            }
            if self.single_root
                && index == 0
                && self.root.get_or_insert_with(|| part.into()) != part
            {
                return Err(invalid());
            }
            path.push(part);
        }
        Ok(path)
    }

    fn write(
        &mut self,
        path: &Path,
        size: u64,
        mode: u32,
        mut reader: impl Read,
    ) -> io::Result<()> {
        self.remaining = self.remaining.checked_sub(size).ok_or_else(invalid)?;
        fs::create_dir_all(path.parent().ok_or_else(invalid)?)?;
        let mut file = File::create_new(path)?;
        let mut count = 0;
        let mut buf = [0; 64 * 1024];
        loop {
            if (self.cancelled)() {
                return Err(io::Error::other(CANCELLED));
            }
            let n = reader.read(&mut buf)?;
            if n == 0 {
                break;
            }
            count += n as u64;
            if count > size {
                return Err(invalid());
            }
            file.write_all(&buf[..n])?;
        }
        if count != size {
            return Err(invalid());
        }
        #[cfg(unix)]
        if mode & 0o111 != 0 || path.ends_with("bin/mvn") || path.ends_with("bin/mvnDebug") {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o755))?;
        }
        #[cfg(not(unix))]
        let _ = mode;
        Ok(())
    }

    fn zip(&mut self, file: File) -> io::Result<()> {
        let mut archive = zip::ZipArchive::new(file)?;
        for i in 0..archive.len() {
            let entry = archive.by_index(i)?;
            let path = self.destination(entry.name())?;
            if entry.is_symlink() {
                return Err(invalid());
            } else if entry.is_dir() {
                fs::create_dir_all(path)?;
            } else {
                self.write(
                    &path,
                    entry.size(),
                    entry.unix_mode().unwrap_or_default(),
                    entry,
                )?;
            }
        }
        Ok(())
    }

    fn tar(&mut self, file: File) -> io::Result<()> {
        let decoder = flate2::read::GzDecoder::new(file);
        let mut archive = tar::Archive::new(decoder.take(MAX_EXTRACTED));
        let mut links = Vec::new();
        for entry in archive.entries()? {
            let entry = entry?;
            let path = self.destination(entry.path()?.to_str().ok_or_else(invalid)?)?;
            let ty = entry.header().entry_type();
            if ty.is_dir() {
                fs::create_dir_all(path)?;
            } else if ty.is_file() {
                self.write(&path, entry.size(), entry.header().mode()?, entry)?;
            } else if ty.is_symlink() || ty.is_hard_link() {
                let target = entry.link_name()?.ok_or_else(invalid)?;
                if target.is_absolute() || target.as_os_str().len() > 2048 {
                    return Err(invalid());
                }
                let base = if ty.is_symlink() {
                    path.parent().ok_or_else(invalid)?
                } else {
                    self.stage
                };
                links.push((base.join(target), path));
            } else {
                return Err(invalid());
            }
        }
        // Some macOS JDK bundles alias libjli.dylib. Copy internal regular files
        // last, so no archive link can redirect a subsequent write.
        let root = self
            .stage
            .join(self.root.as_ref().ok_or_else(invalid)?)
            .canonicalize()?;
        for (source, path) in links {
            let source = source.canonicalize()?;
            if !source.starts_with(&root) || !source.is_file() {
                return Err(invalid());
            }
            let file = File::open(source)?;
            self.write(&path, file.metadata()?.len(), 0o644, file)?;
        }
        Ok(())
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(super) fn publish(source: &Path, dest: &Path) -> io::Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let source = CString::new(source.as_os_str().as_bytes())?;
    let dest = CString::new(dest.as_os_str().as_bytes())?;
    // SAFETY: both strings stay live and NUL-terminated for this call. Unlike
    // std::fs::rename on Unix, these operations won't replace an empty directory.
    let result = unsafe {
        #[cfg(target_os = "macos")]
        {
            libc::renamex_np(source.as_ptr(), dest.as_ptr(), libc::RENAME_EXCL)
        }
        #[cfg(target_os = "linux")]
        {
            libc::syscall(
                libc::SYS_renameat2,
                libc::AT_FDCWD,
                source.as_ptr(),
                libc::AT_FDCWD,
                dest.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        }
    };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(windows)]
pub(super) fn publish(source: &Path, dest: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let (source, dest) = (wide(source), wide(dest));
    // SAFETY: both arguments reference live, NUL-terminated UTF-16 strings.
    if unsafe { windows_sys::Win32::Storage::FileSystem::MoveFileW(source.as_ptr(), dest.as_ptr()) }
        != 0
    {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
pub(super) fn publish(_: &Path, _: &Path) -> io::Result<()> {
    Err(io::Error::other("当前系统暂不支持自动安装"))
}

#[derive(Debug)]
pub(super) struct Prepared {
    _stage: tempfile::TempDir,
    pub(super) root: PathBuf,
    pub(super) directory: PathBuf,
}
impl Prepared {
    pub(super) fn publish(&self) -> Result<(), String> {
        publish(&self.root, &self.directory).map_err(|err| format!("无法写入安装目录：{err}"))
    }
}

pub(super) async fn install(
    kind: Kind,
    site: Source,
    version: &str,
    base: &Path,
    new_only: Option<&super::Registry>,
    progress: Progress,
) -> Result<Prepared, String> {
    let client = client()?;
    let package = pending(
        &progress,
        "正在确认发行版本",
        catalog::resolve(kind, site, version),
    )
    .await?;
    let release = package.release.clone();
    if new_only.is_some_and(|registry| registry.has_release(kind, &release)) {
        return Err("该版本已下载。如需重装，请联系有完整权限的用户删除旧安装".into());
    }
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    let stage = builder
        .prefix(".install-")
        .tempdir_in(base)
        .map_err(|_| "无法在目标目录创建临时文件夹")?;
    let archive = stage.path().join("archive");
    let zipped = package.link.ends_with(".zip");
    let size = download(&client, kind, package, &archive, &progress).await?;
    report(&progress, size, Some(size), "正在解压")?;
    let callback = progress.clone();
    let (stage, root) = tokio::task::spawn_blocking(move || -> io::Result<_> {
        let payload = stage.path().join("payload");
        let mut extraction = Extraction {
            stage: &payload,
            single_root: true,
            root: None,
            entries: 0,
            remaining: MAX_EXTRACTED,
            cancelled: &|| !callback(size, Some(size), "正在解压"),
        };
        let file = File::open(archive)?;
        if zipped {
            extraction.zip(file)?;
        } else {
            extraction.tar(file)?;
        }
        let root = payload.join(extraction.root.ok_or_else(invalid)?);
        Ok((stage, root))
    })
    .await
    .map_err(|_| "解压任务中断")?
    .map_err(|err| {
        if err.to_string() == CANCELLED {
            CANCELLED.to_owned()
        } else {
            format!("安装包解压失败：{err}")
        }
    })?;

    let tool = super::scan::inspect(kind, &root);
    if let Some(issue) = tool.issue {
        return Err(format!("安装包内容异常：{issue}"));
    }
    let dest = base.join(format!("{release}-{}", uuid::Uuid::new_v4().simple()));
    report(&progress, size, Some(size), "正在安装")?;
    Ok(Prepared {
        _stage: stage,
        root,
        directory: dest,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn extraction(stage: &Path) -> Extraction<'_> {
        Extraction {
            stage,
            single_root: true,
            root: None,
            entries: 0,
            remaining: 32,
            cancelled: &|| false,
        }
    }

    #[test]
    fn integrity_rejects_modified_or_truncated_data() {
        let checksum = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        let mut digest = Context::new(&SHA256);
        digest.update(b"abc");
        assert!(verify(digest.clone(), checksum, 3, Some(3)).is_ok());
        assert!(verify(digest.clone(), checksum, 3, Some(4)).is_err());
        digest.update(b"d");
        assert!(verify(digest, checksum, 4, None).is_err());
    }

    #[tokio::test]
    async fn failed_connection_never_tries_a_second_source() {
        // An isolated loopback proxy refuses the connection. Record every target
        // requested by the downloader without contacting any external server.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy = format!("http://{}", listener.local_addr().unwrap());
        let targets = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = targets.clone();
        let client = Client::builder()
            .proxy(reqwest::Proxy::custom(move |url| {
                seen.lock()
                    .unwrap()
                    .push(url.host_str().unwrap().to_owned());
                Some(proxy.clone())
            }))
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap();
        let task = tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                drop(socket);
            }
        });
        let package = Package {
            link: "https://mirrors.aliyun.com/test.zip".into(),
            size: None,
            checksum: String::new(),
            version: "3.9.16".into(),
            release: "apache-maven-3.9.16".into(),
        };
        let tmp = tempfile::tempdir().unwrap();
        let progress: Progress = Arc::new(|_, _, _| true);
        let result = download(
            &client,
            Kind::Maven,
            package,
            &tmp.path().join("archive"),
            &progress,
        )
        .await;
        task.abort();
        assert!(result.is_err());
        let targets = targets.lock().unwrap();
        assert!(!targets.is_empty());
        assert!(
            targets.iter().all(|h| h == "mirrors.aliyun.com"),
            "{targets:?}"
        );
        assert_eq!(tmp.path().read_dir().unwrap().count(), 0);
    }

    #[tokio::test]
    async fn cancelled_install_does_not_start_a_transfer() {
        let base = tempfile::tempdir().unwrap();
        let result = install(
            Kind::Maven,
            catalog::source(Kind::Maven, "aliyun").unwrap(),
            "3.9.16",
            base.path(),
            None,
            Arc::new(|_, _, _| false),
        )
        .await;
        assert_eq!(result.unwrap_err(), CANCELLED);
        assert_eq!(base.path().read_dir().unwrap().count(), 0);
    }

    #[test]
    fn extraction_rejects_unsafe_paths_overwrites_and_excess_data() {
        let stage = tempfile::tempdir().unwrap();
        let mut out = extraction(stage.path());
        let path = out.destination("jdk/bin/java").unwrap();
        for name in [
            "/bin/java",
            "jdk/../java",
            "other/file",
            "jdk/./bin",
            "jdk/c:\\bad",
            "jdk//file",
        ] {
            assert!(out.destination(name).is_err(), "{name}");
        }
        out.write(&path, 3, 0o755, b"abc".as_slice()).unwrap();
        assert!(out.write(&path, 3, 0o755, b"def".as_slice()).is_err());
        assert_eq!(fs::read(path).unwrap(), b"abc");
        assert!(out
            .write(&stage.path().join("extra"), 30, 0, io::empty())
            .is_err());
    }

    #[test]
    fn zip_maven_launcher_and_symlink_handling() -> io::Result<()> {
        let stage = tempfile::tempdir()?;
        let archive = stage.path().join("maven.zip");
        let mut zip = zip::ZipWriter::new(File::create_new(&archive)?);
        let options = zip::write::SimpleFileOptions::default();
        zip.start_file("maven/bin/mvn", options)?;
        zip.write_all(b"mvn")?;
        zip.start_file("maven/bin/mvn.cmd", options)?;
        zip.write_all(b"mvn")?;
        zip.finish()?;
        extraction(stage.path()).zip(File::open(archive)?)?;
        let tool = super::super::scan::inspect(Kind::Maven, &stage.path().join("maven"));
        assert!(tool.issue.is_none(), "{:?}", tool.issue);
        let archive = stage.path().join("link.zip");
        let mut zip = zip::ZipWriter::new(File::create_new(&archive)?);
        zip.add_symlink("maven/bad", "../outside", options)?;
        zip.finish()?;
        assert!(extraction(stage.path()).zip(File::open(archive)?).is_err());
        Ok(())
    }

    #[test]
    fn tar_materializes_only_internal_file_links() -> io::Result<()> {
        for target in ["../Home/libjli.dylib", "../../../outside"] {
            let stage = tempfile::tempdir()?;
            fs::write(stage.path().join("outside"), b"secret")?;
            let archive = stage.path().join("jdk.tar.gz");
            let gzip = flate2::write::GzEncoder::new(
                File::create_new(&archive)?,
                flate2::Compression::fast(),
            );
            let mut tar = tar::Builder::new(gzip);
            let mut header = tar::Header::new_gnu();
            header.set_mode(0o644);
            header.set_size(3);
            tar.append_data(
                &mut header,
                "jdk/Contents/Home/libjli.dylib",
                b"abc".as_slice(),
            )?;
            header.set_entry_type(tar::EntryType::Directory);
            header.set_size(0);
            tar.append_data(&mut header, "jdk/Contents/MacOS/", io::empty())?;
            header.set_entry_type(tar::EntryType::Symlink);
            tar.append_link(&mut header, "jdk/Contents/MacOS/libjli.dylib", target)?;
            tar.into_inner()?.finish()?;
            let result = extraction(stage.path()).tar(File::open(archive)?);
            let link = stage.path().join("jdk/Contents/MacOS/libjli.dylib");
            if target.ends_with("outside") {
                assert!(result.is_err() && !link.exists());
            } else {
                result?;
                assert!(link.symlink_metadata()?.is_file());
                assert_eq!(fs::read(link)?, b"abc");
            }
        }
        Ok(())
    }

    #[test]
    fn publish_preserves_existing_empty_directory() -> io::Result<()> {
        let base = tempfile::tempdir()?;
        let source = base.path().join("source");
        let dest = base.path().join("installed");
        fs::create_dir(&source)?;
        fs::create_dir(&dest)?;
        fs::write(source.join("ok"), b"verified")?;
        assert!(publish(&source, &dest).is_err());
        assert!(source.join("ok").exists() && dest.read_dir()?.next().is_none());
        publish(&source, &base.path().join("fresh"))?;
        assert!(base.path().join("fresh/ok").exists());
        Ok(())
    }
}
