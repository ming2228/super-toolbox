mod catalog;

use super::super::download::{client, extract_flat_zip, network, verify};
use ring::digest::{Context, SHA256};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    env,
    ffi::OsString,
    fs::{self, File},
    io::{self, Read, Seek},
    path::{Component, Path, PathBuf},
};
use tokio::io::AsyncWriteExt;

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(super) enum Source {
    Huawei,
    Npmmirror,
    #[default]
    Github,
    GhProxyOrg,
    GhProxyCom,
}

impl Source {
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Huawei => "华为云 · MinGit",
            Self::Npmmirror => "阿里 npmmirror · MinGit",
            Self::Github => "GitHub 官方 · dugite-native",
            Self::GhProxyOrg => "GitHub 加速 · gh-proxy.org",
            Self::GhProxyCom => "GitHub 加速 · gh-proxy.com",
        }
    }

    fn mingit(self) -> bool {
        matches!(self, Self::Huawei | Self::Npmmirror)
    }

    fn available(self, platform: &str) -> bool {
        !self.mingit() || platform.starts_with("windows-")
    }

    pub(super) fn validate(self) -> Result<(), String> {
        if !self.available(catalog::platform()?) {
            return Err("当前服务端平台不支持所选 Git 下载源".into());
        }
        Ok(())
    }

    pub(super) fn install_prefix(self, version: &str) -> String {
        // A dugite build and a MinGit ZIP can share a version number.
        let distribution = if self.mingit() { "mingit" } else { "git" };
        format!("{distribution}-{version}-")
    }

    // Only dugite uses a three-part release even when bundling a Windows rebuild.
    pub(super) fn matches_version(self, release: &str, detected: &str) -> bool {
        release == detected
            || (!self.mingit()
                && detected
                    .rsplit_once('.')
                    .is_some_and(|(base, _)| base == release))
    }
}

fn platform_sources(platform: &str) -> Vec<Value> {
    use Source::*;
    [Huawei, Npmmirror, Github, GhProxyOrg, GhProxyCom]
        .into_iter()
        .filter(|s| s.available(platform))
        .map(|s| json!({"id": s, "label": s.label()}))
        .collect()
}

pub(super) fn sources() -> Vec<Value> {
    catalog::platform()
        .map(platform_sources)
        .unwrap_or_default()
}

pub(super) async fn versions(source: Source) -> Result<Vec<String>, String> {
    Ok(catalog::packages(source)
        .await?
        .into_iter()
        .map(|p| p.version)
        .collect())
}

// Keep the portable distribution's helpers local to this process. No system PATH edits.
pub(super) fn portable_env(root: &Path) -> Vec<(String, OsString)> {
    let mut vars = Vec::new();
    #[cfg(windows)]
    let prefix = ["ucrt64", "clangarm64", "mingw64"]
        .into_iter()
        .map(|dir| root.join(dir))
        .find(|p| p.join("libexec/git-core").is_dir())
        .unwrap_or_else(|| root.to_owned());
    #[cfg(not(windows))]
    let prefix = root.to_owned();
    let helpers = prefix.join("libexec/git-core");
    if !helpers.is_dir() {
        return vars;
    }
    vars.push(("GIT_EXEC_PATH".into(), helpers.into_os_string()));
    #[cfg(windows)]
    {
        let mut paths = vec![prefix.join("bin"), root.join("usr/bin")];
        paths.extend(env::split_paths(&env::var_os("PATH").unwrap_or_default()));
        if let Ok(path) = env::join_paths(paths) {
            vars.push(("PATH".into(), path));
        }
    }
    #[cfg(not(windows))]
    {
        vars.push((
            "GIT_TEMPLATE_DIR".into(),
            root.join("share/git-core/templates").into_os_string(),
        ));
        if env::var_os("GIT_CONFIG_SYSTEM").is_none() && root.join("etc/gitconfig").is_file() {
            vars.push((
                "GIT_CONFIG_SYSTEM".into(),
                root.join("etc/gitconfig").into_os_string(),
            ));
        }
        #[cfg(target_os = "linux")]
        {
            vars.push(("PREFIX".into(), root.as_os_str().to_owned()));
            if env::var_os("GIT_SSL_CAINFO").is_none() && root.join("ssl/cacert.pem").is_file() {
                vars.push((
                    "GIT_SSL_CAINFO".into(),
                    root.join("ssl/cacert.pem").into_os_string(),
                ));
            }
        }
    }
    vars
}

pub(super) async fn install(
    source: Source,
    version: &str,
    empty_staging: &Path,
) -> Result<PathBuf, String> {
    let item = catalog::packages(source)
        .await?
        .into_iter()
        .find(|p| p.version == version)
        .ok_or("请选择清单中的 Git 版本")?;
    unpack(source, item, empty_staging).await?;
    let program = PathBuf::from(if cfg!(windows) {
        "cmd/git.exe"
    } else {
        "bin/git"
    });
    if !empty_staging.join(&program).is_file() || portable_env(empty_staging).is_empty() {
        return Err("Git 安装包缺少必要程序".into());
    }
    Ok(program)
}

async fn unpack(
    source: Source,
    item: catalog::Package,
    empty_staging: &Path,
) -> Result<(), String> {
    let mut res = client()?
        .get(item.download_url(source))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(network)?;
    if res.content_length().is_some_and(|size| size != item.size) {
        return Err("Git 安装包大小异常".into());
    }
    let tmp = tempfile::tempfile().map_err(|_| "无法创建 Git 临时安装包")?;
    let mut file = tokio::fs::File::from_std(tmp);
    let mut digest = Context::new(&SHA256);
    let mut size = 0;
    while let Some(data) = res.chunk().await.map_err(network)? {
        size += data.len() as u64;
        if size > item.size {
            return Err("Git 安装包超过预期大小".into());
        }
        digest.update(&data);
        file.write_all(&data)
            .await
            .map_err(|_| "无法写入 Git 安装包")?;
    }
    file.flush().await.map_err(|_| "无法保存 Git 安装包")?;
    verify(digest, &item.sha256, size, Some(item.size))?;
    let mut archive = file.into_std().await;
    let stage = empty_staging.to_owned();
    tokio::task::spawn_blocking(move || {
        archive.rewind()?;
        if source.mingit() {
            extract_flat_zip(archive, &stage)
        } else {
            extract(archive, &stage)
        }
    })
    .await
    .map_err(|_| "Git 解压任务中断")?
    .map_err(|err| format!("Git 解压失败，{err}"))
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Git 安装包结构异常")
}

fn safe(path: &Path) -> bool {
    path.to_str()
        .is_some_and(|s| !s.contains(['\\', ':', '\0']) && s.len() <= 2048)
        && path
            .components()
            .all(|part| matches!(part, Component::CurDir | Component::Normal(_)))
}

fn extract(archive: impl Read, stage: &Path) -> io::Result<()> {
    if !stage.symlink_metadata()?.is_dir() || stage.read_dir()?.next().is_some() {
        return Err(invalid());
    }
    let decoder = flate2::read::GzDecoder::new(archive);
    let mut tar = tar::Archive::new(decoder.take(1024 * 1024 * 1024));
    let mut links = Vec::new();
    for (index, entry) in tar.entries()?.enumerate() {
        let mut entry = entry?;
        let name = entry.path()?;
        if index >= 20_000 || !safe(&name) {
            return Err(invalid());
        }
        let path = stage.join(name);
        let ty = entry.header().entry_type();
        if ty.is_dir() {
            fs::create_dir_all(path)?;
            continue;
        }
        fs::create_dir_all(path.parent().ok_or_else(invalid)?)?;
        if ty.is_file() {
            let mut out = File::create_new(path)?;
            if io::copy(&mut entry, &mut out)? != entry.size() {
                return Err(invalid());
            }
            #[cfg(unix)]
            if entry.header().mode()? & 0o111 != 0 {
                use std::os::unix::fs::PermissionsExt;
                out.set_permissions(fs::Permissions::from_mode(0o755))?;
            }
        } else if ty.is_symlink() || ty.is_hard_link() {
            let target = entry.link_name()?.ok_or_else(invalid)?;
            if !safe(&target) {
                return Err(invalid());
            }
            let base = if ty.is_symlink() {
                path.parent().ok_or_else(invalid)?
            } else {
                stage
            };
            links.push((base.join(target), path));
        } else {
            return Err(invalid());
        }
    }
    // git-core ships hundreds of aliases. Link regular files only after all writes,
    // so an archive entry cannot redirect another write or escape on relocation.
    let root = stage.canonicalize()?;
    for (source, alias) in links {
        let file = source.canonicalize()?;
        if !file.starts_with(&root) || !file.is_file() {
            return Err(invalid());
        }
        fs::hard_link(file, alias)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(target: &str) -> io::Result<Vec<u8>> {
        let gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        let mut tar = tar::Builder::new(gzip);
        let mut header = tar::Header::new_gnu();
        header.set_mode(0o755);
        header.set_size(0);
        header.set_entry_type(tar::EntryType::Symlink);
        tar.append_link(&mut header, "./libexec/git-core/git-add", target)?;
        header.set_entry_type(tar::EntryType::Regular);
        header.set_size(3);
        tar.append_data(&mut header, "./libexec/git-core/git", b"git".as_slice())?;
        tar.into_inner()?.finish()
    }

    #[test]
    fn accepts_only_internal_git_aliases() -> io::Result<()> {
        for target in ["git", "/outside", "../../../outside"] {
            let tmp = tempfile::tempdir()?;
            let result = extract(&sample(target)?[..], tmp.path());
            let alias = tmp.path().join("libexec/git-core/git-add");
            if target == "git" {
                result?;
                assert!(alias.symlink_metadata()?.is_file());
                assert_eq!(fs::read(&alias)?, b"git");
                assert!(extract(&sample(target)?[..], tmp.path()).is_err());
            } else {
                assert!(result.is_err() && !alias.exists());
            }
        }
        Ok(())
    }

    #[test]
    fn rejects_paths_outside_staging() {
        for bad in [
            "/tmp/git",
            "../git",
            "./bin/../../escape",
            "C:/git",
            "git\\..\\bin",
        ] {
            assert!(!safe(Path::new(bad)), "{bad}");
        }
    }

    #[tokio::test]
    #[ignore = "从 GitHub 下载并验证当前平台的便携 Git，仅在临时目录运行"]
    async fn live_portable_git() {
        let dir = tempfile::tempdir().unwrap();
        let list = versions(Source::Github).await.unwrap();
        let binary = install(Source::Github, &list[0], dir.path()).await.unwrap();
        let report = super::super::probe::detect(&dir.path().join(binary), true)
            .await
            .unwrap();
        assert!(Source::Github.matches_version(&list[0], &report.version));
        assert_eq!(report.capabilities.len(), 7, "{report:?}");
    }
}
