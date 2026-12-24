//! Only upstream release metadata supplies names, sizes and SHA-256 digests.
use super::super::super::download::{client, network, MAX_DOWNLOAD};
use super::Source;
use serde::Deserialize;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

const FEED: &str = "https://api.github.com/repos/desktop/dugite-native/releases?per_page=12";
const WINDOWS_FEED: &str = "https://api.github.com/repos/git-for-windows/git/releases?per_page=12";
const RELEASES: &str = "https://github.com/desktop/dugite-native/releases/download";
const PLATFORMS: [&str; 6] = [
    "macOS-arm64",
    "macOS-x64",
    "ubuntu-arm64",
    "ubuntu-x64",
    "windows-arm64",
    "windows-x64",
];

#[derive(Clone)]
pub(super) struct Package {
    pub(super) version: String,
    url: String,
    pub(super) sha256: String,
    pub(super) size: u64,
}

impl Package {
    pub(super) fn download_url(&self, source: Source) -> String {
        let prefix = match source {
            Source::Huawei => "https://repo.huaweicloud.com/git-for-windows/",
            Source::Npmmirror => "https://cdn.npmmirror.com/binaries/git-for-windows/",
            Source::Github => "",
            Source::GhProxyOrg => "https://gh-proxy.org/",
            Source::GhProxyCom => "https://gh-proxy.com/",
        };
        format!("{prefix}{}", self.url)
    }
}

#[derive(Deserialize)]
struct Release {
    draft: bool,
    prerelease: bool,
    tag_name: String,
    assets: Vec<Asset>,
}
#[derive(Deserialize)]
struct Asset {
    name: String,
    size: u64,
    digest: Option<String>,
}

fn host() -> Result<usize, String> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Ok(0),
        ("macos", "x86_64") => Ok(1),
        ("linux", "aarch64") => Ok(2),
        ("linux", "x86_64") => Ok(3),
        ("windows", "aarch64") => Ok(4),
        ("windows", "x86_64") => Ok(5),
        _ => Err("此平台暂不支持自动下载 Git，请选择本机 Git".into()),
    }
}

pub(super) fn platform() -> Result<&'static str, String> {
    Ok(PLATFORMS[host()?])
}

fn numeric(s: &str) -> bool {
    !s.is_empty() && s.len() <= 5 && s.bytes().all(|b| b.is_ascii_digit())
}

fn mingit_path(version: &str, build: &str, platform: &str) -> Option<(String, String)> {
    let arch = match platform {
        "windows-x64" => "64-bit",
        "windows-arm64" => "arm64",
        _ => return None,
    };
    if version.split('.').count() != 3
        || !version.split('.').all(numeric)
        || !numeric(build)
        || build.starts_with('0')
    {
        return None;
    }
    let number = if build == "1" {
        version.to_owned()
    } else {
        format!("{version}.{build}")
    };
    let path = format!("v{version}.windows.{build}/MinGit-{number}-{arch}.zip");
    Some((number, path))
}

fn package(release: Release, platform: &str, mingit: bool) -> Option<Package> {
    if release.draft || release.prerelease {
        return None;
    }
    let tag = release.tag_name;
    if mingit {
        let (base, build) = tag.strip_prefix('v')?.split_once(".windows.")?;
        let (version, url) = mingit_path(base, build, platform)?;
        let (_, name) = url.split_once('/')?;
        let asset = release.assets.into_iter().find(|a| a.name == name)?;
        return checked_asset(asset, version, url);
    }
    let version = tag.strip_prefix('v')?.split('-').next()?;
    if version.split('.').count() != 3
        || !version.split('.').all(numeric)
        || tag
            .split_once('-')
            .is_some_and(|(_, build)| !numeric(build))
    {
        return None;
    }
    release.assets.into_iter().find_map(|a| {
        let hash = a
            .name
            .strip_prefix(&format!("dugite-native-v{version}-"))?
            .strip_suffix(&format!("-{platform}.tar.gz"))?;
        if !(7..=40).contains(&hash.len()) || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let url = format!("{RELEASES}/{tag}/{}", a.name);
        checked_asset(a, version.into(), url)
    })
}

fn checked_asset(asset: Asset, version: String, url: String) -> Option<Package> {
    let sha256 = asset.digest.as_deref()?.strip_prefix("sha256:")?;
    if sha256.len() != 64
        || !sha256.bytes().all(|b| b.is_ascii_hexdigit())
        || !(1..=MAX_DOWNLOAD).contains(&asset.size)
    {
        return None;
    }
    Some(Package {
        version,
        url,
        sha256: sha256.into(),
        size: asset.size,
    })
}

async fn fetch(platform: &str, mingit: bool) -> Result<Vec<Package>, String> {
    let mut res = client()?
        .get(if mingit { WINDOWS_FEED } else { FEED })
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(network)?;
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(network)? {
        if bytes.len() + chunk.len() > 4 * 1024 * 1024 {
            return Err("Git 版本清单过大".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let releases: Vec<Release> = serde_json::from_slice(&bytes).map_err(|_| "Git 版本清单无效")?;
    let mut packages = Vec::<Package>::new();
    for item in releases
        .into_iter()
        .filter_map(|r| package(r, platform, mingit))
    {
        if !packages.iter().any(|p| p.version == item.version) {
            packages.push(item);
        }
    }
    Ok(packages)
}

// Snapshot from the same releases API for offline discovery and API rate limits.
// Order within each release matches PLATFORMS above.
fn fallback(i: usize) -> Vec<Package> {
    [
        (
            "2.56.1",
            "1",
            "43cd244",
            [
                (
                    63505301,
                    "50d3cc0c2370304a137f52083912607b458fd05b2e1fed323379a8d264b5582a",
                ),
                (
                    67474483,
                    "4522e2bdcc52c8f205f5fe561d337a24fa0a16d190ac47eb85fcc09a5fdb9da4",
                ),
                (
                    25260990,
                    "6b6ee4dd181bc513d4a5b63be9ddfd11c629c870a6bcd4fa5485ab9348f6e8be",
                ),
                (
                    67478414,
                    "ec5d29407d0cf0a0cbd00bbd89b79a91a8213c03581893fcc5e3709387c9ca19",
                ),
                (
                    44389682,
                    "81ca7b488dd09fa1a6d034130ed567f9ab59f3bfbf3006a0f383f43d37641a09",
                ),
                (
                    47023412,
                    "1f5d4b9bea63233fdf76edd66b5b9555da12e5ca6769fc5bed2937a7d9bd4725",
                ),
            ],
        ),
        (
            "2.56.0",
            "2",
            "a44aeca",
            [
                (
                    63488287,
                    "1110de343de11cc6f469b782b60f36217b9199b5e06875dd65baa26dd60563c7",
                ),
                (
                    67470398,
                    "52cc663281e1ec2f1d76ba781193ca4847e62dbbf767f6c99ec9ec5b978a7659",
                ),
                (
                    25250010,
                    "d5ce120515bf3013a014e6a918aa87ec0f7a6f5f9687c48d50127e637cb9b6c2",
                ),
                (
                    67467493,
                    "1efd8ce0516b670b6b6d0f49ecaf395ceb8cf7fff3f5857259763d97a1238df9",
                ),
                (
                    44393170,
                    "1834e7817589f25f97ae0f309ef4733578a6b8dbd438ed29f898d075e6ead4c2",
                ),
                (
                    47023615,
                    "f1e17876337d7be143e5d51976da36643d65528125cfbc14d57f171de0fd5f14",
                ),
            ],
        ),
    ]
    .into_iter()
    .map(|(version, build, commit, assets)| {
        let (size, sha256) = assets[i];
        Package {
            version: version.into(),
            size,
            sha256: sha256.into(),
            url: format!(
                "{RELEASES}/v{version}-{build}/dugite-native-v{version}-{commit}-{}.tar.gz",
                PLATFORMS[i]
            ),
        }
    })
    .collect()
}

fn mingit_fallback(platform: &str) -> Vec<Package> {
    // git-for-windows/git releases, x64 then ARM64.
    [
        (
            "2.56.1",
            "2",
            (
                52686313,
                "e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28",
            ),
            (
                50605000,
                "84ae1d8b39131a6ad363004a3681cc9fa7490ce8eb82bc4f956fa047a2701caf",
            ),
        ),
        (
            "2.56.1",
            "1",
            (
                39849768,
                "4a92850b6e917da4fd010669b614b55dccf5b0ec333a534cc4be4700dfefdafd",
            ),
            (
                37983254,
                "96571e442e90523a90e5fd8661b4c4e43bc192910f3c6db938816e6955b4cc8c",
            ),
        ),
    ]
    .into_iter()
    .filter_map(|(base, build, x64, arm)| {
        let (version, url) = mingit_path(base, build, platform)?;
        let (size, sha256) = if platform == "windows-x64" { x64 } else { arm };
        Some(Package {
            version,
            url,
            size,
            sha256: sha256.into(),
        })
    })
    .collect()
}

pub(super) async fn packages(source: Source) -> Result<Vec<Package>, String> {
    // Cache only trusted metadata, never the selected mirror or proxy.
    type Cache = Mutex<Option<(Instant, Vec<Package>)>>;
    static DUGITE: Cache = Mutex::const_new(None);
    static MINGIT: Cache = Mutex::const_new(None);
    source.validate()?;
    let i = host()?;
    let mingit = source.mingit();
    let mut cache = if mingit { &MINGIT } else { &DUGITE }.lock().await;
    if let Some((until, list)) = &*cache {
        if *until > Instant::now() {
            return Ok(list.clone());
        }
    }
    let (list, ttl) = match fetch(PLATFORMS[i], mingit).await {
        Ok(list) if !list.is_empty() => (list, 3600),
        _ => (
            cache.take().map(|(_, list)| list).unwrap_or_else(|| {
                if mingit {
                    mingit_fallback(PLATFORMS[i])
                } else {
                    fallback(i)
                }
            }),
            60,
        ),
    };
    *cache = Some((Instant::now() + Duration::from_secs(ttl), list.clone()));
    Ok(list)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_order_and_asset_origin_follow_the_server_platform() {
        for (i, platform) in PLATFORMS.into_iter().enumerate() {
            let options = super::super::platform_sources(platform);
            let ids: Vec<_> = options.iter().map(|o| o["id"].as_str().unwrap()).collect();
            let expected = [
                "huawei",
                "npmmirror",
                "github",
                "gh-proxy-org",
                "gh-proxy-com",
            ];
            assert_eq!(ids, &expected[if i < 4 { 2 } else { 0 }..]);
            let item = fallback(i).remove(0);
            assert_eq!(item.download_url(Source::Github), item.url);
            for (source, host) in [
                (Source::GhProxyOrg, "gh-proxy.org"),
                (Source::GhProxyCom, "gh-proxy.com"),
            ] {
                assert_eq!(
                    item.download_url(source),
                    format!("https://{host}/{}", item.url)
                );
            }
        }
        assert_eq!(Source::default(), Source::Github);
        assert!(serde_json::from_str::<Source>(r#""https://example.com""#).is_err());
    }

    #[test]
    fn mingit_uses_only_the_matching_stable_upstream_asset() {
        assert!(mingit_fallback("ubuntu-x64").is_empty());
        for (arch, other, suffix) in [
            ("windows-x64", "windows-arm64", "64-bit"),
            ("windows-arm64", "windows-x64", "arm64"),
        ] {
            let list = mingit_fallback(arch);
            assert_eq!(list.len(), 2);
            for (item, version) in list.iter().zip(["2.56.1.2", "2.56.1"]) {
                assert_eq!(item.version, version);
                assert!(Source::Huawei.matches_version(version, version));
                assert!(!Source::Huawei.matches_version(version, "2.56.0"));
                let (tag, name) = item.url.split_once('/').unwrap();
                assert_eq!(name, format!("MinGit-{version}-{suffix}.zip"));
                let release = || Release {
                    draft: false,
                    prerelease: false,
                    tag_name: tag.into(),
                    assets: vec![Asset {
                        name: name.into(),
                        size: item.size,
                        digest: Some(format!("sha256:{}", item.sha256)),
                    }],
                };
                assert!(package(release(), other, true).is_none());
                assert!(package(release(), arch, false).is_none());
                let pkg = package(release(), arch, true).unwrap();
                assert_eq!(
                    pkg.download_url(Source::Huawei),
                    format!("https://repo.huaweicloud.com/git-for-windows/{tag}/{name}")
                );
                assert_eq!(
                    pkg.download_url(Source::Npmmirror),
                    format!("https://cdn.npmmirror.com/binaries/git-for-windows/{tag}/{name}")
                );
                let mut bad = release();
                bad.prerelease = true;
                assert!(package(bad, arch, true).is_none());
                let mut bad = release();
                bad.assets[0].digest = None;
                assert!(package(bad, arch, true).is_none());
                let mut bad = release();
                bad.tag_name.push_str("/../");
                assert!(package(bad, arch, true).is_none());
            }
        }
        assert!(!Source::Huawei.matches_version("2.56.1.2", "2.56.1"));
        assert!(Source::Github.matches_version("2.56.1", "2.56.1.2"));
        assert_ne!(
            Source::Huawei.install_prefix("2.56.1"),
            Source::Github.install_prefix("2.56.1")
        );
        assert_eq!(
            Source::Huawei.install_prefix("2.56.1"),
            Source::Npmmirror.install_prefix("2.56.1")
        );
    }

    #[tokio::test]
    #[ignore = "从两个镜像下载、校验并解压 Windows MinGit，不运行 Windows 程序"]
    async fn live_mingit_archives() {
        for (source, platform, prefix) in [
            (Source::Huawei, "windows-x64", "ucrt64"),
            (Source::Npmmirror, "windows-arm64", "clangarm64"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let pkg = mingit_fallback(platform).remove(0);
            super::super::unpack(source, pkg, dir.path()).await.unwrap();
            assert!(dir.path().join("cmd/git.exe").is_file());
            let runtime = dir.path().join(prefix);
            assert!(runtime.join("libexec/git-core").is_dir());
            assert!(runtime.join("bin/git-remote-https.exe").is_file());
            println!("{} {platform} OK", source.label());
        }
    }
    #[test]
    fn only_expected_asset_names_versions_and_digests() {
        for (i, platform) in PLATFORMS.into_iter().enumerate() {
            for item in fallback(i) {
                let (_, parts) = item.url.rsplit_once("/download/").unwrap();
                let (tag, name) = parts.split_once('/').unwrap();
                let release = || Release {
                    draft: false,
                    prerelease: false,
                    tag_name: tag.into(),
                    assets: vec![Asset {
                        name: name.into(),
                        size: item.size,
                        digest: Some(format!("sha256:{}", item.sha256)),
                    }],
                };
                assert_eq!(package(release(), platform, false).unwrap().url, item.url);
                assert!(package(release(), "other", false).is_none());
                let mut bad = release();
                bad.assets[0].digest = None;
                assert!(package(bad, platform, false).is_none());
                let mut bad = release();
                bad.tag_name.push_str("/../../other");
                assert!(package(bad, platform, false).is_none());
                let mut bad = release();
                bad.assets[0].name = format!("../{name}");
                assert!(package(bad, platform, false).is_none());
            }
        }
    }
}
